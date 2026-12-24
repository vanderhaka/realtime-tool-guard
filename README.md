# realtime-tool-guard

**Production guardrails for realtime voice and MCP tool-calling agents** — extracted as a clean, domain-neutral reference implementation in TypeScript, PostgreSQL, and TLA+.

Voice and realtime tool-calling agents fail in subtle ways that unit tests alone rarely catch: concurrent session rollovers bypassing minute caps, network retries double-applying mutations, models hallucinating *"Done, updated!"* without calling a tool, or ambiguous spoken references mutating the wrong record. `realtime-tool-guard` packages the formal model, database RPCs, server-side tool execution guards, MCP exposure, and an offline deterministic eval harness into one self-contained repo.

## Architecture

```mermaid
flowchart LR
  Client["Realtime Voice Client / MCP Client"]
  PW["PromiseWatch (Skipped Tool Detector)"]
  AG["ApprovalGate (Preview + Revision Binding)"]
  EX["Tool Executor + Fail-Closed Resolver"]
  IDEM["Idempotency Guard (SHA-256 Request Hash)"]
  UNDO["Stale-Checked LIFO Undo"]
  PG["PostgreSQL RPCs (Advisory Locks, Deferred Refunds, Idempotency Keys)"]
  TLA["TLA+ / TLC Model (VoiceBudget.tla)"]

  Client --> PW
  Client --> AG
  AG --> EX
  EX --> IDEM
  EX --> UNDO
  IDEM --> PG
  UNDO --> PG
  TLA -. "Formally verifies" .-> PG
```

### Core Components

| Layer | Files | What it enforces |
| --- | --- | --- |
| **TLA+ Formal Model** | [`formal/voice-budget/VoiceBudget.tla`](formal/voice-budget/VoiceBudget.tla), [`scripts/verify-voice-budget.sh`](scripts/verify-voice-budget.sh) | Exhaustively checks 10 safety invariants across browser events, route handlers, upstream Realtime hang-ups, and network faults (~4.3M distinct states) plus 11 historical bug replays & mutation checks. |
| **PostgreSQL Budget & Idempotency RPCs** | [`sql/001_ledger.sql`](sql/001_ledger.sql), [`sql/002_voice_budget.sql`](sql/002_voice_budget.sql), [`sql/003_idempotency.sql`](sql/003_idempotency.sql) | Per-user advisory-lock daily & monthly minute caps, deferred refunds until upstream hang-up confirmation, atomic `Idempotency-Key` + SHA-256 request-hash state machine (`reserved`, `in_progress`, `replay`, `mutated`, `conflict`), and `commit_ledger_change`, which saves a change and its history entry in one transaction and refuses an `Idempotency-Key` that already changed the ledger. |
| **Server-Side Tool Guard & Undo** | [`src/guard/`](src/guard/), [`src/ledger/`](src/ledger/) | Fail-closed fuzzy/ordinal/price spoken-name resolution, preview-bound approval gate (`expected_revision` -> `stale_preview`), all-or-nothing stale-checked undo, and MCP scope isolation (`read` vs `write`; `confirm` tools excluded from MCP). |
| **Voice Session & Promise Watch** | [`src/voice/`](src/voice/) | Server-confirmed `hangUpAndSettle`, rollover clock & reconnect budget, and `createPromiseWatch` (detects assistant replies claiming state changed when no tool that can change it was called or every change was refused, and schedules a single delayed recovery reminder). |
| **Offline Fake-Realtime Eval Harness** | [`src/eval/`](src/eval/) | Zero-network deterministic scripted transcripts testing skipped tool-call recovery, ambiguous fail-closed handling, retry idempotency/conflicts, approval-bound stale previews, stale undo refusal, and per-session token/tool telemetry. |

---

## The 3 Concurrency Bugs TLC Caught

Before shipping the realtime voice budget lifecycle, [`VoiceBudget.tla`](formal/voice-budget/VoiceBudget.tla) explored every interleaving of browser clicks, rollover timers, WebRTC connects, server routes, upstream hang-ups, and dropped packets. None of these three bugs broke the daily cap (`CapHolds`), but each silently burned up to a full 30-minute grant of a user's budget:

1. **Finding A — Early stop during connect/startup (`EveryEndFreesUnusedMinutes`)**
   - **Trace:** User clicks Start -> server reserves a grant -> user clicks Stop while `POST /session` or WebRTC connect is still in flight -> client immediately reports session end before `/call` registers `call_id` -> `claim_voice_hangup` finds no `call_id` -> deferred refund keeps the full grant counted until the window expires.
   - **Fix:** Stale grants arriving after a stop connect silently on a muted track, register their `call_id`, and only then report end so the server can confirm hang-up and settle (`DrainConnects` -> `DrainEnds`). Replayed by `replay-finding-a`.

2. **Finding B — Refused rollover/reconnect closing the old call first (`TurnedAwayHandOffStillSettles`)**
   - **Trace:** Live session rolls over -> server turns away the session POST unread (401/429/503) -> client closed the old WebRTC call *before* reporting its end -> upstream refused the hang-up because the call was already closed -> old session kept its full grant.
   - **Fix:** Client only takes ownership of a handed-off session on a granted response; on refusal, teardown reports end *first* and delays `close()` by `END_CLOSE_DELAY_MS` (4s > `HANG_UP_TIMEOUT_MS` 3s). Replayed by `replay-finding-b`.

3. **Finding C — Turned-away end report never retried (`TurnedAwayEndStillEnds`)**
   - **Trace:** Client reports session end -> `/end` returns 401/429 -> fire-and-forget beacon never retries -> session stays open and counts its full grant for the rest of the day.
   - **Fix:** `reportEnd()` retries up to 3 times with backoff while keeping the silenced call open until the report lands so server hang-up can still settle it. Replayed by `replay-finding-c`.

In addition, `scripts/verify-voice-budget.sh` replays 5 earlier production race bugs (including `refund_at_once` bypassing `CapHolds` via `start -> end -> start`), a mutation check (`mutation-no-rereport`), and the timing assumption (`assumption-close-delay`: `END_CLOSE_DELAY_MS > HANG_UP_TIMEOUT_MS`).

---

## What a Retry Can and Can't Do

Every add, update, remove, undo and publish saves the ledger and its history entry together. If either fails, neither happens and the same `Idempotency-Key` can be used again.

Once a change is saved, its key is recorded on the history entry and can never apply another change for that actor. That holds if the reply was lost, if the worker crashed before settling the key, or if the key's reservation has expired. The retry gets the original result when it was stored, and otherwise gets `in_progress` with "This change already ran; check list_changes before retrying." Use a new key for each new change.

`createPromiseWatch` ignores calls to look-up tools when deciding whether a claim is backed up. It knows `get_ledger` and `list_changes`. If you add your own look-up tools, pass the full list as `readOnlyTools: [...READ_ONLY_TOOLS, "find_client"]`. Any tool not on the list counts as one that can change something.

A change that was refused doesn't back up a claim either. If every change tried since the user last spoke was refused and the assistant says it's done, the reply is flagged. To get this:

1. Pass every Realtime server event to `watch.event()`. The server echoes each tool result back as a `conversation.item.*` event, and the watch reads it from there.
2. Send each tool's `ToolResult` back as JSON, such as `output: JSON.stringify(result)`. The OpenAI Agents SDK does this when your tool returns the result object.
3. Use the reason given to `remind`. For `"no_call"`, ask the model to call the tool. For `"refused"`, ask it to tell the user the change didn't go through.

```ts
const watch = createPromiseWatch({
  onBroken: (itemId) => markUntrue(itemId),
  remind: (reason) => sendSystemMessage(reason === "refused" ? TELL_USER_IT_FAILED : CALL_THE_TOOL),
});
```

If a result never arrives or isn't a JSON `ToolResult`, the call counts as a change, as it did before. If the assistant says "done" before the result is back, the reply is judged once the result arrives. It is then flagged without a reminder, because the model is about to hear the refusal itself. If it repeats the claim, it gets the reminder.

A retry of a change that was already saved returns `alreadyApplied: true` along with `in_progress`, so you can tell it from a call that is still running.

### Upgrading an Existing Database

1. Run `sql/001_ledger.sql` again. It adds an `idempotency_key` column, a unique index and `commit_ledger_change`, keeps your data, and still works with the old code.
2. Then deploy the new code. It needs `commit_ledger_change`, so don't deploy it first.

If you wrote your own `LedgerStore`, replace `saveVersion`, `publishVersion`, `insertChange`, `claimUndo`, `releaseUndo` and `linkUndo` with `commitChange` and `hasAppliedKey`. If you call `runOnce` yourself, pass `hasApplied` as its last argument to get the same protection.

---

## Quickstart

```bash
# Install dependencies
npm ci

# Typecheck, build, and run unit tests
npm run typecheck
npm run build
npm test

# Run the deterministic offline fake-Realtime eval harness (prints Markdown scorecard)
npm run eval
```

### Run PostgreSQL RPC Contract Tests

Requires any PostgreSQL 15+ instance (or Docker):

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/001_ledger.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/002_voice_budget.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/003_idempotency.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f sql/tests/contract.sql

# Run the TypeScript stores against the same throwaway database
GUARD_TEST_DATABASE_URL="$DATABASE_URL" npx vitest run tests/postgres.test.ts
```

Use a throwaway database. Both sets of tests leave rows behind.

### Run TLA+ / TLC Formal Verification

Requires Java 11+ (`tla2tools.jar` v1.7.4 is downloaded once and SHA-256 verified):

```bash
# List all 12 checks
bash scripts/verify-voice-budget.sh --list

# Run the full verification suite (current + 11 bug/mutation/assumption checks)
npm run verify:tla
```

---

## Offline Eval Scorecard

`npm run eval` executes 7 scripted scenarios offline with zero network calls and writes a Markdown scorecard (also appended to `$GITHUB_STEP_SUMMARY` in CI):

| Scenario | Category | What it verifies |
| --- | --- | --- |
| `skipped-tool-recovery` | Broken-Promise Recovery | Detects assistant claiming mutation without a tool call or after only a look-up, ignores conditional questions, fires 1 recovery reminder after audio stops, and verifies ledger state updates. |
| `refused-change-claim` | Broken-Promise Recovery | Detects assistant claiming a change that was refused, reminds once with the reason, and leaves honest replies and a later saved change alone. |
| `ambiguous-input-fail-closed` | Ambiguous Fail-Closed | Refuses ambiguous spoken item (`code: "ambiguous"` + structured candidates, rev unchanged), then resolves ordinal clarification (`"second sensor"`). |
| `retry-idempotency-and-conflict` | Idempotency & Conflict | Replays cached `ok: true` result on retried `remove_item` even after item is deleted; blocks key reuse with different payload (`idempotency_conflict`). |
| `approval-gate-stale-preview` | Approval-Bound Preview | Binds `expected_revision` into approval card; fails closed with `stale_preview` after concurrent edit; succeeds on fresh preview. |
| `undo-stale-and-lifo` | Stale-Checked Undo | Refuses out-of-order undo (`code: "stale"` listing later changes); LIFO undo restores exact prior state. |
| `mcp-scope-isolation` | MCP Scope & Confirm Gate | Verifies `read` scope excludes writes, `write` scope includes edits, and `confirm: true` (`publish_ledger`) is excluded from MCP. |

## License

MIT
