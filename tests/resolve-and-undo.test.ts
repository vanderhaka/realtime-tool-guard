import { describe, expect, it } from "vitest";

import { ApprovalGate } from "../src/guard/approval.js";
import { InMemoryIdempotencyStore } from "../src/guard/idempotency.js";
import { createToolExecutor } from "../src/guard/tools.js";
import { resolveGroup, resolveItem } from "../src/ledger/resolve.js";
import { InMemoryLedgerStore } from "../src/ledger/store.js";
import type { AgentContext, LedgerData } from "../src/ledger/types.js";

const ACTOR = "11111111-1111-4111-8111-111111111111";
const LEDGER = "22222222-2222-4222-8222-222222222222";
const VERSION = "33333333-3333-4333-8333-333333333333";

const ctx = (idempotencyKey?: string): AgentContext => ({ actorId: ACTOR, source: "voice", idempotencyKey });

function seed(): LedgerData {
  return {
    groups: [
      {
        name: "Bay 1",
        items: [
          { id: "s1", name: "Sensor", category: "Standard", quantity: 2, unit: "unit", unitPrice: 30 },
          { id: "s2", name: "Sensor", category: "Standard", quantity: 4, unit: "unit", unitPrice: 45 },
        ],
      },
      {
        name: "Bay 2",
        items: [{ id: "m1", name: "Motor", category: "Heavy", label: "backup", quantity: 1, unit: "unit", unitPrice: 200 }],
      },
    ],
  };
}

describe("resolver fail-closed semantics", () => {
  it("never conflates numbered groups and fails closed on ambiguous items", () => {
    const data = seed();
    expect(resolveGroup(data, "Bay 3")).toEqual({ kind: "none" });
    expect(resolveGroup(data, "Bay 2")).toMatchObject({ kind: "match", match: { group: "Bay 2" } });

    const ambig = resolveItem(data, { group: "Bay 1", spoken: "Sensor" });
    expect(ambig.kind).toBe("ambiguous");

    const byOrdinal = resolveItem(data, { group: "Bay 1", spoken: "second sensor" });
    expect(byOrdinal).toMatchObject({ kind: "match", match: { itemId: "s2" } });

    const byPrice = resolveItem(data, { group: "Bay 1", spoken: "$30 sensor" });
    expect(byPrice).toMatchObject({ kind: "match", match: { itemId: "s1" } });
  });
});

describe("approval gate and stale-checked undo", () => {
  it("refuses stale preview after concurrent edit and refuses out-of-order undo", async () => {
    const store = new InMemoryLedgerStore({ trustedActors: [ACTOR] });
    store.seedVersion({
      id: VERSION,
      ledgerId: LEDGER,
      versionNumber: 1,
      label: null,
      revision: 1,
      isPublished: false,
      data: seed(),
    });
    const executor = createToolExecutor(store, new InMemoryIdempotencyStore());
    const gate = new ApprovalGate(executor.previewTool, executor.runTool);

    const removeTool = executor.findTool("remove_item")!;
    const updateTool = executor.findTool("update_item")!;
    const undoTool = executor.findTool("undo_change")!;

    const previewReq = await gate.request(ctx(), removeTool, { ledgerId: LEDGER, itemId: "m1" });
    expect(previewReq.ok).toBe(true);
    if (!previewReq.ok) throw new Error("expected preview");

    // Concurrent edit bumps revision from 1 -> 2
    const edit1 = await executor.runTool(ctx("e1"), updateTool, { ledgerId: LEDGER, itemId: "s1", quantity: 9 });
    expect(edit1.ok).toBe(true);

    // Approving stale preview fails closed
    const staleRes = await gate.approve(ctx("r1"), removeTool, previewReq.approval.approvalId);
    expect(staleRes).toMatchObject({ ok: false, code: "stale_preview" });

    // Second edit bumps revision 2 -> 3
    const edit2 = await executor.runTool(ctx("e2"), updateTool, { ledgerId: LEDGER, itemId: "s2", quantity: 12 });
    expect(edit2.ok).toBe(true);
    if (!edit1.ok || !edit2.ok) throw new Error("expected edits");

    // Out-of-order undo of edit1 fails with stale and names edit2
    const badUndo = await executor.runTool(ctx("u-bad"), undoTool, { changeId: edit1.changeId! });
    expect(badUndo).toMatchObject({ ok: false, code: "stale" });

    // LIFO undo succeeds
    const okUndo2 = await executor.runTool(ctx("u-2"), undoTool, { changeId: edit2.changeId! });
    const okUndo1 = await executor.runTool(ctx("u-1"), undoTool, { changeId: edit1.changeId! });
    expect(okUndo2.ok).toBe(true);
    expect(okUndo1.ok).toBe(true);

    const finalVersion = await store.loadTargetVersion(LEDGER);
    expect(finalVersion?.data.groups[0].items[0].quantity).toBe(2);
    expect(finalVersion?.data.groups[0].items[1].quantity).toBe(4);
  });
});
