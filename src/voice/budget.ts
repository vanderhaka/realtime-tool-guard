import type { Pool } from "pg";
import { z } from "zod";

export const RealtimeCallIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const HANG_UP_TIMEOUT_MS = 3_000;
export const END_CLOSE_DELAY_MS = 4_000;
export const IDLE_ROLLOVER_MS = 5 * 60_000;
const LEAD_MS = 2 * 60_000;
const HARD_LEAD_MS = 15_000;
const BUSY_RECHECK_MS = 10_000;

export type StartSessionInput = {
  userId: string;
  ledgerId: string | null;
  maxMinutes: number;
  dailyCap: number;
  monthlyCap?: number | null;
  timezone?: string;
};

export type StartSessionResult = {
  sessionId: string | null;
  grantedMinutes: number;
  usedDailyMinutes: number;
  usedMonthlyMinutes: number;
  limitReason: "daily_cap" | "monthly_cap" | null;
};

export interface VoiceBudgetStore {
  startSession(input: StartSessionInput): Promise<StartSessionResult>;
  endSession(sessionId: string, userId: string, release?: boolean): Promise<void>;
  registerCall(sessionId: string, userId: string, callId: string): Promise<boolean>;
  claimHangUp(sessionId: string, userId: string): Promise<string | null>;
  settleSession(sessionId: string, userId: string): Promise<void>;
}

/** PostgreSQL VoiceBudgetStore backed by sql/002_voice_budget.sql RPCs. */
export class PostgresVoiceBudgetStore implements VoiceBudgetStore {
  constructor(private readonly pool: Pool) {}

  async startSession(input: StartSessionInput): Promise<StartSessionResult> {
    const { rows } = await this.pool.query(
      `SELECT session_id, granted_minutes, used_daily_minutes, used_monthly_minutes, limit_reason
       FROM public.start_voice_session($1, $2, $3, $4, $5, $6)`,
      [
        input.userId,
        input.ledgerId,
        input.maxMinutes,
        input.dailyCap,
        input.monthlyCap ?? null,
        input.timezone ?? "UTC",
      ],
    );
    const row = rows[0];
    return {
      sessionId: row?.session_id ?? null,
      grantedMinutes: Number(row?.granted_minutes ?? 0),
      usedDailyMinutes: Number(row?.used_daily_minutes ?? 0),
      usedMonthlyMinutes: Number(row?.used_monthly_minutes ?? 0),
      limitReason: (row?.limit_reason ?? null) as StartSessionResult["limitReason"],
    };
  }

  async endSession(sessionId: string, userId: string, release = false): Promise<void> {
    await this.pool.query(`SELECT public.end_voice_session($1, $2, $3)`, [sessionId, userId, release]);
  }

  async registerCall(sessionId: string, userId: string, callId: string): Promise<boolean> {
    const { rows } = await this.pool.query(`SELECT public.register_voice_call($1, $2, $3) AS ok`, [
      sessionId,
      userId,
      callId,
    ]);
    return Boolean(rows[0]?.ok);
  }

  async claimHangUp(sessionId: string, userId: string): Promise<string | null> {
    const { rows } = await this.pool.query(`SELECT public.claim_voice_hangup($1, $2) AS call_id`, [
      sessionId,
      userId,
    ]);
    return rows[0]?.call_id ?? null;
  }

  async settleSession(sessionId: string, userId: string): Promise<void> {
    await this.pool.query(`SELECT public.settle_voice_session($1, $2)`, [sessionId, userId]);
  }
}

export type HangUpFn = (callId: string) => Promise<boolean>;

/**
 * Claims the session's single hang-up attempt, calls the upstream Realtime API
 * hang-up endpoint, and settles the session ONLY when upstream confirms 2xx.
 * Any failure leaves the session counting its full grant until its window passes
 * (enforcing the `RefundOnlyAfterHangUp` invariant from VoiceBudget.tla).
 */
export async function hangUpAndSettle(
  store: VoiceBudgetStore,
  hangUp: HangUpFn,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const callId = await store.claimHangUp(sessionId, userId);
  if (!callId) return false;
  const confirmed = await hangUp(callId).catch(() => false);
  if (!confirmed) return false;
  await store.settleSession(sessionId, userId);
  return true;
}

export type RolloverReason = "time_limit" | "idle";

export function rolloverTimes(sessionMs: number): { dueAtMs: number; hardDeadlineMs: number } {
  return {
    dueAtMs: Math.max(sessionMs - LEAD_MS, Math.floor(sessionMs * 0.9)),
    hardDeadlineMs: Math.max(sessionMs - HARD_LEAD_MS, Math.floor(sessionMs * 0.95)),
  };
}

/**
 * Schedules a session rollover shortly before its grant expires ("time_limit")
 * or after `idleMs` of silence ("idle"), waiting while `isBusy()` up to the
 * hard deadline. Fires at most once.
 */
export function createRolloverClock({
  sessionMs,
  idleMs = IDLE_ROLLOVER_MS,
  quietSince = Date.now(),
  isBusy,
  onRollover,
}: {
  sessionMs: number;
  idleMs?: number;
  quietSince?: number;
  isBusy: () => boolean;
  onRollover: (reason: RolloverReason) => void;
}) {
  const startedAt = Date.now();
  const { dueAtMs, hardDeadlineMs } = rolloverTimes(sessionMs);
  let fired = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let busyTimer: ReturnType<typeof setTimeout> | null = null;
  let limitTimer: ReturnType<typeof setTimeout> | null = null;
  let waiting: RolloverReason | null = null;

  const clear = () => {
    for (const timer of [idleTimer, busyTimer, limitTimer]) if (timer) clearTimeout(timer);
    idleTimer = busyTimer = limitTimer = null;
  };

  const fire = (reason: RolloverReason) => {
    if (fired) return;
    const elapsed = Date.now() - startedAt;
    if (isBusy() && elapsed < hardDeadlineMs) {
      if (busyTimer) clearTimeout(busyTimer);
      waiting = waiting === "time_limit" ? waiting : reason;
      busyTimer = setTimeout(() => fire(waiting ?? reason), Math.min(BUSY_RECHECK_MS, hardDeadlineMs - elapsed));
      return;
    }
    fired = true;
    clear();
    onRollover(reason);
  };

  limitTimer = setTimeout(() => fire("time_limit"), dueAtMs);

  const restartIdle = (at: number) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fire("idle"), Math.max(0, at + idleMs - Date.now()));
  };

  const activity = () => {
    if (fired) return;
    if (waiting === "idle" && busyTimer) {
      clearTimeout(busyTimer);
      busyTimer = null;
      waiting = null;
    }
    restartIdle(Date.now());
  };
  restartIdle(quietSince);

  return {
    activity,
    dispose: () => {
      fired = true;
      clear();
    },
  };
}

/** Bounds automatic reconnect attempts within a rolling window so a broken network stops minting sessions. */
export function createReconnectBudget({
  attempts = 3,
  windowMs = 5 * 60_000,
  delaysMs = [1_000, 3_000, 8_000],
} = {}) {
  let history: number[] = [];
  return {
    next(now = Date.now()): number | null {
      history = history.filter((time) => now - time < windowMs);
      if (history.length >= attempts) return null;
      const delay = delaysMs[Math.min(history.length, delaysMs.length - 1)];
      history.push(now);
      return delay;
    },
  };
}
