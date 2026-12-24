import { describe, expect, it } from "vitest";

import { InMemoryIdempotencyStore, type IdempotencyStore } from "../src/guard/idempotency.js";
import { createToolExecutor } from "../src/guard/tools.js";
import { InMemoryLedgerStore, type LedgerStore } from "../src/ledger/store.js";
import type { AgentContext, LedgerData } from "../src/ledger/types.js";

const ACTOR = "11111111-1111-4111-8111-111111111111";
const LEDGER = "22222222-2222-4222-8222-222222222222";
const VERSION = "33333333-3333-4333-8333-333333333333";

const ctx = (idempotencyKey?: string): AgentContext => ({ actorId: ACTOR, source: "voice", idempotencyKey });

const seed = (): LedgerData => ({
  groups: [
    { name: "Bay 1", items: [{ id: "m1", name: "Motor", category: "Heavy", quantity: 1, unit: "unit", unitPrice: 200 }] },
  ],
});

function memoryLedger(): InMemoryLedgerStore {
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
  return store;
}

/** Lets the next history-writing call through, then loses its reply, like a dropped connection. */
function loseNextReply(store: LedgerStore): { store: LedgerStore; arm: () => void } {
  let armed = false;
  const proxy = new Proxy(store, {
    get(target, name) {
      const member = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        const reply = await member.apply(target, args);
        if (armed && (name === "commitChange" || name === "insertChange")) {
          armed = false;
          throw new Error("connection lost");
        }
        return reply;
      };
    },
  });
  return { store: proxy, arm: () => (armed = true) };
}

/** A worker that dies after its change is saved never settles its key. */
function dyingWorker(base: IdempotencyStore): IdempotencyStore {
  const died = async () => {
    throw new Error("worker died");
  };
  return { reserve: (a, k, h) => base.reserve(a, k, h), complete: died, markMutated: died, release: died };
}

const addBolt = { ledgerId: LEDGER, group: "Bay 1", name: "Bolt", quantity: 5, unitPrice: 2 };

describe("a retry never applies a saved change twice", () => {
  it("keeps the key used when the save went through but its reply was lost", async () => {
    const ledger = memoryLedger();
    const flaky = loseNextReply(ledger);
    const { findTool, runTool } = createToolExecutor(flaky.store, new InMemoryIdempotencyStore());

    flaky.arm();
    await runTool(ctx("add-1"), findTool("add_item")!, addBolt).catch(() => undefined);
    const retry = await runTool(ctx("add-1"), findTool("add_item")!, addBolt);

    const version = await ledger.loadTargetVersion(LEDGER);
    expect(version?.data.groups[0].items.filter((item) => item.name === "Bolt")).toHaveLength(1);
    expect(retry).toMatchObject({ ok: false, code: "in_progress", message: expect.stringContaining("already ran") });
    expect(await ledger.listChanges(LEDGER)).toHaveLength(1);
  });

  it.each([
    ["add_item", addBolt],
    ["update_item", { ledgerId: LEDGER, item: "Motor", quantity: 3 }],
    ["remove_item", { ledgerId: LEDGER, item: "Motor" }],
    ["publish_ledger", { ledgerId: LEDGER }],
  ])("says %s already ran when its worker died and the key went stale", async (toolName, input) => {
    let now = 0;
    const keys = new InMemoryIdempotencyStore({ now: () => now });
    const ledger = memoryLedger();

    const dying = createToolExecutor(ledger, dyingWorker(keys));
    await dying.runTool(ctx("k"), dying.findTool(toolName)!, input);

    now += 3 * 60_000;
    const healthy = createToolExecutor(ledger, keys);
    const retry = await healthy.runTool(ctx("k"), healthy.findTool(toolName)!, input);

    expect((await ledger.loadTargetVersion(LEDGER))?.revision).toBe(2);
    expect(await ledger.listChanges(LEDGER)).toHaveLength(1);
    expect(retry).toMatchObject({ ok: false, code: "in_progress", message: expect.stringContaining("already ran") });
  });

  it("undoes once when the undo's reply was lost", async () => {
    const ledger = memoryLedger();
    const flaky = loseNextReply(ledger);
    const { findTool, runTool } = createToolExecutor(flaky.store, new InMemoryIdempotencyStore());
    const added = await runTool(ctx("add-1"), findTool("add_item")!, addBolt);
    if (!added.ok) throw new Error("expected the add to work");

    flaky.arm();
    await runTool(ctx("undo-1"), findTool("undo_change")!, { changeId: added.changeId }).catch(() => undefined);
    const retry = await runTool(ctx("undo-1"), findTool("undo_change")!, { changeId: added.changeId });

    expect(retry).toMatchObject({ ok: false, code: "in_progress", message: expect.stringContaining("already ran") });
    const original = await ledger.loadChange(added.changeId!);
    expect(original?.undoneAt).not.toBeNull();
    expect(original?.undoneByChangeId).not.toBeNull();
    expect((await ledger.loadTargetVersion(LEDGER))?.revision).toBe(3);
  });

  it("still lets a corrected retry run after a refusal that changed nothing", async () => {
    const ledger = memoryLedger();
    const { findTool, runTool } = createToolExecutor(ledger, new InMemoryIdempotencyStore());

    const refused = await runTool(ctx("k"), findTool("update_item")!, { ledgerId: LEDGER, item: "Pump", quantity: 2 });
    expect(refused).toMatchObject({ ok: false, code: "not_found" });
    const corrected = await runTool(ctx("k"), findTool("update_item")!, { ledgerId: LEDGER, item: "Motor", quantity: 2 });
    expect(corrected.ok).toBe(true);
  });
});
