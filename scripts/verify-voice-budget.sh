#!/usr/bin/env bash
# Model-checks formal/voice-budget/VoiceBudget.tla with TLC.
# The current design must pass all invariants. Each historical bug replay,
# TLC finding replay, mutation check, and timing assumption check must fail on
# the exact invariant named for it.
#
#   scripts/verify-voice-budget.sh [--list] [check ...]
#
# VOICE_BUDGET_OUT keeps configs and TLC output in a folder of your choice.
# VOICE_BUDGET_WORKERS=1 gives the shortest trace when a check fails.
set -euo pipefail

TLA_VERSION=1.7.4
TLA_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
TLA_URL="https://github.com/tlaplus/tlaplus/releases/download/v${TLA_VERSION}/tla2tools.jar"

root="$(cd "$(dirname "$0")/.." && pwd)"
spec="$root/formal/voice-budget/VoiceBudget.tla"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/realtime-tool-guard"
jar="$cache/tla2tools-${TLA_VERSION}.jar"

BOUNDS='Cap = 3
  MaxGrant = 2
  DayEnd = 3
  MaxSessions = 3
  MaxAttempts = 3
  MaxRetries = 1
  MaxFaults = 2'

CURRENT="TypeOK CapHolds CountsWhatCouldStillRun RefundOnlyAfterHangUp EndRecordedOnceHeard NoSessionForgotten HangUpSettles TurnedAwayHandOffStillSettles TurnedAwayEndStillEnds EveryEndFreesUnusedMinutes"

# name | Bug | CloseWaitsForHangUp | properties | expected
CHECKS=(
  "current|none|TRUE|$CURRENT|pass"
  "replay-refund-at-once-cap|refund_at_once|TRUE|CapHolds|fail"
  "replay-refund-at-once-count|refund_at_once|TRUE|CountsWhatCouldStillRun|fail"
  "replay-rollover-closes-first|rollover_closes_first|TRUE|HangUpSettles|fail"
  "replay-settle-on-browser-word|settle_on_browser_word|TRUE|RefundOnlyAfterHangUp|fail"
  "replay-stop-closes-first|stop_closes_first|TRUE|HangUpSettles|fail"
  "replay-unconfirmed-handoff|unconfirmed_handoff_not_ended|TRUE|EndRecordedOnceHeard|fail"
  "replay-finding-a|early_stop_ends_at_once|TRUE|EveryEndFreesUnusedMinutes|fail"
  "replay-finding-b|refusal_closes_first|TRUE|TurnedAwayHandOffStillSettles|fail"
  "replay-finding-c|end_not_resent|TRUE|TurnedAwayEndStillEnds|fail"
  "mutation-no-rereport|no_rereport_on_refusal|TRUE|NoSessionForgotten|fail"
  "assumption-close-delay|none|FALSE|HangUpSettles|fail"
)

if [[ "${1:-}" == "--list" ]]; then
  for check in "${CHECKS[@]}"; do
    IFS='|' read -r name bug waits props expect <<<"$check"
    printf '%-30s %-4s Bug=%s CloseWaitsForHangUp=%s: %s\n' "$name" "$expect" "$bug" "$waits" "$props"
  done
  exit 0
fi

command -v java >/dev/null || { echo "java not found: TLC needs Java 11 or later" >&2; exit 2; }

if [[ ! -f "$jar" ]]; then
  mkdir -p "$cache"
  echo "downloading TLA+ tools v${TLA_VERSION}"
  curl -fsSL -o "$jar.part" "$TLA_URL"
  mv "$jar.part" "$jar"
fi

if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$jar" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$jar" | cut -d' ' -f1)"
fi
if [[ "$actual" != "$TLA_SHA256" ]]; then
  echo "checksum mismatch for $jar: got $actual, want $TLA_SHA256" >&2
  rm -f "$jar"
  exit 2
fi

out="${VOICE_BUDGET_OUT:-$(mktemp -d "${TMPDIR:-/tmp}/voice-budget.XXXXXX")}"
mkdir -p "$out"
cp "$spec" "$out/VoiceBudget.tla"
echo "configs, TLC output and traces: $out"

selected=("$@")
wanted() {
  [[ ${#selected[@]} -eq 0 ]] && return 0
  local s
  for s in "${selected[@]}"; do [[ "$s" == "$1" ]] && return 0; done
  return 1
}

failures=0
ran=0
for check in "${CHECKS[@]}"; do
  IFS='|' read -r name bug waits props expect <<<"$check"
  wanted "$name" || continue
  ran=$((ran + 1))
  cfg="$out/$name.cfg"
  {
    echo "SPECIFICATION Spec"
    echo "CONSTANTS"
    echo "  $BOUNDS"
    echo "  CloseWaitsForHangUp = $waits"
    echo "  Bug = \"$bug\""
    echo "INVARIANTS"
    for p in $props; do echo "  $p"; done
  } >"$cfg"

  workers=1
  [[ "$expect" == "pass" ]] && workers=auto
  workers="${VOICE_BUDGET_WORKERS:-$workers}"
  log="$out/$name.out"
  start=$SECONDS
  set +e
  (cd "$out" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers "$workers" -difftrace -metadir "$out/meta-$name" \
    -config "$cfg" VoiceBudget.tla) 2>&1 | grep -v '^Picked up' >"$log"
  set -e
  took=$((SECONDS - start))

  violated="$(sed -n 's/^Error: Invariant \([A-Za-z]*\) is violated\.$/\1/p' "$log" | head -1)"
  states="$(grep -E 'distinct states found' "$log" | tail -1 | sed 's/^\([0-9,]*\) states generated, \([0-9,]*\) distinct.*/\2 distinct states/')"
  trace="$(sed -n 's/^State [0-9]*: <\([A-Za-z]*\).*/\1/p' "$log" | paste -sd' ' | sed 's/ / > /g')"

  if [[ "$expect" == "pass" ]]; then
    if grep -q '^Model checking completed. No error has been found.' "$log"; then
      echo "ok    $name: no error, $states, ${took}s"
    else
      echo "FAIL  $name: expected no error (${took}s). See $log"
      [[ -n "$violated" ]] && echo "      $violated violated: $trace"
      failures=$((failures + 1))
    fi
  else
    if [[ "$violated" == "$props" ]]; then
      echo "ok    $name: $violated violated as expected, ${took}s"
      echo "      $trace"
    elif grep -q '^Model checking completed. No error has been found.' "$log"; then
      echo "FAIL  $name: expected $props to be violated, but TLC found no error ($states, ${took}s)."
      failures=$((failures + 1))
    else
      echo "FAIL  $name: expected $props to be violated, got: ${violated:-another error}. See $log"
      failures=$((failures + 1))
    fi
  fi
done

if [[ $ran -eq 0 ]]; then
  echo "no check matches: ${selected[*]}. Run with --list." >&2
  exit 2
fi
if [[ $failures -gt 0 ]]; then
  echo "$failures of $ran checks gave an unexpected result"
  exit 1
fi
echo "all $ran checks gave the expected result"
