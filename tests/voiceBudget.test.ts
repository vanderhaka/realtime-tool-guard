import { describe, expect, it, vi } from "vitest";

import {
  createReconnectBudget,
  createRolloverClock,
  hangUpAndSettle,
  type VoiceBudgetStore,
} from "../src/voice/budget.js";

function fakeBudgetStore(callId: string | null): VoiceBudgetStore {
  return {
    startSession: vi.fn(),
    endSession: vi.fn(),
    registerCall: vi.fn(),
    claimHangUp: vi.fn(async () => callId),
    settleSession: vi.fn(async () => undefined),
  };
}

describe("voice budget guards", () => {
  it("settles ONLY when claim succeeds and upstream confirms hang-up", async () => {
    const storeOk = fakeBudgetStore("rtc_123");
    expect(await hangUpAndSettle(storeOk, async () => true, "u1", "s1")).toBe(true);
    expect(storeOk.settleSession).toHaveBeenCalledWith("s1", "u1");

    const storeRefused = fakeBudgetStore("rtc_123");
    expect(await hangUpAndSettle(storeRefused, async () => false, "u1", "s1")).toBe(false);
    expect(storeRefused.settleSession).not.toHaveBeenCalled();

    const storeUnclaimed = fakeBudgetStore(null);
    expect(await hangUpAndSettle(storeUnclaimed, async () => true, "u1", "s1")).toBe(false);
    expect(storeUnclaimed.settleSession).not.toHaveBeenCalled();
  });

  it("caps automatic reconnects within rolling window", () => {
    const budget = createReconnectBudget({ attempts: 2, windowMs: 60_000, delaysMs: [1_000, 3_000] });
    expect(budget.next(0)).toBe(1_000);
    expect(budget.next(1_000)).toBe(3_000);
    expect(budget.next(2_000)).toBeNull();
    expect(budget.next(65_000)).toBe(1_000);
  });

  it("delays rollover while busy until hard deadline", () => {
    vi.useFakeTimers();
    try {
      let busy = true;
      const onRollover = vi.fn();
      const clock = createRolloverClock({
        sessionMs: 60_000,
        idleMs: 300_000,
        isBusy: () => busy,
        onRollover,
      });

      // Due at 54s, hard deadline at 57s
      vi.advanceTimersByTime(54_500);
      expect(onRollover).not.toHaveBeenCalled();

      busy = false;
      vi.advanceTimersByTime(5_000);
      expect(onRollover).toHaveBeenCalledWith("time_limit");
      clock.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
