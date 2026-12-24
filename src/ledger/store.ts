import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

import {
  cloneLedgerData,
  type AgentContext,
  type LedgerChangeKind,
  type LedgerChangeRow,
  type LedgerData,
  type LedgerVersion,
} from "./types.js";

export type MutateVersionResult =
  | { ok: true; revision: number }
  | { ok: false; code: "not_found" | "published" | "conflict" | "validation"; message: string };

/** One agent change: what to do to the version, and the history entry that goes with it. */
export type ChangeCommit = {
  ledgerId: string;
  versionId: string;
  expectedRevision: number;
  summary: string;
  command: Record<string, unknown>;
} & (
  | {
      operation: "save";
      data: LedgerData;
      beforeData: LedgerData;
      /** The change this one reverses, marked undone in the same commit. */
      undoesChangeId?: string;
    }
  | { operation: "publish" }
);

export type CommitResult =
  | { ok: true; revision: number; changeId: string }
  | {
      ok: false;
      code: "not_found" | "published" | "conflict" | "validation" | "already_applied" | "already_undone";
      message: string;
    };

export interface LedgerStore {
  isTrustedActor(actorId: string): Promise<boolean>;
  loadTargetVersion(ledgerId: string, versionId?: string): Promise<LedgerVersion | null>;
  /**
   * Applies the change and records its history entry together: both happen or neither does.
   * Refuses with `already_applied` if `ctx.idempotencyKey` already changed a ledger for this actor.
   */
  commitChange(ctx: AgentContext, change: ChangeCommit): Promise<CommitResult>;
  /** Whether a change made with this Idempotency-Key was saved. */
  hasAppliedKey(actorId: string, idempotencyKey: string): Promise<boolean>;
  loadChange(changeId: string): Promise<LedgerChangeRow | null>;
  listChanges(ledgerId: string, limit?: number): Promise<LedgerChangeRow[]>;
  listLaterChanges(ledgerId: string, versionId: string, afterCreatedAt: string): Promise<LedgerChangeRow[]>;
  findFollowingChangeBeforeData(versionId: string, revisionAfter: number): Promise<LedgerData | null>;
}

/**
 * Zero-dependency in-memory LedgerStore with the exact same optimistic-concurrency
 * and all-or-nothing commit semantics as the Postgres RPCs. Used by unit tests and
 * the offline deterministic eval harness.
 */
export class InMemoryLedgerStore implements LedgerStore {
  private versions = new Map<string, LedgerVersion>();
  private changes: LedgerChangeRow[] = [];
  private appliedKeys = new Set<string>();
  private trustedActors = new Set<string>();
  private clockTick = 0;

  constructor(options?: { trustedActors?: string[] }) {
    for (const actor of options?.trustedActors ?? []) {
      this.trustedActors.add(actor);
    }
  }

  allowActor(actorId: string): void {
    this.trustedActors.add(actorId);
  }

  seedVersion(version: LedgerVersion): void {
    this.versions.set(version.id, {
      ...version,
      data: cloneLedgerData(version.data),
    });
  }

  async isTrustedActor(actorId: string): Promise<boolean> {
    return this.trustedActors.size === 0 || this.trustedActors.has(actorId);
  }

  async loadTargetVersion(ledgerId: string, versionId?: string): Promise<LedgerVersion | null> {
    if (versionId) {
      const found = this.versions.get(versionId);
      if (!found || found.ledgerId !== ledgerId) return null;
      return { ...found, data: cloneLedgerData(found.data) };
    }
    const matching = [...this.versions.values()]
      .filter((v) => v.ledgerId === ledgerId)
      .sort((a, b) => b.versionNumber - a.versionNumber);
    const latest = matching[0];
    return latest ? { ...latest, data: cloneLedgerData(latest.data) } : null;
  }

  /** Saves without a history entry, for edits made outside the agent tools. */
  async saveVersion(
    ledgerId: string,
    versionId: string,
    expectedRevision: number,
    data: LedgerData,
  ): Promise<MutateVersionResult> {
    return this.mutateVersion(ledgerId, versionId, expectedRevision, data);
  }

  /** Publishes without a history entry, for publishing outside the agent tools. */
  async publishVersion(ledgerId: string, versionId: string, expectedRevision: number): Promise<MutateVersionResult> {
    return this.mutateVersion(ledgerId, versionId, expectedRevision, "publish");
  }

  private mutateVersion(
    ledgerId: string,
    versionId: string,
    expectedRevision: number,
    change: LedgerData | "publish",
  ): MutateVersionResult {
    const row = this.versions.get(versionId);
    if (!row || row.ledgerId !== ledgerId) return { ok: false, code: "not_found", message: "Ledger version not found" };
    if (row.isPublished) return { ok: false, code: "published", message: "Version is published and locked" };
    if (row.revision !== expectedRevision) {
      return { ok: false, code: "conflict", message: "Version revision changed concurrently" };
    }
    if (change === "publish") row.isPublished = true;
    else row.data = cloneLedgerData(change);
    row.revision += 1;
    return { ok: true, revision: row.revision };
  }

  async commitChange(ctx: AgentContext, change: ChangeCommit): Promise<CommitResult> {
    const appliedKey = ctx.idempotencyKey ? this.compositeKey(ctx.actorId, ctx.idempotencyKey) : null;
    if (appliedKey && this.appliedKeys.has(appliedKey)) {
      return { ok: false, code: "already_applied", message: "This Idempotency-Key already changed the ledger" };
    }

    const isSave = change.operation === "save";
    const undoesChangeId = isSave ? change.undoesChangeId : undefined;
    const original = undoesChangeId ? this.changes.find((c) => c.id === undoesChangeId) : undefined;
    if (undoesChangeId && (!original || original.undoneAt !== null || original.undoneByChangeId !== null)) {
      return { ok: false, code: "already_undone", message: "Change was already undone" };
    }

    // Everything that can throw is copied before the first write.
    const command = structuredClone(change.command);
    const beforeData = isSave ? cloneLedgerData(change.beforeData) : null;

    const saved = this.mutateVersion(
      change.ledgerId,
      change.versionId,
      change.expectedRevision,
      isSave ? change.data : "publish",
    );
    if (!saved.ok) return saved;

    this.clockTick += 1;
    const row: LedgerChangeRow = {
      id: randomUUID(),
      ledgerId: change.ledgerId,
      versionId: change.versionId,
      changeNumber: this.changes.filter((c) => c.ledgerId === change.ledgerId).length + 1,
      actorId: ctx.actorId,
      source: ctx.source,
      kind: isSave ? "edit" : "action",
      summary: change.summary,
      command,
      revisionBefore: isSave ? change.expectedRevision : null,
      revisionAfter: isSave ? saved.revision : null,
      beforeData,
      undoneAt: null,
      undoneByChangeId: null,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.clockTick)).toISOString(),
    };
    this.changes.push(row);
    if (appliedKey) this.appliedKeys.add(appliedKey);
    if (original) {
      original.undoneAt = new Date().toISOString();
      original.undoneByChangeId = row.id;
    }
    return { ok: true, revision: saved.revision, changeId: row.id };
  }

  async hasAppliedKey(actorId: string, idempotencyKey: string): Promise<boolean> {
    return this.appliedKeys.has(this.compositeKey(actorId, idempotencyKey));
  }

  private compositeKey(actorId: string, idempotencyKey: string): string {
    return `${actorId}\u0000${idempotencyKey}`;
  }

  async loadChange(changeId: string): Promise<LedgerChangeRow | null> {
    const found = this.changes.find((c) => c.id === changeId);
    return found ? structuredClone(found) : null;
  }

  async listChanges(ledgerId: string, limit = 20): Promise<LedgerChangeRow[]> {
    const capped = Math.min(Math.max(Math.trunc(limit), 1), 100);
    return this.changes
      .filter((c) => c.ledgerId === ledgerId)
      .slice()
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, capped)
      .map((c) => structuredClone(c));
  }

  async listLaterChanges(ledgerId: string, versionId: string, afterCreatedAt: string): Promise<LedgerChangeRow[]> {
    return this.changes
      .filter((c) => c.ledgerId === ledgerId && c.versionId === versionId && c.createdAt > afterCreatedAt)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
      .slice(0, 50)
      .map((c) => structuredClone(c));
  }

  async findFollowingChangeBeforeData(versionId: string, revisionAfter: number): Promise<LedgerData | null> {
    const next = this.changes.find(
      (c) => c.versionId === versionId && c.kind === "edit" && c.revisionBefore === revisionAfter,
    );
    return next?.beforeData ? cloneLedgerData(next.beforeData) : null;
  }
}

/** PostgreSQL LedgerStore backed by sql/001_ledger.sql RPCs. */
export class PostgresLedgerStore implements LedgerStore {
  constructor(
    private readonly pool: Pool,
    private readonly trustedActorCheck: (actorId: string) => Promise<boolean> = async () => true,
  ) {}

  isTrustedActor(actorId: string): Promise<boolean> {
    return this.trustedActorCheck(actorId);
  }

  async loadTargetVersion(ledgerId: string, versionId?: string): Promise<LedgerVersion | null> {
    const result = versionId
      ? await this.pool.query(
          `SELECT id, ledger_id, version_number, label, revision, is_published, data
           FROM public.ledger_versions WHERE id = $1 AND ledger_id = $2`,
          [versionId, ledgerId],
        )
      : await this.pool.query(
          `SELECT id, ledger_id, version_number, label, revision, is_published, data
           FROM public.ledger_versions WHERE ledger_id = $1 ORDER BY version_number DESC LIMIT 1`,
          [ledgerId],
        );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      ledgerId: row.ledger_id,
      versionNumber: row.version_number,
      label: row.label,
      revision: row.revision,
      isPublished: row.is_published,
      data: row.data,
    };
  }

  /** Saves without a history entry, for edits made outside the agent tools. */
  async saveVersion(
    ledgerId: string,
    versionId: string,
    expectedRevision: number,
    data: LedgerData,
  ): Promise<MutateVersionResult> {
    const { rows } = await this.pool.query(
      `SELECT ok, code, message, revision
       FROM public.mutate_ledger_version($1, $2, 'save', $3, $4::jsonb)`,
      [ledgerId, versionId, expectedRevision, JSON.stringify(data)],
    );
    const row = rows[0];
    if (!row?.ok) {
      return { ok: false, code: row?.code ?? "validation", message: row?.message ?? "Save failed" };
    }
    return { ok: true, revision: row.revision };
  }

  /** Publishes without a history entry, for publishing outside the agent tools. */
  async publishVersion(ledgerId: string, versionId: string, expectedRevision: number): Promise<MutateVersionResult> {
    const { rows } = await this.pool.query(
      `SELECT ok, code, message, revision
       FROM public.mutate_ledger_version($1, $2, 'publish', $3, NULL)`,
      [ledgerId, versionId, expectedRevision],
    );
    const row = rows[0];
    if (!row?.ok) {
      return { ok: false, code: row?.code ?? "validation", message: row?.message ?? "Publish failed" };
    }
    return { ok: true, revision: row.revision };
  }

  async commitChange(ctx: AgentContext, change: ChangeCommit): Promise<CommitResult> {
    const save = change.operation === "save" ? change : null;
    const { rows } = await this.pool.query(
      `SELECT ok, code, message, revision, change_id
       FROM public.commit_ledger_change($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)`,
      [
        change.ledgerId,
        change.versionId,
        change.operation,
        change.expectedRevision,
        save ? JSON.stringify(save.data) : null,
        ctx.actorId,
        ctx.source,
        ctx.idempotencyKey || null,
        change.summary,
        JSON.stringify(change.command),
        save ? JSON.stringify(save.beforeData) : null,
        save?.undoesChangeId ?? null,
      ],
    );
    const row = rows[0];
    if (!row?.ok) {
      return { ok: false, code: row?.code ?? "validation", message: row?.message ?? "Commit failed" };
    }
    return { ok: true, revision: row.revision, changeId: row.change_id };
  }

  async hasAppliedKey(actorId: string, idempotencyKey: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT EXISTS (
         SELECT 1 FROM public.ledger_changes WHERE actor_id = $1 AND idempotency_key = $2
       ) AS applied`,
      [actorId, idempotencyKey],
    );
    return Boolean(rows[0]?.applied);
  }

  async loadChange(changeId: string): Promise<LedgerChangeRow | null> {
    const { rows } = await this.pool.query(`SELECT * FROM public.ledger_changes WHERE id = $1`, [changeId]);
    return rows[0] ? mapChangeRow(rows[0]) : null;
  }

  async listChanges(ledgerId: string, limit = 20): Promise<LedgerChangeRow[]> {
    const capped = Math.min(Math.max(Math.trunc(limit), 1), 100);
    const { rows } = await this.pool.query(
      `SELECT * FROM public.ledger_changes WHERE ledger_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [ledgerId, capped],
    );
    return rows.map(mapChangeRow);
  }

  async listLaterChanges(ledgerId: string, versionId: string, afterCreatedAt: string): Promise<LedgerChangeRow[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM public.ledger_changes
       WHERE ledger_id = $1 AND version_id = $2 AND created_at > $3
       ORDER BY created_at ASC LIMIT 50`,
      [ledgerId, versionId, afterCreatedAt],
    );
    return rows.map(mapChangeRow);
  }

  async findFollowingChangeBeforeData(versionId: string, revisionAfter: number): Promise<LedgerData | null> {
    const { rows } = await this.pool.query(
      `SELECT before_data FROM public.ledger_changes
       WHERE version_id = $1 AND kind = 'edit' AND revision_before = $2
       LIMIT 1`,
      [versionId, revisionAfter],
    );
    return rows[0]?.before_data ?? null;
  }
}

function mapChangeRow(row: Record<string, unknown>): LedgerChangeRow {
  return {
    id: String(row.id),
    ledgerId: String(row.ledger_id),
    versionId: row.version_id ? String(row.version_id) : null,
    changeNumber: Number(row.change_number),
    actorId: String(row.actor_id),
    source: row.source as LedgerChangeRow["source"],
    kind: row.kind as LedgerChangeKind,
    summary: String(row.summary),
    command: (row.command ?? {}) as Record<string, unknown>,
    revisionBefore: row.revision_before === null ? null : Number(row.revision_before),
    revisionAfter: row.revision_after === null ? null : Number(row.revision_after),
    beforeData: (row.before_data ?? null) as LedgerData | null,
    undoneAt: row.undone_at ? new Date(String(row.undone_at)).toISOString() : null,
    undoneByChangeId: row.undone_by_change_id ? String(row.undone_by_change_id) : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}
