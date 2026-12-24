const CHANGE =
  "add|update|change|set|make|remove|delete|put|switch|adjust|increase|decrease|reduce|raise|lower|bump|drop|move|rename|fix|include|swap|replace|apply|duplicate|split|copy|clone|edit|amend|correct|convert|double|halve";
const CHANGING =
  "adding|updating|changing|setting|making|removing|deleting|putting|switching|adjusting|increasing|decreasing|reducing|raising|lowering|bumping|dropping|moving|renaming|fixing|including|swapping|replacing|applying|duplicating|splitting|copying|cloning|editing|amending|correcting|converting|doubling|halving";
const CHANGED =
  "added|updated|changed|set|made|removed|deleted|put|switched|adjusted|increased|decreased|reduced|raised|lowered|bumped|dropped|moved|renamed|fixed|included|swapped|replaced|applied|duplicated|split|copied|cloned|edited|amended|corrected|converted|doubled|halved";
const FILLER = "(?:(?:just|now|also|then|quickly|go ahead and)\\s+)*";
/** "I made no changes", "I changed nothing" and "I made a mistake" say nothing was changed. */
const NOT_A_CHANGE = "(?!\\s+(?:no|nothing|none|sure|an?\\s+(?:mistake|error))\\b)";
const OPENER = "^(?:(?:okay|ok|right|sure|so|great|alright)[,!]?\\s+)?";

const PROMISES_CHANGE = [
  new RegExp(`\\b(?:i'll|i will|i'm going to|i am going to|i'm gonna|let me)\\s+${FILLER}(?:${CHANGE})\\b`),
  new RegExp(`\\b(?:i'm|i am)\\s+${FILLER}(?:${CHANGING})\\b`),
];

const CLAIMS_CHANGE = [
  new RegExp(`\\b(?:i've|i have)\\s+${FILLER}(?:${CHANGED})\\b${NOT_A_CHANGE}`),
  new RegExp(`${OPENER}i\\s+${FILLER}(?:${CHANGED})\\b${NOT_A_CHANGE}`),
  new RegExp(`${OPENER}(?:all\\s+|that's\\s+|it's\\s+)?done\\b`),
  new RegExp(
    `${OPENER}(?:added|updated|changed|removed|deleted|switched|adjusted|increased|decreased|reduced|raised|lowered|moved|renamed|replaced|duplicated|copied)\\b`,
  ),
];

/** Sentences that only offer or wait on the user do not count as claiming a mutation occurred. */
const CONDITIONAL = /\b(?:if|once|when|after|as soon as|until|unless)\b/;

/** Sentences that admit a change did not go through do not claim it did. */
const ADMITS_FAILURE =
  /\b(?:couldn't|could not|can't|cannot|wasn't|was not|weren't|were not|didn't|did not|unable|refused|rejected|failed)\b/;

function someSentence(reply: string, matches: (sentence: string) => boolean): boolean {
  const text = reply.toLowerCase().replace(/[’‘]/g, "'");
  return text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .some(
      (sentence) =>
        sentence !== "" &&
        !sentence.endsWith("?") &&
        !CONDITIONAL.test(sentence) &&
        matches(sentence),
    );
}

const matchesAny = (patterns: readonly RegExp[], sentence: string) => patterns.some((pattern) => pattern.test(sentence));

/**
 * Returns true when a spoken assistant reply claims it will mutate, or has mutated,
 * state. Questions, conditional offers, and replies waiting on the user return false.
 */
export function saysMutationOccurred(reply: string): boolean {
  return someSentence(reply, (sentence) => matchesAny(PROMISES_CHANGE, sentence) || matchesAny(CLAIMS_CHANGE, sentence));
}

/** Like `saysMutationOccurred`, but only for a change said to be finished, not one still promised. */
function saysMutationFinished(reply: string): boolean {
  return someSentence(reply, (sentence) => matchesAny(CLAIMS_CHANGE, sentence) && !ADMITS_FAILURE.test(sentence));
}

export const REMINDER_DELAY_MS = 1_000;

/** The library's tools that only look things up, so calling one never backs up "Done, updated!". */
export const READ_ONLY_TOOLS: readonly string[] = ["get_ledger", "list_changes"];

export type RealtimeOutputItem = {
  id?: string;
  type?: string;
  role?: string;
  /** The tool's name on a `function_call` item. */
  name?: string;
  /** Links a `function_call` item to its `function_call_output`. */
  call_id?: string;
  /** What the app sent back on a `function_call_output` item. */
  output?: string;
  content?: Array<{ transcript?: string | null; text?: string }>;
};

export type RealtimeServerEvent = {
  type?: string;
  response?: { id?: string; status?: string; output?: RealtimeOutputItem[] };
  response_id?: string;
  item_id?: string;
  /** Present on `conversation.item.*` events. */
  item?: RealtimeOutputItem;
};

/** Why a reply was untrue: no change was tried, or every change tried was refused. */
export type BrokenReason = "no_call" | "refused";

export type RealtimeHistoryItem = {
  type: string;
  role?: string;
  itemId: string;
  content?: Array<{ type: string; text?: string; transcript?: string | null }>;
};

const replyText = (item: RealtimeOutputItem) =>
  (item.content ?? []).map((part) => part.transcript ?? part.text ?? "").join(" ").trim();

type Words = "said" | "pending" | "blank";

function wordsOf(item: RealtimeHistoryItem): Words {
  if (item.type !== "message") return "blank";
  const parts = item.content ?? [];
  if (parts.some((part) => (part.text ?? part.transcript ?? "").trim() !== "")) return "said";
  return parts.some((part) => part.type === "input_audio" && part.transcript == null) ? "pending" : "blank";
}

type Outcome = "saved" | "refused" | "unknown";

/** Reads a JSON `ToolResult`. Anything else is `unknown`, which is trusted like a saved change. */
function outcomeOf(output: string): Outcome {
  let result: { ok?: unknown; code?: unknown; alreadyApplied?: unknown } | null;
  try {
    result = JSON.parse(output);
  } catch {
    return "unknown";
  }
  if (result?.ok === true || result?.alreadyApplied === true || result?.code === "already_applied") return "saved";
  // A bare in_progress means an earlier call with the same key is still running, so it may yet save.
  return result?.ok === false && typeof result.code === "string" && result.code !== "in_progress" ? "refused" : "unknown";
}

/** A call to a tool that can change something. */
type ChangeCall = { at: number; callId?: string };

type Watched = {
  itemId: string;
  responseId?: string;
  at: number;
  finished: boolean;
  broken: BrokenReason | null;
  played: boolean;
  silenced: boolean;
};

/**
 * Watches a realtime voice session's server events for a "broken promise":
 * a completed assistant reply claiming state changed (or will change) when no
 * tool that can change it was called since the user last spoke. Calls to
 * `readOnlyTools` do not count. Any other call does, including one with no name,
 * so list your own look-up tools here if you add some.
 *
 * A call whose result says it was refused does not back up a claim that the change is
 * done. Results are read from the `function_call_output` items the Realtime server
 * echoes back, so pass every server event to `event()` and send each `ToolResult` as
 * JSON. A reply given before the result is known waits for it. A result that never
 * arrives or cannot be read is trusted.
 *
 * Marks the reply via `onBroken(itemId)` and schedules a single recovery
 * reminder (`remind()`) shortly after playback finishes (`output_audio_buffer.stopped`).
 * Suppresses reminders if the user speaks/interrupts, if a tool runs, or if the
 * reply is already answering a reminder (preventing reminder loops). `remind` is told
 * why: after `"no_call"` ask the model to call the tool, after `"refused"` ask it to
 * tell the user the change did not go through.
 */
export function createPromiseWatch({
  onBroken,
  remind,
  delayMs = REMINDER_DELAY_MS,
  readOnlyTools = READ_ONLY_TOOLS,
}: {
  onBroken: (itemId: string) => void;
  remind: (reason: BrokenReason) => void;
  delayMs?: number;
  readOnlyTools?: readonly string[];
}) {
  let clock = 0;
  const turns = new Map<string, { at: number; words: Words }>();
  const calls: ChangeCall[] = [];
  const results = new Map<string, { outcome: Outcome; at: number }>();
  let remindedAt = 0;
  let lastPlayed: string | undefined;
  let talkHeld = false;
  let reply: Watched | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const lastSaidBefore = (at: number) =>
    Math.max(0, ...[...turns.values()].filter((turn) => turn.words === "said" && turn.at < at).map((turn) => turn.at));
  const wordsPending = (from: number, to: number) =>
    [...turns.values()].some((turn) => turn.words === "pending" && turn.at > from && turn.at < to);

  const drop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    reply = null;
  };

  const silence = () => {
    if (reply?.broken) drop();
    else if (reply) reply.silenced = true;
  };

  const callsBetween = (from: number, to: number) => calls.filter((call) => call.at > from && call.at < to);
  const resultOf = (call: ChangeCall) => (call.callId === undefined ? undefined : results.get(call.callId));

  /** Why the reply is untrue, `backed` if it is not, or `waiting` if that is not known yet. */
  const judge = ({ at, finished }: Watched, said: number): BrokenReason | "backed" | "waiting" => {
    const tried = callsBetween(said, at);
    if (tried.length === 0) return "no_call";

    const outcome = (call: ChangeCall) => (call.callId === undefined ? "unknown" : resultOf(call)?.outcome);
    // Words still being transcribed may turn out to be a newer request than these calls.
    const settled = (since: number) => !wordsPending(since, at);
    const trusted = tried.filter((call) => outcome(call) === "saved" || outcome(call) === "unknown");
    if (trusted.length > 0) return settled(Math.max(...trusted.map((call) => call.at))) ? "backed" : "waiting";
    if (tried.some((call) => outcome(call) === undefined)) return "waiting";
    if (!settled(Math.min(...tried.map((call) => call.at)))) return "waiting";
    return finished ? "refused" : "backed";
  };

  const settle = () => {
    if (!reply) return;
    const said = lastSaidBefore(reply.at);
    if (!reply.broken) {
      const verdict = judge(reply, said);
      if (verdict === "waiting") return;
      if (verdict === "backed") {
        reply = null;
        return;
      }
      const { at } = reply;
      // The model said this before it knew of the refusal. It hears that next, so its next
      // reply is the one to remind about.
      if (verdict === "refused" && callsBetween(said, at).some((call) => (resultOf(call)?.at ?? 0) > at)) {
        reply.silenced = true;
      }
      reply.broken = verdict;
      onBroken(reply.itemId);
    }
    const reason = reply.broken;
    if (remindedAt > said) {
      if (wordsPending(remindedAt, reply.at)) return;
      reply.silenced = true;
    }
    if (reply.silenced) {
      drop();
      return;
    }
    if (!reply.played || timer) return;
    const watched = reply;
    timer = setTimeout(() => {
      timer = null;
      if (reply !== watched) return;
      reply = null;
      clock += 1;
      remindedAt = clock;
      remind(reason);
    }, delayMs);
  };

  const resultArrived = (callId: string, output: string) => {
    // The same result is echoed more than once, and only the first says when it was known.
    if (results.has(callId)) return;
    clock += 1;
    results.set(callId, { outcome: outcomeOf(output), at: clock });
    settle();
  };

  const replyDone = (response: NonNullable<RealtimeServerEvent["response"]>) => {
    clock += 1;
    const output = response.output ?? [];
    const called = output.filter((item) => item.type === "function_call");
    if (called.length > 0) {
      for (const { name, call_id: callId } of called) {
        if (!name || !readOnlyTools.includes(name)) calls.push({ at: clock, callId });
      }
      // Even a look-up means the turn is still going, so nothing said so far is judged yet.
      silence();
      return;
    }
    if (response.status !== "completed") return;
    const said = output.find(
      (item) => item.type === "message" && item.role === "assistant" && item.id && saysMutationOccurred(replyText(item)),
    );
    if (!said?.id) return;
    drop();
    reply = {
      itemId: said.id,
      responseId: response.id,
      at: clock,
      finished: saysMutationFinished(replyText(said)),
      broken: null,
      played: response.id !== undefined && response.id === lastPlayed,
      silenced: talkHeld,
    };
    settle();
  };

  return {
    event(event: RealtimeServerEvent) {
      switch (event.type) {
        case "input_audio_buffer.speech_started":
        case "input_audio_buffer.committed":
          silence();
          break;
        case "response.done":
          if (event.response) replyDone(event.response);
          break;
        // Current sessions send `added` and `done`. Older ones send `created`.
        case "conversation.item.added":
        case "conversation.item.done":
        case "conversation.item.created":
          if (event.item?.type === "function_call_output" && event.item.call_id && event.item.output !== undefined) {
            resultArrived(event.item.call_id, event.item.output);
          }
          break;
        case "output_audio_buffer.stopped":
          lastPlayed = event.response_id;
          if (reply && event.response_id !== undefined && event.response_id === reply.responseId) {
            reply.played = true;
            settle();
          }
          break;
        case "output_audio_buffer.cleared":
          if (reply && event.response_id !== undefined && event.response_id === reply.responseId) silence();
          break;
        case "conversation.item.truncated":
          if (reply && event.item_id === reply.itemId) silence();
          break;
      }
    },
    history(items: readonly RealtimeHistoryItem[]) {
      for (const item of items) {
        if (item.type !== "message" || item.role !== "user") continue;
        const words = wordsOf(item);
        const turn = turns.get(item.itemId);
        if (!turn) {
          clock += 1;
          turns.set(item.itemId, { at: clock, words });
          silence();
        } else if (turn.words === "pending") {
          turn.words = words;
        }
      }
      settle();
    },
    holdingTalk(held: boolean) {
      talkHeld = held;
      if (held) silence();
    },
    dispose: drop,
  };
}
