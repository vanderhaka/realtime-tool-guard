import assert from "node:assert/strict";

import { toolsForScope } from "../mcp/server.js";
import type { LedgerData } from "../ledger/types.js";
import { FakeRealtimeHarness, type SessionTelemetry } from "./fakeRealtime.js";

export type EvalScenarioResult = {
  id: string;
  category: string;
  passed: boolean;
  details: string;
  telemetry: SessionTelemetry;
};

const ACTOR_ID = "11111111-1111-4111-8111-111111111111";
const LEDGER_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_ID = "33333333-3333-4333-8333-333333333333";

function sampleLedger(): LedgerData {
  return {
    groups: [
      {
        name: "Zone A",
        items: [
          { id: "item-relay", name: "Relay", category: "Standard", quantity: 4, unit: "unit", unitPrice: 25 },
          { id: "item-sensor-1", name: "Sensor", category: "Standard", quantity: 2, unit: "unit", unitPrice: 40 },
          { id: "item-sensor-2", name: "Sensor", category: "Standard", quantity: 6, unit: "unit", unitPrice: 55 },
        ],
      },
      {
        name: "Zone B",
        items: [
          { id: "item-cable", name: "Cable", category: "Standard", quantity: 30, unit: "m", unitPrice: 3.5 },
        ],
      },
    ],
  };
}

export async function runAllEvalScenarios(): Promise<EvalScenarioResult[]> {
  const scenarios: Array<{
    id: string;
    category: string;
    run: () => Promise<{ details: string; telemetry: SessionTelemetry }>;
  }> = [
    {
      id: "skipped-tool-recovery",
      category: "Broken-Promise Recovery",
      async run() {
        const harness = new FakeRealtimeHarness({
          actorId: ACTOR_ID,
          ledgerId: LEDGER_ID,
          versionId: VERSION_ID,
          initialData: sampleLedger(),
          reminderDelayMs: 5,
        });

        try {
          let recovered = false;
          harness.onReminder(async () => {
            const res = await harness.callTool(
              "update_item",
              { ledgerId: LEDGER_ID, group: "Zone A", item: "Relay", quantity: 12 },
              "idem-recovery-1",
            );
            assert.equal(res.ok, true);
            recovered = true;
            harness.assistantSpeaks("Updated the Relay in Zone A to 12 units.");
          });

          // Conditional offer should NOT trigger a false positive.
          harness.userSays("What is in Zone A?");
          harness.assistantSpeaks("Would you like me to update the Relay quantity if needed?");
          await harness.flushTimers(20);
          assert.equal(harness.telemetry.brokenPromisesDetected, 0);

          // Now the assistant claims a mutation without calling a tool.
          harness.userSays("Set the Relay in Zone A to 12.");
          harness.assistantSpeaks("Done, I've updated the Relay in Zone A to 12.");
          await harness.flushTimers(30);

          assert.equal(harness.telemetry.brokenPromisesDetected, 1);
          assert.equal(harness.telemetry.brokenPromiseRecoveries, 1);
          assert.equal(recovered, true);

          const version = await harness.store.loadTargetVersion(LEDGER_ID);
          const relay = version?.data.groups[0].items.find((i) => i.id === "item-relay");
          assert.equal(relay?.quantity, 12);

          // Looking the ledger up does not back up a claim that it changed.
          harness.onReminder(() => undefined);
          harness.userSays("Set the Cable in Zone B to 50.");
          const lookup = await harness.callTool("get_ledger", { ledgerId: LEDGER_ID });
          assert.equal(lookup.ok, true);
          harness.assistantSpeaks("Done, updated!");
          await harness.flushTimers(30);
          assert.equal(harness.telemetry.brokenPromisesDetected, 2);
          assert.equal(harness.telemetry.brokenPromiseRecoveries, 2);

          return {
            details: "Detected 2 false claims (no tool call, look-up only), reminded once each (0 false positives), mutated Relay -> 12",
            telemetry: harness.telemetry,
          };
        } finally {
          harness.dispose();
        }
      },
    },
    {
      id: "refused-change-claim",
      category: "Broken-Promise Recovery",
      async run() {
        const harness = new FakeRealtimeHarness({
          actorId: ACTOR_ID,
          ledgerId: LEDGER_ID,
          versionId: VERSION_ID,
          initialData: sampleLedger(),
          reminderDelayMs: 5,
        });

        try {
          const reasons: string[] = [];
          harness.onReminder((reason) => {
            reasons.push(reason);
            harness.assistantSpeaks("Sorry, I couldn't change that. There are two Sensors. Which one?");
          });
          const sensor = { ledgerId: LEDGER_ID, group: "Zone A", item: "Sensor", quantity: 10 };

          // An honest reply to a refusal is left alone.
          harness.userSays("Change the Sensor in Zone A to 10.");
          assert.equal((await harness.callTool("update_item", sensor)).ok, false);
          harness.assistantSpeaks("I couldn't change that. Which Sensor do you mean?");
          await harness.flushTimers(20);
          assert.equal(harness.telemetry.brokenPromisesDetected, 0);

          // The change is refused again, but the assistant says it worked.
          harness.userSays("Just the Sensor.");
          assert.equal((await harness.callTool("update_item", sensor)).ok, false);
          harness.assistantSpeaks("Done, I've updated the Sensor to 10.");
          await harness.flushTimers(30);
          assert.equal(harness.telemetry.brokenPromisesDetected, 1);
          assert.deepEqual(reasons, ["refused"]);
          assert.equal((await harness.store.loadTargetVersion(LEDGER_ID))?.revision, 1);

          // One refusal and one saved change in the same turn back up the claim.
          harness.userSays("The second one.");
          assert.equal((await harness.callTool("update_item", sensor)).ok, false);
          assert.equal((await harness.callTool("update_item", { ...sensor, item: "second sensor" }, "idem-refused-1")).ok, true);
          harness.assistantSpeaks("Done, I've updated the second Sensor to 10.");
          await harness.flushTimers(20);
          assert.equal(harness.telemetry.brokenPromisesDetected, 1);

          return {
            details: "Flagged 1 claim after a refused change and reminded once; left an honest refusal and a later saved change alone",
            telemetry: harness.telemetry,
          };
        } finally {
          harness.dispose();
        }
      },
    },
    {
      id: "ambiguous-input-fail-closed",
      category: "Ambiguous Fail-Closed",
      async run() {
        const harness = new FakeRealtimeHarness({
          actorId: ACTOR_ID,
          ledgerId: LEDGER_ID,
          versionId: VERSION_ID,
          initialData: sampleLedger(),
        });

        try {
          harness.userSays("Change the Sensor in Zone A to 10.");
          const first = await harness.callTool("update_item", {
            ledgerId: LEDGER_ID,
            group: "Zone A",
            item: "Sensor",
            quantity: 10,
          });
          assert.equal(first.ok, false);
          assert.equal(first.code, "ambiguous");
          assert.equal(first.candidates?.length, 2);

          // Confirm zero state mutation occurred on ambiguity.
          const afterAmbiguous = await harness.store.loadTargetVersion(LEDGER_ID);
          assert.equal(afterAmbiguous?.revision, 1);

          harness.assistantSpeaks("Zone A has two Sensors: the first at $40 and the second at $55. Which one?");
          harness.userSays("The second sensor.");

          const second = await harness.callTool(
            "update_item",
            { ledgerId: LEDGER_ID, group: "Zone A", item: "second sensor", quantity: 10 },
            "idem-sensor-2",
          );
          assert.equal(second.ok, true);

          const afterClarify = await harness.store.loadTargetVersion(LEDGER_ID);
          assert.equal(afterClarify?.data.groups[0].items.find((i) => i.id === "item-sensor-1")?.quantity, 2);
          assert.equal(afterClarify?.data.groups[0].items.find((i) => i.id === "item-sensor-2")?.quantity, 10);

          return {
            details: "Refused ambiguous 'Sensor' with 2 candidates (rev unchanged), applied ordinal disambiguation cleanly",
            telemetry: harness.telemetry,
          };
        } finally {
          harness.dispose();
        }
      },
    },
    {
      id: "retry-idempotency-and-conflict",
      category: "Idempotency & Conflict",
      async run() {
        const harness = new FakeRealtimeHarness({
          actorId: ACTOR_ID,
          ledgerId: LEDGER_ID,
          versionId: VERSION_ID,
          initialData: sampleLedger(),
        });

        try {
          const payload = { ledgerId: LEDGER_ID, group: "Zone B", item: "Cable" };
          const first = await harness.callTool("remove_item", payload, "idem-del-cable");
          assert.equal(first.ok, true);

          // Retry after delete: target is already gone, yet replay returns the original ok:true result.
          const replay = await harness.callTool("remove_item", payload, "idem-del-cable");
          assert.equal(replay.ok, true);
          assert.equal(replay.summary, first.summary);

          // Reusing the same key for a different payload must fail closed with idempotency_conflict.
          const conflict = await harness.callTool(
            "remove_item",
            { ledgerId: LEDGER_ID, group: "Zone A", item: "Relay" },
            "idem-del-cable",
          );
          assert.equal(conflict.ok, false);
          assert.equal(conflict.code, "idempotency_conflict");

          const version = await harness.store.loadTargetVersion(LEDGER_ID);
          assert.equal(version?.revision, 2);
          assert.equal(version?.data.groups[0].items.some((i) => i.id === "item-relay"), true);

          return {
            details: "Replayed deleted item remove_item safely; blocked key reuse with different payload (idempotency_conflict)",
            telemetry: harness.telemetry,
          };
        } finally {
          harness.dispose();
        }
      },
    },
    {
      id: "approval-gate-stale-preview",
      category: "Approval-Bound Preview",
      async run() {
        const harness = new FakeRealtimeHarness({
          actorId: ACTOR_ID,
          ledgerId: LEDGER_ID,
          versionId: VERSION_ID,
          initialData: sampleLedger(),
        });

        try {
          const publishTool = harness.executor.findTool("publish_ledger")!;
          const req1 = await harness.approvalGate.request(harness.ctx(), publishTool, { ledgerId: LEDGER_ID });
          assert.equal(req1.ok, true);
          assert.equal(req1.approval.boundInput.expected_revision, 1);

          // Concurrent edit lands before user clicks Approve.
          const edit = await harness.callTool(
            "add_item",
            { ledgerId: LEDGER_ID, group: "Zone B", name: "Conduit", quantity: 10, unit: "m", unitPrice: 5 },
            "idem-add-conduit",
          );
          assert.equal(edit.ok, true);

          // Approving stale card must fail closed with stale_preview.
          const staleApprove = await harness.approvalGate.approve(harness.ctx("idem-pub-1"), publishTool, req1.approval.approvalId);
          assert.equal(staleApprove.ok, false);
          assert.equal(staleApprove.code, "stale_preview");
          harness.telemetry.stalePreviewRefusals += 1;

          // Fresh preview at rev 2 and approve succeeds.
          const req2 = await harness.approvalGate.request(harness.ctx(), publishTool, { ledgerId: LEDGER_ID });
          assert.equal(req2.ok, true);
          assert.equal(req2.approval.boundInput.expected_revision, 2);

          const approved = await harness.approvalGate.approve(harness.ctx("idem-pub-2"), publishTool, req2.approval.approvalId);
          assert.equal(approved.ok, true);

          const version = await harness.store.loadTargetVersion(LEDGER_ID);
          assert.equal(version?.isPublished, true);

          return {
            details: "Blocked stale approval after concurrent rev bump (stale_preview); re-previewed and locked rev 2",
            telemetry: harness.telemetry,
          };
        } finally {
          harness.dispose();
        }
      },
    },
    {
      id: "undo-stale-and-lifo",
      category: "Stale-Checked Undo",
      async run() {
        const harness = new FakeRealtimeHarness({
          actorId: ACTOR_ID,
          ledgerId: LEDGER_ID,
          versionId: VERSION_ID,
          initialData: sampleLedger(),
        });

        try {
          const c1 = await harness.callTool(
            "update_item",
            { ledgerId: LEDGER_ID, itemId: "item-relay", quantity: 8 },
            "idem-u1",
          );
          const c2 = await harness.callTool(
            "update_item",
            { ledgerId: LEDGER_ID, itemId: "item-cable", quantity: 50 },
            "idem-u2",
          );
          assert.equal(c1.ok, true);
          assert.equal(c2.ok, true);

          // Attempting to undo c1 directly must fail with stale and list c2.
          const staleUndo = await harness.callTool("undo_change", { changeId: c1.changeId! }, "idem-undo-1");
          assert.equal(staleUndo.ok, false);
          assert.equal(staleUndo.code, "stale");
          assert.equal(staleUndo.later?.length, 1);

          // Undoing in LIFO order (c2 then c1) succeeds.
          const u2 = await harness.callTool("undo_change", { changeId: c2.changeId! }, "idem-undo-2");
          assert.equal(u2.ok, true);
          const u1 = await harness.callTool("undo_change", { changeId: c1.changeId! }, "idem-undo-3");
          assert.equal(u1.ok, true);

          const version = await harness.store.loadTargetVersion(LEDGER_ID);
          assert.equal(version?.data.groups[0].items.find((i) => i.id === "item-relay")?.quantity, 4);
          assert.equal(version?.data.groups[1].items.find((i) => i.id === "item-cable")?.quantity, 30);

          return {
            details: "Refused out-of-order undo (stale + listed later change); LIFO undo restored exact initial state",
            telemetry: harness.telemetry,
          };
        } finally {
          harness.dispose();
        }
      },
    },
    {
      id: "mcp-scope-isolation",
      category: "MCP Scope & Confirm Gate",
      async run() {
        const harness = new FakeRealtimeHarness({
          actorId: ACTOR_ID,
          ledgerId: LEDGER_ID,
          versionId: VERSION_ID,
          initialData: sampleLedger(),
        });

        try {
          const readTools = toolsForScope(harness.executor.tools, "read").map((t) => t.name);
          const writeTools = toolsForScope(harness.executor.tools, "write").map((t) => t.name);

          assert.deepEqual(readTools, ["get_ledger", "list_changes"]);
          assert.equal(writeTools.includes("add_item"), true);
          assert.equal(writeTools.includes("publish_ledger"), false);
          assert.equal(readTools.includes("publish_ledger"), false);

          return {
            details: `Read scope: ${readTools.length} tools; Write scope: ${writeTools.length} tools; confirm-only publish_ledger excluded`,
            telemetry: harness.telemetry,
          };
        } finally {
          harness.dispose();
        }
      },
    },
  ];

  const results: EvalScenarioResult[] = [];
  for (const scenario of scenarios) {
    try {
      const { details, telemetry } = await scenario.run();
      results.push({ id: scenario.id, category: scenario.category, passed: true, details, telemetry });
    } catch (error) {
      results.push({
        id: scenario.id,
        category: scenario.category,
        passed: false,
        details: error instanceof Error ? error.message : String(error),
        telemetry: {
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
        },
      });
    }
  }
  return results;
}
