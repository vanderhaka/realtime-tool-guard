const CHANGE =
  "add|update|change|set|make|remove|delete|put|switch|adjust|increase|decrease|reduce|raise|lower|bump|drop|move|rename|fix|include|swap|replace|apply|duplicate|split|copy|clone|edit|amend|correct|convert|double|halve";
const CHANGING =
  "adding|updating|changing|setting|making|removing|deleting|putting|switching|adjusting|increasing|decreasing|reducing|raising|lowering|bumping|dropping|moving|renaming|fixing|including|swapping|replacing|applying|duplicating|splitting|copying|cloning|editing|amending|correcting|converting|doubling|halving";
const CHANGED =
  "added|updated|changed|set|made|removed|deleted|put|switched|adjusted|increased|decreased|reduced|raised|lowered|bumped|dropped|moved|renamed|fixed|included|swapped|replaced|applied|duplicated|split|copied|cloned|edited|amended|corrected|converted|doubled|halved";
const FILLER = "(?:(?:just|now|also|then|quickly|go ahead and)\\s+)*";
const OPENER = "^(?:(?:okay|ok|right|sure|so|great|alright)[,!]?\\s+)?";

const SAYS_CHANGE = [
  new RegExp(`\\b(?:i'll|i will|i'm going to|i am going to|i'm gonna|let me)\\s+${FILLER}(?:${CHANGE})\\b`),
  new RegExp(`\\b(?:i'm|i am)\\s+${FILLER}(?:${CHANGING})\\b`),
  new RegExp(`\\b(?:i've|i have)\\s+${FILLER}(?:${CHANGED})\\b`),
  new RegExp(`${OPENER}i\\s+${FILLER}(?:${CHANGED})\\b`),
  new RegExp(`${OPENER}(?:all\\s+|that's\\s+|it's\\s+)?done\\b`),
  new RegExp(
    `${OPENER}(?:added|updated|changed|removed|deleted|switched|adjusted|increased|decreased|reduced|raised|lowered|moved|renamed|replaced|duplicated|copied)\\b`,
  ),
];

/** Sentences that only offer or wait on the user do not count as claiming a mutation occurred. */
const CONDITIONAL = /\b(?:if|once|when|after|as soon as|until|unless)\b/;

/**
 * Returns true when a spoken assistant reply claims it will mutate, or has mutated,
 * state. Questions, conditional offers, and replies waiting on the user return false.
 */
export function saysMutationOccurred(reply: string): boolean {
  const text = reply.toLowerCase().replace(/[’‘]/g, "'");
  return text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .some(
      (sentence) =>
        sentence !== "" &&
        !sentence.endsWith("?") &&
        !CONDITIONAL.test(sentence) &&
        SAYS_CHANGE.some((pattern) => pattern.test(sentence)),
    );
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
  content?: Array<{ transcript?: string | null; text?: string }>;
};

export type RealtimeServerEvent = {
  type?: string;
  response?: { id?: string; status?: string; output?: RealtimeOutputItem[] };
  response_id?: string;
  item_id?: string;
};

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

type Watched = {
  itemId: string;
  responseId?: string;
  at: number;
  toolAt: number;
  broken: boolean;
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
 * Marks the reply via `onBroken(itemId)` and schedules a single recovery
 * reminder (`remind()`) shortly after playback finishes (`output_audio_buffer.stopped`).
 * Suppresses reminders if the user speaks/interrupts, if a tool runs, or if the
 * reply is already answering a reminder (preventing reminder loops).
 */
export function createPromiseWatch({
  onBroken,
  remind,
  delayMs = REMINDER_DELAY_MS,
  readOnlyTools = READ_ONLY_TOOLS,
}: {
  onBroken: (itemId: string) => void;
  remind: () => void;
  delayMs?: number;
  readOnlyTools?: readonly string[];
}) {
  let clock = 0;
  const turns = new Map<string, { at: number; words: Words }>();
  let toolAt = 0;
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

  const settle = () => {
    if (!reply) return;
    const said = lastSaidBefore(reply.at);
    if (!reply.broken) {
      if (reply.toolAt > said) {
        if (!wordsPending(reply.toolAt, reply.at)) reply = null;
        return;
      }
      reply.broken = true;
      onBroken(reply.itemId);
    }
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
      remind();
    }, delayMs);
  };

  const replyDone = (response: NonNullable<RealtimeServerEvent["response"]>) => {
    clock += 1;
    const output = response.output ?? [];
    const calls = output.filter((item) => item.type === "function_call");
    if (calls.length > 0) {
      if (calls.some((call) => !call.name || !readOnlyTools.includes(call.name))) toolAt = clock;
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
      toolAt,
      broken: false,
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
