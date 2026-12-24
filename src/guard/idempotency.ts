import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";

import type { AgentContext } from "../ledger/types.js";
import type { ToolResult } from "./types.js";

export type IdempotencyReservation =
  | { state: "reserved" }
  | { state: "replay"; result: ToolResult }
  | { state: "in_progress" }
  | { state: "mutated" }
  | { state: "conflict" };

const ReservationSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("reserved") }),
  z.object({
    state: z.literal("replay"),
    result: z.custom<ToolResult>((value) => typeof value === "object" && value !== null),
  }),
  z.object({ state: z.literal("in_progress") }),
  z.object({ state: z.literal("mutated") }),
  z.object({ state: z.literal("conflict") }),
]);

export interface IdempotencyStore {
  reserve(actorId: string, key: string, hash: string): Promise<IdempotencyReservation>;
  complete(actorId: string, key: string, result: ToolResult): Promise<void>;
  markMutated(actorId: string, key: string): Promise<void>;
  release(actorId: string, key: string): Promise<void>;
}

/** JSON with object keys sorted recursively, so equivalent inputs hash identically. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry,
  );
}

/** Deterministic SHA-256 request fingerprint binding an Idempotency-Key to (toolName, input). */
export function requestHash(toolName: string, input: unknown): string {
  return createHash("sha256").update(canonicalJson({ tool: toolName, input })).digest("hex");
}

/**
 * Runs a mutating tool at most once per (actorId, idempotencyKey).
 *
 * The key is reserved BEFORE target resolution or writes so a network retry
 * replays the stored result even when the first call's target no longer exists
 * (such as a retried delete). A failed or refused call releases the key so a
 * corrected retry can run. If storing the result fails after a mutation landed,
 * the key is marked `mutated` so no retry can ever take over and double-apply.
 *
 * `hasApplied` reports whether this key already saved a change. It is asked when a
 * call fails or is refused, because the save may have gone through before the reply
 * was lost, or in an earlier call whose worker died. If it cannot answer, the key
 * stays reserved instead of being freed on a guess.
 */
export async function runOnce(
  store: IdempotencyStore,
  ctx: AgentContext,
  toolName: string,
  input: unknown,
  run: () => Promise<ToolResult>,
  hasApplied: () => Promise<boolean> = async () => false,
): Promise<ToolResult> {
  if (!ctx.idempotencyKey) return run();

  const reservation = await store.reserve(ctx.actorId, ctx.idempotencyKey, requestHash(toolName, input));
  if (reservation.state === "replay") return reservation.result;
  if (reservation.state === "in_progress") {
    return {
      ok: false,
      code: "in_progress",
      message: "This call is still running. Wait a moment, then check list_changes before retrying.",
    };
  }
  if (reservation.state === "mutated") return alreadyRan();
  if (reservation.state === "conflict") {
    return {
      ok: false,
      code: "idempotency_conflict",
      message: "This Idempotency-Key was already used for a different call.",
    };
  }

  let result: ToolResult;
  try {
    result = await run();
  } catch (runError) {
    if (await settleFailedCall(store, ctx.actorId, ctx.idempotencyKey, hasApplied)) return alreadyRan();
    throw runError;
  }

  if (!result.ok) {
    if (await settleFailedCall(store, ctx.actorId, ctx.idempotencyKey, hasApplied)) return alreadyRan();
    return result;
  }

  await completeWithFallback(store, ctx.actorId, ctx.idempotencyKey, result);
  return result;
}

const alreadyRan = (): ToolResult => ({
  ok: false,
  code: "in_progress",
  message: "This change already ran; check list_changes before retrying.",
  alreadyApplied: true,
});

/** Frees the key if nothing was saved under it. Returns true when a change was saved. */
async function settleFailedCall(
  store: IdempotencyStore,
  actorId: string,
  key: string,
  hasApplied: () => Promise<boolean>,
): Promise<boolean> {
  let applied: boolean;
  try {
    applied = await hasApplied();
  } catch {
    return false;
  }
  await (applied ? store.markMutated(actorId, key) : store.release(actorId, key)).catch(() => undefined);
  return applied;
}

async function completeWithFallback(
  store: IdempotencyStore,
  actorId: string,
  key: string,
  result: ToolResult,
): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await store.complete(actorId, key, result);
      return;
    } catch {
      // Retry once before falling back to status-only mutated marker.
    }
  }
  await store.markMutated(actorId, key).catch(() => undefined);
}

type MemoryRow = {
  requestHash: string;
  status: "pending" | "mutated" | "done";
  result: ToolResult | null;
  createdAtMs: number;
};

/** In-memory IdempotencyStore mirroring sql/003_idempotency.sql semantics. */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private rows = new Map<string, MemoryRow>();
  private readonly staleMs: number;
  private readonly now: () => number;

  constructor(options?: { staleMs?: number; now?: () => number }) {
    this.staleMs = options?.staleMs ?? 2 * 60_000;
    this.now = options?.now ?? (() => Date.now());
  }

  private compositeKey(actorId: string, key: string): string {
    return `${actorId}\u0000${key}`;
  }

  async reserve(actorId: string, key: string, hash: string): Promise<IdempotencyReservation> {
    const id = this.compositeKey(actorId, key);
    const existing = this.rows.get(id);
    if (!existing) {
      this.rows.set(id, { requestHash: hash, status: "pending", result: null, createdAtMs: this.now() });
      return { state: "reserved" };
    }
    if (existing.requestHash !== hash) return { state: "conflict" };
    if (existing.status === "done" && existing.result) {
      return { state: "replay", result: structuredClone(existing.result) };
    }
    if (existing.status === "mutated") return { state: "mutated" };
    if (this.now() - existing.createdAtMs < this.staleMs) return { state: "in_progress" };

    existing.createdAtMs = this.now();
    return { state: "reserved" };
  }

  async complete(actorId: string, key: string, result: ToolResult): Promise<void> {
    const row = this.rows.get(this.compositeKey(actorId, key));
    if (row && row.status === "pending") {
      row.status = "done";
      row.result = structuredClone(result);
    }
  }

  async markMutated(actorId: string, key: string): Promise<void> {
    const row = this.rows.get(this.compositeKey(actorId, key));
    if (row && row.status === "pending") {
      row.status = "mutated";
    }
  }

  async release(actorId: string, key: string): Promise<void> {
    const id = this.compositeKey(actorId, key);
    const row = this.rows.get(id);
    if (row && row.status === "pending") {
      this.rows.delete(id);
    }
  }
}

/** PostgreSQL IdempotencyStore backed by sql/003_idempotency.sql RPCs. */
export class PostgresIdempotencyStore implements IdempotencyStore {
  constructor(private readonly pool: Pool) {}

  async reserve(actorId: string, key: string, hash: string): Promise<IdempotencyReservation> {
    const { rows } = await this.pool.query(
      `SELECT public.reserve_agent_idempotency_key($1, $2, $3) AS reservation`,
      [actorId, key, hash],
    );
    return ReservationSchema.parse(rows[0]?.reservation);
  }

  async complete(actorId: string, key: string, result: ToolResult): Promise<void> {
    await this.pool.query(`SELECT public.complete_agent_idempotency_key($1, $2, $3::jsonb)`, [
      actorId,
      key,
      JSON.stringify(result),
    ]);
  }

  async markMutated(actorId: string, key: string): Promise<void> {
    await this.pool.query(`SELECT public.mark_agent_idempotency_key_mutated($1, $2)`, [actorId, key]);
  }

  async release(actorId: string, key: string): Promise<void> {
    await this.pool.query(`SELECT public.release_agent_idempotency_key($1, $2)`, [actorId, key]);
  }
}
