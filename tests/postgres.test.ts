import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { PostgresIdempotencyStore, type IdempotencyStore } from "../src/guard/idempotency.js";
import { createToolExecutor } from "../src/guard/tools.js";
import type { ToolResult } from "../src/guard/types.js";
import { PostgresLedgerStore } from "../src/ledger/store.js";
import type { AgentContext } from "../src/ledger/types.js";

/** Point this at a throwaway database with sql/001-003 applied. These tests add triggers and rows. */
const url = process.env.GUARD_TEST_DATABASE_URL;

describe.skipIf(!url)("Postgres stores", () => {
  const pool = new pg.Pool({ connectionString: url });
  const ledger = new PostgresLedgerStore(pool);
  const keys = new PostgresIdempotencyStore(pool);
  const executor = createToolExecutor(ledger, keys);
  const actorId = randomUUID();
  let ledgerId: string;

  const run = (toolName: string, input: Record<string, unknown>, key?: string, via = executor): Promise<ToolResult> => {
    const ctx: AgentContext = { actorId, source: "mcp", idempotencyKey: key };
    return via.runTool(ctx, via.findTool(toolName)!, input);
  };
  const bolt = () => ({ ledgerId, group: "Bay 1", name: "Bolt", quantity: 5, unitPrice: 2 });
  const ageKeys = () =>
    pool.query(`UPDATE public.agent_idempotency_keys SET created_at = now() - interval '3 minutes' WHERE actor_id = $1`, [actorId]);

  const breakHistory = () =>
    pool.query(`
      CREATE OR REPLACE FUNCTION public.test_history_down() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'history insert failed'; END $$;
      CREATE TRIGGER test_history_down BEFORE INSERT ON public.ledger_changes
        FOR EACH ROW EXECUTE FUNCTION public.test_history_down();`);
  const fixHistory = () => pool.query(`DROP TRIGGER IF EXISTS test_history_down ON public.ledger_changes`);

  const dying = createToolExecutor(ledger, {
    reserve: (a, k, h) => keys.reserve(a, k, h),
    complete: () => Promise.reject(new Error("worker died")),
    markMutated: () => Promise.reject(new Error("worker died")),
    release: () => Promise.reject(new Error("worker died")),
  } satisfies IdempotencyStore);

  beforeEach(async () => {
    const { rows } = await pool.query(`INSERT INTO public.ledgers (title) VALUES ('Test') RETURNING id`);
    ledgerId = rows[0].id;
    await pool.query(`INSERT INTO public.ledger_versions (ledger_id, version_number) VALUES ($1, 1)`, [ledgerId]);
  });
  afterEach(async () => {
    await fixHistory();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("saves nothing when the history entry fails, so the retry applies the change once", async () => {
    await breakHistory();
    await expect(run("add_item", bolt(), "add-once")).rejects.toThrow("history insert failed");
    await fixHistory();

    const retry = await run("add_item", bolt(), "add-once");
    expect(retry.ok).toBe(true);

    const version = await ledger.loadTargetVersion(ledgerId);
    expect(version?.data.groups[0].items).toHaveLength(1);
    expect(version?.revision).toBe(2);
    expect(await ledger.listChanges(ledgerId)).toHaveLength(1);
  });

  it("publishes nothing when the history entry fails", async () => {
    await breakHistory();
    await expect(run("publish_ledger", { ledgerId }, "publish-once")).rejects.toThrow("history insert failed");
    await fixHistory();

    expect((await ledger.loadTargetVersion(ledgerId))?.isPublished).toBe(false);
    expect((await run("publish_ledger", { ledgerId }, "publish-once")).ok).toBe(true);
    expect(await ledger.listChanges(ledgerId)).toHaveLength(1);
  });

  it("undoes nothing when the history entry fails, and leaves the change undoable", async () => {
    const added = await run("add_item", bolt());
    if (!added.ok) throw new Error("expected the add to work");
    await breakHistory();
    await expect(run("undo_change", { changeId: added.changeId }, "undo-once")).rejects.toThrow("history insert failed");
    await fixHistory();

    expect((await ledger.loadTargetVersion(ledgerId))?.revision).toBe(2);
    const undone = await run("undo_change", { changeId: added.changeId }, "undo-once");
    expect(undone.ok).toBe(true);
    if (!undone.ok) return;
    expect((await ledger.loadTargetVersion(ledgerId))?.data).toEqual({ groups: [] });
    expect((await ledger.loadChange(added.changeId!))?.undoneByChangeId).toBe(undone.changeId);
  });

  it("does not run a change again after its worker died and the key went stale", async () => {
    expect((await run("add_item", bolt(), "crash-add", dying)).ok).toBe(true);
    await ageKeys();

    const retry = await run("add_item", bolt(), "crash-add");
    expect((await ledger.loadTargetVersion(ledgerId))?.data.groups[0].items).toHaveLength(1);
    expect(retry).toMatchObject({ ok: false, code: "in_progress", message: expect.stringContaining("already ran") });
  });

  it("lets only one of two undos made at the same moment through", async () => {
    const added = await run("add_item", bolt());
    if (!added.ok) throw new Error("expected the add to work");
    const undo = () => run("undo_change", { changeId: added.changeId });
    const results = await Promise.all([undo(), undo()]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ code: "already_undone" });
    expect((await ledger.loadTargetVersion(ledgerId))?.revision).toBe(3);
  });

  it("applies two different edits made at the same moment to two versions of one ledger", async () => {
    const { rows } = await pool.query(
      `INSERT INTO public.ledger_versions (ledger_id, version_number) VALUES ($1, 2) RETURNING id`,
      [ledgerId],
    );
    const first = await pool.query(`SELECT id FROM public.ledger_versions WHERE ledger_id = $1 AND version_number = 1`, [ledgerId]);
    const results = await Promise.all(
      [rows[0].id, first.rows[0].id].map((versionId) => run("add_item", { ...bolt(), versionId })),
    );
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect((await ledger.listChanges(ledgerId)).map((change) => change.changeNumber).sort()).toEqual([1, 2]);
  });
});
