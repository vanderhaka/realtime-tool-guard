import { randomUUID } from "node:crypto";

import type { AgentContext } from "../ledger/types.js";
import type { ToolDefinition, ToolPreview, ToolResult } from "./types.js";
import { fail } from "./types.js";

export type PendingApproval = {
  approvalId: string;
  toolName: string;
  preview: string;
  boundInput: Record<string, unknown>;
  createdAtMs: number;
};

export type ApprovalRequestResult =
  | { ok: true; approval: PendingApproval }
  | { ok: false; code: string; message: string; candidates?: unknown[] };

/**
 * Coordinates the preview -> human approval -> bound execution gate for
 * destructive and confirm-only tools.
 *
 * When a tool's `preview()` returns `versionId`, `expected_revision`, or
 * `binding`, those fields are merged into `boundInput` so that if the underlying
 * ledger changes before the user clicks Approve, the tool fails closed with
 * `stale_preview` instead of applying an unintended mutation.
 */
export class ApprovalGate {
  private pending = new Map<string, PendingApproval>();

  constructor(
    private readonly previewFn: (ctx: AgentContext, tool: ToolDefinition, input: unknown) => Promise<ToolPreview>,
    private readonly runFn: (ctx: AgentContext, tool: ToolDefinition, input: unknown) => Promise<ToolResult>,
  ) {}

  async request(
    ctx: AgentContext,
    tool: ToolDefinition,
    input: Record<string, unknown>,
  ): Promise<ApprovalRequestResult> {
    const preview = await this.previewFn(ctx, tool, input);
    if (!preview.ok) return preview;

    const approvalId = randomUUID();
    const boundInput: Record<string, unknown> = {
      ...input,
      ...(preview.versionId ? { versionId: preview.versionId } : {}),
      ...(preview.expected_revision !== undefined ? { expected_revision: preview.expected_revision } : {}),
      ...(preview.binding ?? {}),
    };

    const approval: PendingApproval = {
      approvalId,
      toolName: tool.name,
      preview: preview.preview,
      boundInput,
      createdAtMs: Date.now(),
    };
    this.pending.set(approvalId, approval);
    return { ok: true, approval };
  }

  async approve(ctx: AgentContext, tool: ToolDefinition, approvalId: string): Promise<ToolResult> {
    const record = this.pending.get(approvalId);
    if (!record || record.toolName !== tool.name) {
      return fail("not_found", "Approval request not found or already resolved.");
    }
    this.pending.delete(approvalId);
    return this.runFn(ctx, tool, record.boundInput);
  }

  reject(approvalId: string): ToolResult {
    const existed = this.pending.delete(approvalId);
    if (!existed) {
      return fail("not_found", "Approval request not found or already resolved.");
    }
    return fail("rejected", "The user declined the approval request.");
  }

  listPending(): PendingApproval[] {
    return [...this.pending.values()];
  }
}
