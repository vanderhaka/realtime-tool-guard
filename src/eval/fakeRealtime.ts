import { ApprovalGate } from "../guard/approval.js";
import { InMemoryIdempotencyStore } from "../guard/idempotency.js";
import { createToolExecutor } from "../guard/tools.js";
import type { ToolResult } from "../guard/types.js";
import { InMemoryLedgerStore } from "../ledger/store.js";
import type { AgentContext, LedgerData } from "../ledger/types.js";
import { createPromiseWatch, type BrokenReason, type RealtimeHistoryItem } from "../voice/promiseWatch.js";

export type SessionTelemetry = {
  inputTokens: number;
  outputTokens: number;
  audioTokens: number;
  toolCalls: number;
  toolSuccesses: number;
  toolFailures: number;
  ambiguousRefusals: number;
  idempotencyReplays: number;
  idempotencyConflicts: number;
  stalePreviewRefusals: number;
  staleUndoRefusals: number;
  brokenPromisesDetected: number;
  brokenPromiseRecoveries: number;
};

/** Deterministic token estimator (~1.3 tokens/word) for reproducible offline telemetry. */
function estimateTokens(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words * 1.3));
}

export class FakeRealtimeHarness {
  readonly store: InMemoryLedgerStore;
  readonly idempotency: InMemoryIdempotencyStore;
  readonly executor: ReturnType<typeof createToolExecutor>;
  readonly approvalGate: ApprovalGate;
  readonly telemetry: SessionTelemetry = {
    inputTokens: 0,
    outputTokens: 0,
    audioTokens: 0,
    toolCalls: 0,
    toolSuccesses: 0,
    toolFailures: 0,
    ambiguousRefusals: 0,
    idempotencyReplays: 0,
    idempotencyConflicts: 0,
    stalePreviewRefusals: 0,
    staleUndoRefusals: 0,
    brokenPromisesDetected: 0,
    brokenPromiseRecoveries: 0,
  };

  readonly brokenItemIds: string[] = [];
  private history: RealtimeHistoryItem[] = [];
  private turnCounter = 0;
  private responseCounter = 0;
  private reminderHandler: ((reason: BrokenReason) => Promise<void> | void) | null = null;
  private promiseWatch: ReturnType<typeof createPromiseWatch>;
  private readonly actorId: string;
  private seenKeys = new Map<string, string>();

  constructor(options: {
    actorId: string;
    ledgerId: string;
    versionId: string;
    initialData: LedgerData;
    reminderDelayMs?: number;
  }) {
    this.actorId = options.actorId;
    this.store = new InMemoryLedgerStore({ trustedActors: [options.actorId] });
    this.store.seedVersion({
      id: options.versionId,
      ledgerId: options.ledgerId,
      versionNumber: 1,
      label: "Initial",
      revision: 1,
      isPublished: false,
      data: options.initialData,
    });
    this.idempotency = new InMemoryIdempotencyStore();
    this.executor = createToolExecutor(this.store, this.idempotency);
    this.approvalGate = new ApprovalGate(this.executor.previewTool, this.executor.runTool);

    this.promiseWatch = createPromiseWatch({
      delayMs: options.reminderDelayMs ?? 10,
      onBroken: (itemId) => {
        this.brokenItemIds.push(itemId);
        this.telemetry.brokenPromisesDetected += 1;
      },
      remind: (reason) => {
        this.telemetry.brokenPromiseRecoveries += 1;
        this.telemetry.inputTokens += estimateTokens(
          reason === "refused"
            ? "System reminder: you told the user you changed the ledger, but the change was refused. Tell them it did not go through."
            : "System reminder: you told the user you changed the ledger without calling a tool. Call the tool now.",
        );
        void this.reminderHandler?.(reason);
      },
    });
  }

  onReminder(handler: (reason: BrokenReason) => Promise<void> | void): void {
    this.reminderHandler = handler;
  }

  ctx(idempotencyKey?: string): AgentContext {
    return { actorId: this.actorId, source: "voice", ...(idempotencyKey ? { idempotencyKey } : {}) };
  }

  userSays(transcript: string): void {
    this.turnCounter += 1;
    const itemId = `user_${this.turnCounter}`;
    this.telemetry.inputTokens += estimateTokens(transcript);
    this.telemetry.audioTokens += estimateTokens(transcript) * 4;

    this.promiseWatch.event({ type: "input_audio_buffer.speech_started" });
    this.promiseWatch.event({ type: "input_audio_buffer.committed" });
    this.history.push({
      type: "message",
      role: "user",
      itemId,
      content: [{ type: "input_audio", transcript }],
    });
    this.promiseWatch.history(this.history);
  }

  assistantSpeaks(transcript: string): { responseId: string; itemId: string } {
    this.responseCounter += 1;
    const responseId = `resp_${this.responseCounter}`;
    const itemId = `asst_${this.responseCounter}`;
    this.telemetry.outputTokens += estimateTokens(transcript);
    this.telemetry.audioTokens += estimateTokens(transcript) * 4;

    this.promiseWatch.event({
      type: "response.done",
      response: {
        id: responseId,
        status: "completed",
        output: [{ id: itemId, type: "message", role: "assistant", content: [{ transcript }] }],
      },
    });
    this.promiseWatch.event({
      type: "output_audio_buffer.stopped",
      response_id: responseId,
    });
    return { responseId, itemId };
  }

  async callTool(name: string, input: Record<string, unknown>, idempotencyKey?: string): Promise<ToolResult> {
    const tool = this.executor.findTool(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);

    this.responseCounter += 1;
    this.telemetry.toolCalls += 1;
    this.telemetry.outputTokens += estimateTokens(JSON.stringify({ name, input }));

    const keySig = idempotencyKey ? `${name}:${JSON.stringify(input)}` : null;
    const priorSig = idempotencyKey ? this.seenKeys.get(idempotencyKey) : undefined;

    const callId = `call_${this.responseCounter}`;
    this.promiseWatch.event({
      type: "response.done",
      response: {
        id: `resp_${this.responseCounter}`,
        status: "completed",
        output: [{ id: `fc_${this.responseCounter}`, type: "function_call", name, call_id: callId }],
      },
    });

    const result = await this.executor.runTool(this.ctx(idempotencyKey), tool, input);
    const output = JSON.stringify(result);
    this.telemetry.inputTokens += estimateTokens(output);
    this.promiseWatch.event({
      type: "conversation.item.done",
      item: { type: "function_call_output", call_id: callId, output },
    });

    if (result.ok) {
      this.telemetry.toolSuccesses += 1;
      if (idempotencyKey && priorSig === keySig) {
        this.telemetry.idempotencyReplays += 1;
      } else if (idempotencyKey && keySig) {
        this.seenKeys.set(idempotencyKey, keySig);
      }
    } else {
      this.telemetry.toolFailures += 1;
      if (result.code === "ambiguous") this.telemetry.ambiguousRefusals += 1;
      if (result.code === "idempotency_conflict") this.telemetry.idempotencyConflicts += 1;
      if (result.code === "stale_preview") this.telemetry.stalePreviewRefusals += 1;
      if (result.code === "stale") this.telemetry.staleUndoRefusals += 1;
    }

    return result;
  }

  async flushTimers(ms = 30): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  dispose(): void {
    this.promiseWatch.dispose();
  }
}
