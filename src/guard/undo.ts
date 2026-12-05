import { z } from "zod";

import type { LedgerStore } from "../ledger/store.js";
import type { AgentContext, LedgerChangeRow, LedgerData, LedgerVersion } from "../ledger/types.js";
import { canonicalJson } from "./idempotency.js";
import { fail, type ToolFailure, type ToolResult } from "./types.js";

const isUndone = (change: Pick<LedgerChangeRow, "undoneAt" | "undoneByChangeId">): boolean =>
  change.undoneAt !== null || change.undoneByChangeId !== null;

const sameJson = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

const alreadyUndone = (change: LedgerChangeRow): ToolFailure =>
  fail("already_undone", `"${change.summary}" was already undone.`);

async function loadUndoableChange(
  store: LedgerStore,
  ctx: AgentContext,
  changeId: string,
): Promise<LedgerChangeRow | ToolFailure> {
  if (!(await store.isTrustedActor(ctx.actorId))) return fail("unauthorized", "Trusted actor required.");
  if (!z.string().uuid().safeParse(changeId).success) return fail("validation", "A valid change UUID is required.");

  const change = await store.loadChange(changeId);
  if (!change) return fail("not_found", "Change not found.");
  if (isUndone(change)) return alreadyUndone(change);
  if (change.kind === "action") {
    return fail("not_undoable", `"${change.summary}" cannot be undone.`);
  }
  return change;
}

/** Describes what undoing a change would restore, without writing anything. */
export async function previewUndo(
  store: LedgerStore,
  ctx: AgentContext,
  changeId: string,
): Promise<{ ok: true; summary: string } | ToolFailure> {
  const change = await loadUndoableChange(store, ctx, changeId);
  return "ok" in change ? change : { ok: true, summary: `Undo: ${change.summary}` };
}

/**
 * Restores what one agent change replaced, logged as its own compensating change.
 * Claims the change atomically first so two concurrent undos cannot both apply.
 * Refuses with `stale` if later un-undone changes sit on top of it, listing them
 * so the caller can undo in LIFO order instead of silently clobbering later edits.
 */
export async function undoChange(
  store: LedgerStore,
  ctx: AgentContext,
  changeId: string,
): Promise<ToolResult> {
  const change = await loadUndoableChange(store, ctx, changeId);
  if ("ok" in change) return change;

  if (!(await store.claimUndo(change.id))) return alreadyUndone(change);

  let result: ToolResult | undefined;
  try {
    result = await undoEditChange(store, ctx, change);
    return result;
  } finally {
    if (!result?.ok) {
      await store.releaseUndo(change.id);
    }
  }
}

async function undoEditChange(
  store: LedgerStore,
  ctx: AgentContext,
  change: LedgerChangeRow,
): Promise<ToolResult> {
  if (!change.versionId || change.revisionAfter === null || !change.beforeData) {
    return fail("unexpected", "The change is missing its saved before-state.");
  }

  const version = await store.loadTargetVersion(change.ledgerId, change.versionId);
  if (!version) return fail("not_found", "Ledger version not found.");
  if (version.isPublished) {
    return fail("published", `Version ${version.versionNumber} is published and locked, so it cannot be undone.`);
  }

  const leftBehind = await stateLeftBehind(store, change.revisionAfter, version);
  if (!leftBehind || !sameJson(version.data, leftBehind)) {
    return staleFailure(store, change, version.id);
  }

  const saved = await store.saveVersion(change.ledgerId, version.id, version.revision, change.beforeData);
  if (!saved.ok) {
    return saved.code === "conflict"
      ? staleFailure(store, change, version.id)
      : fail(saved.code, saved.message);
  }

  const summary = `Undid: ${change.summary}`;
  const undoRow = await store.insertChange(ctx, {
    ledgerId: change.ledgerId,
    versionId: version.id,
    kind: "edit",
    summary,
    command: { kind: "undo", change_id: change.id },
    revisionBefore: version.revision,
    revisionAfter: saved.revision,
    beforeData: version.data,
  });
  await store.linkUndo(change.id, undoRow.id);

  return {
    ok: true,
    changeId: undoRow.id,
    summary,
    data: {
      ledgerId: change.ledgerId,
      versionId: version.id,
      revision: saved.revision,
      undoneChangeId: change.id,
    },
  };
}

async function stateLeftBehind(
  store: LedgerStore,
  revisionAfter: number,
  version: LedgerVersion,
): Promise<LedgerData | null> {
  if (version.revision === revisionAfter) return version.data;
  return store.findFollowingChangeBeforeData(version.id, revisionAfter);
}

async function staleFailure(
  store: LedgerStore,
  change: LedgerChangeRow,
  versionId: string,
): Promise<ToolFailure> {
  const rows = await store.listLaterChanges(change.ledgerId, versionId, change.createdAt);
  const laterIds = new Set(rows.map((row) => row.id));
  const later = rows
    .filter((row) => !isUndone(row) && !laterIds.has(undoneChangeId(row.command) ?? ""))
    .map((row) => row.summary);

  return fail(
    "stale",
    later.length > 0
      ? `"${change.summary}" cannot be undone until these later changes are undone: ${later.join("; ")}`
      : `"${change.summary}" cannot be undone because the ledger was edited after it.`,
    { later },
  );
}

function undoneChangeId(command: Record<string, unknown>): string | undefined {
  return command.kind === "undo" && typeof command.change_id === "string" ? command.change_id : undefined;
}
