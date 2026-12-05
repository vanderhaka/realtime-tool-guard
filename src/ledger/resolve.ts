import type { LedgerData, LedgerItem } from "./types.js";

export type Resolution<T> =
  | { kind: "match"; match: T }
  | { kind: "ambiguous"; candidates: T[] }
  | { kind: "none" };

export type GroupCandidate = {
  group: string;
  score: number;
};

export type ItemCandidate = {
  itemId: string;
  group: string;
  name: string;
  category: string;
  label?: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  /** 1-based position among items sharing the same name in the same group ("the second sensor"). */
  order: number;
  score: number;
};

const MIN_SCORE = 0.5;
/** Two candidates closer than this are both plausible, so resolution fails closed and asks the user. */
const CLEAR_LEAD = 0.15;

const STOP_WORDS = new Set(["the", "a", "an", "and", "of", "in", "on", "to", "for", "group", "section", "please"]);
const NUMBER_WORDS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
};

const ORDINALS: Record<string, number> = {
  first: 1,
  "1st": 1,
  second: 2,
  "2nd": 2,
  third: 3,
  "3rd": 3,
  fourth: 4,
  "4th": 4,
  fifth: 5,
  "5th": 5,
  sixth: 6,
  "6th": 6,
  seventh: 7,
  "7th": 7,
  eighth: 8,
  "8th": 8,
  ninth: 9,
  "9th": 9,
  tenth: 10,
  "10th": 10,
};

const ORDINAL_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/&/g, " and ")
    .split(/[^a-z0-9.]+/)
    .map((token) => token.replace(/^\.+|\.+$/g, ""))
    .filter((token) => token && !STOP_WORDS.has(token))
    .map((token) => NUMBER_WORDS[token] ?? token)
    .map((token) => (token.length > 3 && token.endsWith("s") && !token.endsWith("ss") ? token.slice(0, -1) : token));
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

function tokenSimilarity(spoken: string, candidate: string): number {
  if (spoken === candidate) return 1;
  // Digits distinguish identifiers ("Zone 2" vs "Zone 3"), so they must match exactly.
  if (/\d/.test(spoken) || /\d/.test(candidate)) return 0;
  const shorter = Math.min(spoken.length, candidate.length);
  if (shorter >= 3 && (candidate.startsWith(spoken) || spoken.startsWith(candidate))) return 0.8;
  const distance = editDistance(spoken, candidate);
  if (shorter >= 4 && distance === 1) return 0.8;
  if (shorter >= 7 && distance === 2) return 0.6;
  return 0;
}

function overlap(spoken: string[], candidate: string[]): number {
  const unused = [...candidate];
  let total = 0;
  for (const word of spoken) {
    let best = 0;
    let bestIndex = -1;
    unused.forEach((token, index) => {
      const similarity = tokenSimilarity(word, token);
      if (similarity > best) {
        best = similarity;
        bestIndex = index;
      }
    });
    if (bestIndex !== -1) unused.splice(bestIndex, 1);
    total += best;
  }
  return total;
}

function joinCompounds(words: string[], other: string[]): string[] {
  const targets = new Set(other);
  const joined: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const pair = words[index] + (words[index + 1] ?? "");
    if (index + 1 < words.length && targets.has(pair)) {
      joined.push(pair);
      index += 1;
    } else {
      joined.push(words[index]);
    }
  }
  return joined;
}

const numbers = (words: string[]) => words.filter((word) => /\d/.test(word)).sort().join(" ");

function nameScore(spokenWords: string[], candidateWords: string[]): number {
  const spoken = joinCompounds(spokenWords, candidateWords);
  const candidate = joinCompounds(candidateWords, spoken);
  if (spoken.length === 0 || candidate.length === 0) return 0;
  const spokenNumbers = numbers(spoken);
  if (spokenNumbers && spokenNumbers !== numbers(candidate)) return 0;
  return (2 * overlap(spoken, candidate)) / (spoken.length + candidate.length);
}

function decide<T extends { score: number }>(candidates: T[]): Resolution<T> {
  const exact = candidates.filter((candidate) => candidate.score === 1);
  if (exact.length === 1) return { kind: "match", match: exact[0] };
  if (exact.length > 1) return { kind: "ambiguous", candidates: exact };
  const plausible = candidates.filter((candidate) => candidate.score >= MIN_SCORE).sort((a, b) => b.score - a.score);
  if (plausible.length === 0) return { kind: "none" };
  const close = plausible.filter((candidate) => plausible[0].score - candidate.score < CLEAR_LEAD);
  return close.length === 1 ? { kind: "match", match: close[0] } : { kind: "ambiguous", candidates: close };
}

/** Matches a spoken group name. Fails closed when multiple groups are plausibly close. */
export function resolveGroup(data: LedgerData, spoken: string): Resolution<GroupCandidate> {
  const words = tokens(spoken);
  return decide(
    data.groups.map((group) => ({
      group: group.name,
      score: nameScore(words, tokens(group.name)),
    })),
  );
}

type ItemPick = { ordinal?: number; unitPrice?: number; quantity?: number };

function splitPick(spoken: string): { name: string; pick: ItemPick } {
  const pick: ItemPick = {};
  const name = spoken
    .toLowerCase()
    .replace(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|1st|2nd|3rd|[4-9]th|10th)\b/, (word) => {
      pick.ordinal = ORDINALS[word];
      return " ";
    })
    .replace(/\$\s*(\d+(?:\.\d+)?)|\b(\d+(?:\.\d+)?)\s*dollars?\b/, (_match, dollars?: string, words?: string) => {
      pick.unitPrice = Number(dollars ?? words);
      return " ";
    })
    .replace(/\bones?\b/g, " ");
  return { name, pick };
}

const sameName = (name: string) => name.trim().toLowerCase();

export function sameNameGroup(candidate: Pick<ItemCandidate, "group" | "name">): string {
  return `${candidate.group}\u0000${sameName(candidate.name)}`;
}

function narrow(candidates: ItemCandidate[], pick: ItemPick): Resolution<ItemCandidate> {
  const left = candidates.filter(
    (candidate) =>
      (pick.unitPrice === undefined || Math.abs(candidate.unitPrice - pick.unitPrice) < 0.005) &&
      (pick.quantity === undefined || Math.abs(candidate.quantity - pick.quantity) < 0.05),
  );
  if (pick.ordinal !== undefined && left.length > 1) {
    const groups = new Set(left.map(sameNameGroup));
    if (groups.size > 1) return { kind: "ambiguous", candidates: left };
    const nth = left.find((candidate) => candidate.order === pick.ordinal);
    return nth ? { kind: "match", match: nth } : { kind: "none" };
  }
  if (left.length === 1) return { kind: "match", match: left[0] };
  return left.length === 0 ? { kind: "none" } : { kind: "ambiguous", candidates: left };
}

function scoreItem(words: string[], item: LedgerItem): number {
  return Math.max(
    nameScore(words, tokens(item.name)),
    nameScore(words, tokens(`${item.name} ${item.category}`)),
    ...(item.label
      ? [
          nameScore(words, tokens(`${item.name} ${item.label}`)),
          nameScore(words, tokens(`${item.name} ${item.category} ${item.label}`)),
          nameScore(words, tokens(item.label)),
        ]
      : []),
  );
}

function matchItems(data: LedgerData, groupName: string | undefined, spoken: string): Resolution<ItemCandidate> {
  const words = tokens(spoken);
  const normalizedGroup = groupName?.trim().toLowerCase();
  return decide(
    data.groups
      .filter((group) => !normalizedGroup || group.name.trim().toLowerCase() === normalizedGroup)
      .flatMap((group) =>
        group.items.map((item, index) => ({
          itemId: item.id,
          group: group.name,
          name: item.name,
          category: item.category,
          ...(item.label ? { label: item.label } : {}),
          quantity: item.quantity,
          unit: item.unit,
          unitPrice: item.unitPrice,
          order: 1 + group.items.slice(0, index).filter((other) => sameName(other.name) === sameName(item.name)).length,
          score: scoreItem(words, item),
        })),
      ),
  );
}

/**
 * Resolves a spoken item reference within an optional group.
 * Supports ordinal ("second sensor") and price ("$45 sensor") disambiguation.
 * Always fails closed (`kind: "ambiguous"`) when multiple items remain plausible.
 */
export function resolveItem(
  data: LedgerData,
  { group, spoken }: { group?: string; spoken: string },
): Resolution<ItemCandidate> {
  const byName = matchItems(data, group, spoken);
  if (byName.kind === "match") return byName;
  const { name, pick } = splitPick(spoken);
  if (Object.keys(pick).length === 0) return byName;
  const named = matchItems(data, group, name);
  return named.kind === "ambiguous" ? narrow(named.candidates, pick) : named;
}

export function describeItemCandidates(candidates: Omit<ItemCandidate, "score">[]): string[] {
  return candidates.map((candidate) => {
    const peers = candidates.filter((other) => sameNameGroup(other) === sameNameGroup(candidate));
    const order = peers.length > 1 ? `the ${ORDINAL_WORDS[candidate.order - 1] ?? `number ${candidate.order}`} ` : "";
    const price = new Set(peers.map((peer) => peer.unitPrice)).size > 1 ? `, $${candidate.unitPrice.toFixed(2)}/${candidate.unit}` : "";
    const label = candidate.label ? ` (${candidate.label})` : "";
    return `${order}${candidate.name}${label}, ${candidate.quantity} ${candidate.unit}${price}, in ${candidate.group} [${candidate.itemId}]`;
  });
}
