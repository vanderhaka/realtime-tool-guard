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

export type ChangeInsert = {
  ledgerId: string;
  versionId: string | null;
  kind: LedgerChangeKind;
  summary: string;
  command: Record<string, unknown>;
  revisionBefore?: number | null;
  revisionAfter?: number | null;
  beforeData?: LedgerData | null;
};

export interface LedgerStore {
  isTrustedActor(actorId: string): Promise<boolean>;
  loadTargetVersion(ledgerId: string, versionId?: string): Promise<LedgerVersion | null>;
  saveVersion(ledgerId: string, versionId: string, expectedRevision: number, data: LedgerData): Promise<MutateVersionResult>;
  publishVersion(ledgerId: string, versionId: string, expectedRevision: number): Promise<MutateVersionResult>;
  insertChange(ctx: AgentContext, change: ChangeInsert): Promise<LedgerChangeRow>;
  loadChange(changeId: string): Promise<LedgerChangeRow | null>;
  listChanges(ledgerId: string, limit?: number): Promise<LedgerChangeRow[]>;
  listLaterChanges(ledgerId: string, versionId: string, afterCreatedAt: string): Promise<LedgerChangeRow[]>;
  findFollowingChangeBeforeData(versionId: string, revisionAfter: number): Promise<LedgerData | null>;
  claimUndo(changeId: string): Promise<boolean>;
  releaseUndo(changeId: string): Promise<void>;
  linkUndo(originalId: string, undoId: string): Promise<void>;
}

/**
 * Zero-dependency in-memory LedgerStore with the exact same optimistic-concurrency
 * and atomic-undo-claim semantics as the Postgres RPCs. Used by unit tests and
 * the offline deterministic eval harness.
 */
export class InMemoryLedgerStore implements LedgerStore {
  private versions = new Map<string, LedgerVersion>();
  private changes: LedgerChangeRow[] = [];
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

  async saveVersion(
    ledgerId: string,
    versionId: string,
    expectedRevision: number,
    data: LedgerData,
  ): Promise<MutateVersionResult> {
    const row = this.versions.get(versionId);
    if (!row || row.ledgerId !== ledgerId) return { ok: false, code: "not_found", message: "Ledger version not found" };
    if (row.isPublished) return { ok: false, code: "published", message: "Version is published and locked" };
    if (row.revision !== expectedRevision) {
      return { ok: false, code: "conflict", message: "Version revision changed concurrently" };
    }
    row.data = cloneLedgerData(data);
    row.revision += 1;
    return { ok: true, revision: row.revision };
  }

  async publishVersion(ledgerId: string, versionId: string, expectedRevision: number): Promise<MutateVersionResult> {
    const row = this.versions.get(versionId);
    if (!row || row.ledgerId !== ledgerId) return { ok: false, code: "not_found", message: "Ledger version not found" };
    if (row.isPublished) return { ok: false, code: "published", message: "Version is already published" };
    if (row.revision !== expectedRevision) {
      return { ok: false, code: "conflict", message: "Version revision changed concurrently" };
    }
    row.isPublished = true;
    row.revision += 1;
    return { ok: true, revision: row.revision };
  }

  async insertChange(ctx: AgentContext, change: ChangeInsert): Promise<LedgerChangeRow> {
    const existingForLedger = this.changes.filter((c) => c.ledgerId === change.ledgerId);
    this.clockTick += 1;
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, this.clockTick)).toISOString();
    const row: LedgerChangeRow = {
      id: randomUUID(),
      ledgerId: change.ledgerId,
      versionId: change.versionId,
      changeNumber: existingForLedger.length + 1,
      actorId: ctx.actorId,
      source: ctx.source,
      kind: change.kind,
      summary: change.summary,
      command: structuredClone(change.command),
      revisionBefore: change.revisionBefore ?? null,
      revisionAfter: change.revisionAfter ?? null,
      beforeData: change.beforeData ? cloneLedgerData(change.beforeData) : null,
      undoneAt: null,
      undoneByChangeId: null,
      createdAt,
    };
    this.changes.push(row);
    return structuredClone(row);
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

  async claimUndo(changeId: string): Promise<boolean> {
    const row = this.changes.find((c) => c.id === changeId);
    if (!row || row.undoneAt !== null) return false;
    row.undoneAt = new Date().toISOString();
    return true;
  }

  async releaseUndo(changeId: string): Promise<void> {
    const row = this.changes.find((c) => c.id === changeId);
    if (row && row.undoneByChangeId === null) {
      row.undoneAt = null;
    }
  }

  async linkUndo(originalId: string, undoId: string): Promise<void> {
    const row = this.changes.find((c) => c.id === originalId);
    if (row) {
      row.undoneByChangeId = undoId;
    }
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

  async insertChange(ctx: AgentContext, change: ChangeInsert): Promise<LedgerChangeRow> {
    const { rows } = await this.pool.query(
      `INSERT INTO public.ledger_changes
         (ledger_id, version_id, change_number, actor_id, source, kind, summary, command, revision_before, revision_after, before_data)
       VALUES (
         $1, $2,
         (SELECT COALESCE(MAX(change_number), 0) + 1 FROM public.ledger_changes WHERE ledger_id = $1),
         $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb
       )
       RETURNING *`,
      [
        change.ledgerId,
        change.versionId,
        ctx.actorId,
        ctx.source,
        change.kind,
        change.summary,
        JSON.stringify(change.command),
        change.revisionBefore ?? null,
        change.revisionAfter ?? null,
        change.beforeData ? JSON.stringify(change.beforeData) : null,
      ],
    );
    return mapChangeRow(rows[0]);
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

  async claimUndo(changeId: string): Promise<boolean> {
    const { rows } = await this.pool.query(`SELECT public.claim_ledger_undo($1) AS claimed`, [changeId]);
    return Boolean(rows[0]?.claimed);
  }

  async releaseUndo(changeId: string): Promise<void> {
    await this.pool.query(`SELECT public.release_ledger_undo($1)`, [changeId]);
  }

  async linkUndo(originalId: string, undoId: string): Promise<void> {
    await this.pool.query(`SELECT public.link_ledger_undo($1, $2)`, [originalId, undoId]);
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
