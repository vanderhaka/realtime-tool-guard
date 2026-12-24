import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryIdempotencyStore, runOnce } from "../src/guard/idempotency.js";
import type { ToolResult } from "../src/guard/types.js";
import { createPromiseWatch, type BrokenReason } from "../src/voice/promiseWatch.js";

const SAVED: ToolResult = { ok: true, summary: "Updated Relay." };
const REFUSED: ToolResult = { ok: false, code: "ambiguous", message: "Which sensor?" };

/** Plays one voice session into the watch, using the events the Realtime server sends. */
function session() {
  const broken: string[] = [];
  const reminders: BrokenReason[] = [];
  const turns: Array<{ type: string; role: string; itemId: string; content: Array<{ type: string; transcript: string | null }> }> = [];
  const watch = createPromiseWatch({
    onBroken: (id) => broken.push(id),
    remind: (reason) => reminders.push(reason),
    delayMs: 500,
  });
  let count = 0;

  return {
    broken,
    reminders,
    user(transcript: string | null) {
      count += 1;
      turns.push({ type: "message", role: "user", itemId: `u${count}`, content: [{ type: "input_audio", transcript }] });
      watch.history(turns);
      return (words: string) => {
        turns[turns.length - 1] = { ...turns[turns.length - 1], content: [{ type: "input_audio", transcript: words }] };
        watch.history(turns);
      };
    },
    call(callId: string | undefined, name = "update_item") {
      count += 1;
      watch.event({
        type: "response.done",
        response: { id: `r${count}`, status: "completed", output: [{ id: `f${count}`, type: "function_call", name, call_id: callId }] },
      });
    },
    result(callId: string, output: unknown, type = "conversation.item.done") {
      watch.event({
        type,
        item: {
          type: "function_call_output",
          call_id: callId,
          output: typeof output === "string" ? output : JSON.stringify(output),
        },
      });
    },
    says(id: string, transcript: string) {
      count += 1;
      const responseId = `r${count}`;
      watch.event({
        type: "response.done",
        response: { id: responseId, status: "completed", output: [{ id, type: "message", role: "assistant", content: [{ transcript }] }] },
      });
      watch.event({ type: "output_audio_buffer.stopped", response_id: responseId });
      vi.advanceTimersByTime(500);
    },
  };
}

describe("a claimed change that was refused", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each(["conversation.item.added", "conversation.item.done", "conversation.item.created"])(
    "is flagged and reminded once when the result arrives as %s",
    (type) => {
      const s = session();
      s.user("Set the sensor to 10");
      s.call("c1");
      s.result("c1", REFUSED, type);
      s.says("a1", "Done, updated!");
      expect(s.broken).toEqual(["a1"]);
      expect(s.reminders).toEqual(["refused"]);

      s.says("a2", "All done now.");
      expect(s.reminders).toHaveLength(1);
    },
  );

  it("is flagged when every one of several changes was refused", () => {
    const s = session();
    s.user("Set both sensors to 10");
    s.call("c1");
    s.result("c1", REFUSED);
    s.call("c2");
    s.result("c2", REFUSED);
    s.says("a1", "I've updated both sensors.");
    expect(s.broken).toEqual(["a1"]);
  });

  it("is not flagged when another change in the same turn was saved", () => {
    for (const [first, second] of [[REFUSED, SAVED], [SAVED, REFUSED]]) {
      const s = session();
      s.user("Set the second sensor to 10");
      s.call("c1");
      s.result("c1", first);
      s.call("c2");
      s.result("c2", second);
      s.says("a1", "Done, updated!");
      expect(s.broken).toEqual([]);
    }
  });

  it("does not let a change saved for an earlier request back up a refused one", () => {
    const s = session();
    s.user("Set the relay to 10");
    s.call("c1");
    s.result("c1", SAVED);
    s.user("Now the sensor");
    s.call("c2");
    s.result("c2", REFUSED);
    s.says("a1", "Done, updated!");
    expect(s.broken).toEqual(["a1"]);
  });

  it("waits for a late transcript before deciding which request a saved change belonged to", () => {
    const s = session();
    s.user("Set the relay to 10");
    s.call("c1");
    s.result("c1", SAVED);
    const transcribed = s.user(null);
    s.call("c2");
    s.result("c2", REFUSED);
    s.says("a1", "Done, updated!");
    expect(s.broken).toEqual([]);
    transcribed("Now the sensor");
    expect(s.broken).toEqual(["a1"]);
  });

  it("waits for a late transcript before blaming a refusal for a newer request no tool was called for", () => {
    for (const [words, reason] of [["Now set the relay to 5", "no_call"], ["", "refused"]] as const) {
      const s = session();
      s.user("Set the sensor to 10");
      s.call("c1");
      s.result("c1", REFUSED);
      const transcribed = s.user(null);
      s.says("a1", "Done, updated!");
      expect(s.broken).toEqual([]);
      transcribed(words);
      vi.advanceTimersByTime(500);
      expect(s.broken).toEqual(["a1"]);
      expect(s.reminders).toEqual([reason]);
    }
  });

  it("still reminds when a late result belongs to an earlier request", () => {
    for (const late of [SAVED, REFUSED]) {
      const untried = session();
      untried.user("Set the relay to 10");
      untried.call("c1");
      const transcribed = untried.user(null);
      untried.says("a1", "Done, updated!");
      untried.result("c1", late);
      transcribed("Now the sensor");
      vi.advanceTimersByTime(500);
      expect(untried.reminders).toEqual(["no_call"]);

      const refused = session();
      refused.user("Set the relay to 10");
      refused.call("c1");
      const heard = refused.user(null);
      refused.call("c2");
      refused.result("c2", REFUSED);
      refused.says("a1", "Done, updated!");
      refused.result("c1", late);
      heard("Now the sensor");
      vi.advanceTimersByTime(500);
      expect(refused.reminders).toEqual(["refused"]);
    }
  });

  it("waits for the result before judging", () => {
    const refused = session();
    refused.user("Set the relay to 10");
    refused.call("c1");
    refused.says("a1", "Done, updated!");
    expect(refused.broken).toEqual([]);
    refused.result("c1", REFUSED);
    vi.advanceTimersByTime(500);
    expect(refused.broken).toEqual(["a1"]);
    // The model has not heard the refusal yet, so only a repeat of the claim earns a reminder.
    expect(refused.reminders).toEqual([]);
    refused.says("a2", "All done.");
    expect(refused.broken).toEqual(["a1", "a2"]);
    expect(refused.reminders).toEqual(["refused"]);

    const saved = session();
    saved.user("Set the relay to 10");
    saved.call("c1");
    saved.says("a1", "Done, updated!");
    saved.result("c1", SAVED);
    vi.advanceTimersByTime(500);
    expect(saved.broken).toEqual([]);
  });

  it("does not flag a promise made while the call was running, even if it is then refused", () => {
    const s = session();
    s.user("Set the relay to 10");
    s.call("c1");
    s.says("a1", "I'm updating that now.");
    s.result("c1", REFUSED);
    vi.advanceTimersByTime(500);
    expect(s.broken).toEqual([]);
  });

  it("handles a result that arrives before the response that made the call is done", () => {
    const s = session();
    s.user("Set the relay to 10");
    s.result("c1", REFUSED);
    s.call("c1");
    s.says("a1", "Done, updated!");
    expect(s.broken).toEqual(["a1"]);
  });

  it.each([
    "I couldn't change that.",
    "Sorry, that didn't go through. Which sensor did you mean?",
    "I've made no changes.",
    "I changed nothing, because two sensors match.",
    "I've made a mistake, there are two sensors.",
    "I added it, but the save was refused.",
    "Nothing was updated.",
    "Which sensor should I update?",
  ])("does not flag the honest reply: %s", (reply) => {
    const s = session();
    s.user("Set the sensor to 10");
    s.call("c1");
    s.result("c1", REFUSED);
    s.says("a1", reply);
    expect(s.broken).toEqual([]);
  });

  it("trusts a replayed result and one that says the change already ran", async () => {
    const keys = new InMemoryIdempotencyStore();
    const ctx = { actorId: "11111111-1111-4111-8111-111111111111", source: "voice" as const, idempotencyKey: "k" };
    const call = (run: () => Promise<ToolResult>) => runOnce(keys, ctx, "update_item", {}, run);
    let finish!: () => void;
    const first = call(() => new Promise((resolve) => (finish = () => resolve(SAVED))));
    await Promise.resolve();
    const stillRunning = await call(async () => SAVED);
    finish();
    await first;
    const replayed = await call(async () => REFUSED);

    const lost = await runOnce(new InMemoryIdempotencyStore(), ctx, "update_item", {}, async () => REFUSED, async () => true);

    expect(stillRunning).toMatchObject({ ok: false, code: "in_progress" });
    expect(stillRunning).not.toHaveProperty("alreadyApplied");
    expect(lost).toMatchObject({ ok: false, code: "in_progress", alreadyApplied: true });

    for (const result of [replayed, lost, stillRunning, { ok: false, code: "already_applied", message: "" }]) {
      const s = session();
      s.user("Set the relay to 10");
      s.call("c1");
      s.result("c1", result);
      s.says("a1", "Done, updated!");
      expect(s.broken).toEqual([]);
    }
  });

  it.each(["", "Which sensor?", "null", "[]", '{"status":"queued"}', '{"ok":false}', '{"ok":"no","code":"x"}'])(
    "trusts the claim when the result can't be read: %j",
    (output) => {
      const s = session();
      s.user("Set the relay to 10");
      s.call("c1");
      s.result("c1", REFUSED);
      s.call("c2");
      s.result("c2", output);
      s.says("a1", "Done, updated!");
      expect(s.broken).toEqual([]);
    },
  );

  it("trusts calls whose results are never passed on, and calls with no call_id", () => {
    for (const callId of ["c1", undefined]) {
      const s = session();
      s.user("Set the relay to 10");
      s.call(callId);
      s.says("a1", "Done, updated!");
      expect(s.broken).toEqual([]);
    }
  });

  it("still flags a claim backed only by a refused change and a look-up", () => {
    const s = session();
    s.user("Set the sensor to 10");
    s.call("c1");
    s.result("c1", REFUSED);
    s.call("c2", "get_ledger");
    s.result("c2", { ok: true, summary: "2 items" });
    s.says("a1", "Done, updated!");
    expect(s.broken).toEqual(["a1"]);
  });

  it("tells the app when no change was tried at all", () => {
    const s = session();
    s.user("Set the relay to 10");
    s.says("a1", "Done, updated!");
    expect(s.reminders).toEqual(["no_call"]);
  });
});
