import { describe, expect, it, vi } from "vitest";

import { InMemoryIdempotencyStore, requestHash, runOnce, type IdempotencyStore } from "../src/guard/idempotency.js";
import type { AgentContext } from "../src/ledger/types.js";

const ctx = (idempotencyKey?: string): AgentContext => ({
  actorId: "11111111-1111-4111-8111-111111111111",
  source: "voice",
  idempotencyKey,
});

describe("idempotency", () => {
  it("hashes canonical JSON identically regardless of key order", () => {
    const a = requestHash("update_item", { b: 2, a: { z: 9, y: 8 } });
    const b = requestHash("update_item", { a: { y: 8, z: 9 }, b: 2 });
    const c = requestHash("update_item", { a: { y: 8, z: 10 }, b: 2 });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("replays stored result on retry and blocks conflicting payload", async () => {
    const store = new InMemoryIdempotencyStore();
    const run = vi.fn(async () => ({ ok: true as const, summary: "Deleted item." }));

    const first = await runOnce(store, ctx("k-1"), "remove_item", { itemId: "a" }, run);
    const replay = await runOnce(store, ctx("k-1"), "remove_item", { itemId: "a" }, run);
    const conflict = await runOnce(store, ctx("k-1"), "remove_item", { itemId: "b" }, run);

    expect(first).toEqual({ ok: true, summary: "Deleted item." });
    expect(replay).toEqual(first);
    expect(run).toHaveBeenCalledTimes(1);
    expect(conflict).toMatchObject({ ok: false, code: "idempotency_conflict" });
  });

  it("returns in_progress for concurrent retries and releases key on refusal", async () => {
    const store = new InMemoryIdempotencyStore();
    let releaseWork!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });

    const firstPromise = runOnce(store, ctx("k-2"), "add_item", { name: "Bolt" }, async () => {
      await gate;
      return { ok: false, code: "validation", message: "Bad input" };
    });

    const concurrent = await runOnce(store, ctx("k-2"), "add_item", { name: "Bolt" }, async () => ({
      ok: true,
      summary: "Should not run",
    }));
    expect(concurrent).toMatchObject({ ok: false, code: "in_progress" });

    releaseWork();
    const first = await firstPromise;
    expect(first).toMatchObject({ ok: false, code: "validation" });

    // Key was released after ok:false, so retry can now execute.
    const retry = await runOnce(store, ctx("k-2"), "add_item", { name: "Bolt" }, async () => ({
      ok: true,
      summary: "Added Bolt.",
    }));
    expect(retry).toEqual({ ok: true, summary: "Added Bolt." });
  });

  it("marks key mutated when storing result fails after mutation landed", async () => {
    const base = new InMemoryIdempotencyStore();
    const flakyStore: IdempotencyStore = {
      reserve: (a, k, h) => base.reserve(a, k, h),
      complete: async () => {
        throw new Error("DB transient write failure");
      },
      markMutated: (a, k) => base.markMutated(a, k),
      release: (a, k) => base.release(a, k),
    };

    const first = await runOnce(flakyStore, ctx("k-3"), "add_item", { name: "Panel" }, async () => ({
      ok: true,
      summary: "Added Panel.",
    }));
    expect(first.ok).toBe(true);

    const retry = await runOnce(flakyStore, ctx("k-3"), "add_item", { name: "Panel" }, async () => ({
      ok: true,
      summary: "Duplicate must never run",
    }));
    expect(retry).toMatchObject({ ok: false, code: "in_progress" });
  });
});
