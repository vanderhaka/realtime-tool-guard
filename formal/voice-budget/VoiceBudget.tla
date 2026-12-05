------------------------------ MODULE VoiceBudget ------------------------------
(***************************************************************************)
(* Formal model of the per-user daily realtime voice minute budget.        *)
(* Models one user, one client tab running the voice session lifecycle,    *)
(* the server routes (session, call, end), the Postgres RPCs               *)
(* (sql/002_voice_budget.sql), and the upstream Realtime API.              *)
(*                                                                         *)
(* Each server step is one database statement/RPC or one upstream API      *)
(* call. Each client step is one synchronous turn between awaits.          *)
(* The minute clock only advances when no request, response, WebRTC        *)
(* connect, or 4 s close timer is pending, since those finish in seconds.  *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Cap,                 \* Per-user daily minute cap (start_voice_session p_daily_cap)
  MaxGrant,            \* Max single-session grant (MAX_SESSION_MINUTES)
  DayEnd,              \* Last minute of the modelled day
  MaxSessions,         \* voice_sessions rows start_voice_session may insert
  MaxAttempts,         \* connect() calls in one behaviour
  MaxRetries,          \* Reconnects allowed by createReconnectBudget (src/voice/budget.ts)
  MaxFaults,           \* Lost requests/replies, upstream/WebRTC failures, drops, turn-aways
  CloseWaitsForHangUp, \* END_CLOSE_DELAY_MS (4 s) outlasts server HANG_UP_TIMEOUT_MS (3 s)
  Bug                  \* "none", or a historical pre-fix behaviour replayed by verify-voice-budget.sh

Bugs == {
  "none",
  "refund_at_once",                \* Historical bug: start_voice_session summed `minutes` instead of deferred `granted_minutes`
  "rollover_closes_first",         \* Historical bug: rollover/reconnect closed the call before reporting its end
  "settle_on_browser_word",        \* Historical bug: replaced session settled regardless of upstream hang-up confirmation
  "stop_closes_first",             \* Historical bug: releaseHandoff closed the call before reporting the end
  "unconfirmed_handoff_not_ended", \* Historical bug: unconfirmed hang-up left the replaced session's row open
  "refusal_closes_first",          \* TLC Finding B (fixed): a refused connect() closed the old call, then reported its end
  "end_not_resent",                \* TLC Finding C (fixed): reportEnd() never resent a turned-away end report
  "early_stop_ends_at_once",       \* TLC Finding A (fixed): a stop during startup ended the session before its call registered
  "no_rereport_on_refusal"         \* Mutation check: a refused connect() takes the handoff and never reports its end
}
ASSUME Bug \in Bugs
ASSUME CloseWaitsForHangUp \in BOOLEAN

Sessions == 1..MaxSessions
Attempts == 1..MaxAttempts
None == 0
Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b

VARIABLES
  now,
  row, nextS, grant0,
  call, closedAt, draining,
  inflight,
  phase, cur, natt, att, grantS, handoff, closing, backoff, retries,
  faults, excused, turnedAway, endRefused, reportLost, hungUp, refunds, badRefund, heard, known

dbVars == <<row, nextS, grant0>>
callVars == <<call, closedAt, draining>>
browserVars == <<phase, cur, natt, att, grantS, handoff, closing, backoff, retries>>
ghostVars == <<excused, turnedAway, endRefused, reportLost, hungUp, refunds, badRefund, heard, known>>
vars == <<now, dbVars, callVars, inflight, browserVars, faults, ghostVars>>

(***************************************************************************)
(* voice_sessions table and RPCs (sql/002_voice_budget.sql)                *)
(***************************************************************************)
NoRow == [started |-> 0, minutes |-> 0, granted |-> 0, ended |-> FALSE,
          endedAt |-> 0, callId |-> FALSE, claimed |-> FALSE]

\* The CASE inside start_voice_session's SUM. Before deferred refund there was no granted_minutes column.
CountOf(rw) ==
  IF Bug = "refund_at_once" THEN rw.minutes
  ELSE IF now < rw.started + rw.granted THEN rw.granted ELSE rw.minutes

Counted(s) == IF s < nextS THEN CountOf(row[s]) ELSE 0

RECURSIVE UsedFrom(_)
UsedFrom(i) == IF i >= nextS THEN 0 ELSE Counted(i) + UsedFrom(i + 1)
Used == UsedFrom(1)

\* end_voice_session without p_release.
EndRow(rw) ==
  IF rw.ended THEN rw
  ELSE [rw EXCEPT !.ended = TRUE, !.endedAt = now,
                  !.minutes = Min(rw.minutes, Max(1, now - rw.started))]

\* Every row write goes through here, so a write that lowers what a session counts is recorded as a refund.
WriteRow(s, new, justified) ==
  LET dropped == CountOf(new) < CountOf(row[s]) IN
  /\ row' = [row EXCEPT ![s] = new]
  /\ refunds' = IF dropped THEN [refunds EXCEPT ![s] = @ + 1] ELSE refunds
  /\ badRefund' = IF dropped /\ ~justified THEN [badRefund EXCEPT ![s] = TRUE] ELSE badRefund

(***************************************************************************)
(* The WebRTC call at the Realtime API, per session:                       *)
(*   "pending" reserved, and the client may still connect it               *)
(*   "open"    connected                                                   *)
(*   "closed"  was connected, has ended                                    *)
(*   "never"   can no longer connect                                       *)
(***************************************************************************)
Ran(s) == CASE call[s] = "open"   -> now - row[s].started
          []   call[s] = "closed" -> closedAt[s] - row[s].started
          []   OTHER              -> 0

\* A stale attempt never keeps a call, since connect() closes it as soon as it connects.
CouldConnect(s) ==
  \/ s \in draining
  \/ \E r \in DOMAIN inflight : r.kind = "session" /\ r.nw = s /\ r.att = cur
  \/ cur # None /\ att[cur].stage = "sdk" /\ att[cur].s = s

CouldRun(s) ==
  IF call[s] = "open" \/ (call[s] = "pending" /\ CouldConnect(s)) THEN row[s].started + grant0[s] - now ELSE 0

RECURSIVE ExposureFrom(_)
ExposureFrom(i) == IF i >= nextS THEN 0 ELSE Ran(i) + CouldRun(i) + ExposureFrom(i + 1)

(***************************************************************************)
(* Requests on the wire, as a bag of records. A record's pc is its place   *)
(* in its route handler. `s` is the session it is about (for the session   *)
(* route, `previous`), `nw` the session the session route reserved.        *)
(***************************************************************************)
Put(b, r) == IF r \in DOMAIN b THEN [b EXCEPT ![r] = @ + 1] ELSE (r :> 1) @@ b
Take(b, r) == IF b[r] = 1 THEN [x \in DOMAIN b \ {r} |-> b[x]] ELSE [b EXCEPT ![r] = @ - 1]
Step(r, r2) == Put(Take(inflight, r), r2)

RECURSIVE PutAll(_, _)
PutAll(b, S) == IF S = {} THEN b ELSE LET r == CHOOSE x \in S : TRUE IN PutAll(Put(b, r), S \ {r})

Req(kind, s, a, pc) == [kind |-> kind, s |-> s, nw |-> None, att |-> a, pc |-> pc, res |-> ""]
EndReq(s) == Req("end", s, None, "claim")
CallReq(s) == Req("call", s, None, "register")
SessionReq(p, a) ==
  Req("session", p, a,
      IF p = None THEN "reserve" ELSE IF Bug = "settle_on_browser_word" THEN "hangup" ELSE "claim")

ServerPcs == {"claim", "hangup", "settle", "endPrev", "end", "reserve", "mint", "release", "register"}
ServerBusyWith(s) == \E r \in DOMAIN inflight : r.s = s /\ r.kind # "call" /\ r.pc \in ServerPcs
RegistrationInFlight(s) == \E r \in DOMAIN inflight : r.kind = "call" /\ r.s = s
Reserving == {r \in DOMAIN inflight : r.kind = "session" /\ r.pc \in {"claim", "hangup", "settle", "endPrev", "reserve"}}
Untouched(r) ==
  \/ r.kind = "session" /\ r.pc = SessionReq(r.s, r.att).pc
  \/ r.kind = "end" /\ r.pc = "claim"
  \/ r.kind = "call" /\ r.pc = "register"

\* Sends `out`; the network may lose any of them. A lost fetch to the session route still rejects in the client.
Emit(base, out, xf, xe) ==
  \E L \in SUBSET out :
    /\ faults + xf + Cardinality(L) <= MaxFaults
    /\ faults' = faults + xf + Cardinality(L)
    /\ inflight' = PutAll(base, (out \ L) \cup {[r EXCEPT !.pc = "lost"] : r \in {x \in L : x.kind = "session"}})
    /\ excused' = [s \in Sessions |-> excused[s] \/ s \in xe \/ \E r \in L : r.s = s]
    /\ reportLost' = [s \in Sessions |-> reportLost[s] \/ EndReq(s) \in L]

(***************************************************************************)
(* Client voice session lifecycle. A snapshot lets endSession and          *)
(* releaseHandoff run in order inside one atomic step.                     *)
(***************************************************************************)
Snap == [handoff |-> handoff, grantS |-> grantS, closing |-> closing,
         call |-> call, closedAt |-> closedAt, draining |-> draining, ends |-> {}]

\* handoff.close(): the SDK session's close(). A call still connecting never opens.
CloseCall(b, s) ==
  [b EXCEPT !.call[s] = CASE b.call[s] = "open" -> "closed"
                        []   b.call[s] = "pending" -> "never"
                        []   OTHER -> @,
            !.closedAt[s] = IF b.call[s] = "open" THEN now ELSE @]

\* releaseHandoff(closeNow)
\* A call still connecting or registering is left to finish first (the handoff's `ready`), then DrainEnds reports it.
ReleaseHandoff(b, closeNow) ==
  IF b.handoff = None THEN b
  ELSE LET h == b.handoff
           wait == (b.call[h] = "pending" \/ RegistrationInFlight(h)) /\ ~closeNow /\ Bug # "early_stop_ends_at_once"
           b1 == [b EXCEPT !.handoff = None, !.ends = @ \cup {h}]
       IN IF wait THEN [b EXCEPT !.handoff = None, !.draining = @ \cup {h}]
          ELSE IF closeNow \/ Bug = "stop_closes_first" THEN CloseCall(b1, h)
          ELSE [b1 EXCEPT !.closing = @ \cup {h}]

\* endSession({ handOff, closeNow })
EndSession(b, handOff, closeNow) ==
  LET sid == b.grantS
      b1 == IF sid # None THEN [ReleaseHandoff(b, closeNow) EXCEPT !.handoff = sid] ELSE b
      b2 == IF handOff THEN b1 ELSE ReleaseHandoff(b1, closeNow)
  IN [b2 EXCEPT !.grantS = None]

\* rollover and recover: endSession({ handOff: true }).
HandOff(b) == IF Bug = "rollover_closes_first" THEN EndSession(b, FALSE, TRUE) ELSE EndSession(b, TRUE, FALSE)

\* The generation bump in endSession. An attempt still in its awaits returns "stale" and does nothing more.
Abandon(a) == IF a = None THEN att ELSE [att EXCEPT ![a].stage = IF @ \in {"prep", "live"} THEN "done" ELSE @]

Commit(b, base, sent, xf, xe) ==
  /\ handoff' = b.handoff
  /\ grantS' = b.grantS
  /\ closing' = b.closing
  /\ call' = b.call
  /\ closedAt' = b.closedAt
  /\ draining' = b.draining
  /\ Emit(base, sent \cup {EndReq(s) : s \in b.ends}, xf, xe)

NewAttempt(kind) == [stage |-> "prep", kind |-> kind, s |-> None]

\* toggle() -> start() -> connect("fresh")
UserStarts ==
  /\ phase = "idle"
  /\ natt < MaxAttempts
  /\ natt' = natt + 1
  /\ cur' = natt + 1
  /\ att' = [att EXCEPT ![natt + 1] = NewAttempt("fresh")]
  /\ phase' = "busy"
  /\ UNCHANGED <<now, dbVars, callVars, inflight, grantS, handoff, closing, backoff, retries, faults, ghostVars>>

\* stop() -> teardown(); also end_session, idle pause, hidden-tab limit, and unmount.
UserStops ==
  /\ phase = "busy"
  /\ Commit(EndSession(Snap, FALSE, FALSE), inflight, {}, 0, {})
  /\ phase' = "idle"
  /\ cur' = None
  /\ att' = Abandon(cur)
  /\ backoff' = FALSE
  /\ UNCHANGED <<now, dbVars, natt, retries, turnedAway, endRefused, hungUp, refunds, badRefund, heard, known>>

\* connect(): `const previous = handoffRef.current`, then POST /api/voice/session.
BrowserAsksForSession ==
  \E a \in Attempts :
      /\ a = cur
      /\ att[a].stage = "prep"
      /\ nextS + Cardinality(Reserving) <= MaxSessions
      \* The reconnect backoff (>= 1 s) and the rollover timers (>= 54 s) outlast the /call round trip.
      /\ handoff # None => ~RegistrationInFlight(handoff)
      /\ att' = [att EXCEPT ![a].stage = "post"]
      /\ Emit(inflight, {SessionReq(handoff, a)}, 0, {})
      /\ UNCHANGED <<now, dbVars, callVars, phase, cur, natt, grantS, handoff, closing, backoff, retries,
                     turnedAway, endRefused, hungUp, refunds, badRefund, heard, known>>

\* connect(): handles session POST reply or network error, then dispatches start/rollover/recover.
BrowserGetsSessionReply ==
  \E r \in DOMAIN inflight :
      /\ r.kind = "session"
      /\ r.pc \in {"respond", "lost"}
      /\ \E delivered \in (IF r.pc = "respond" THEN BOOLEAN ELSE {FALSE}) :
           LET a == r.att
               p == r.s
               current == a = cur
               ok == delivered /\ r.res = "ok"
               replyLost == r.pc = "respond" /\ ~delivered
               orphan == IF replyLost /\ r.res = "ok" THEN {r.nw} ELSE {}
               b0 == [Snap EXCEPT !.call = [s \in Sessions |-> IF s \in orphan THEN "never" ELSE call[s]]]
               b1 == IF ~delivered
                     THEN IF p = None THEN b0 ELSE CloseCall(b0, p)
                     ELSE IF p # None /\ b0.handoff = p /\ (ok \/ Bug \in {"refusal_closes_first", "no_rereport_on_refusal"})
                          THEN LET c == CloseCall([b0 EXCEPT !.handoff = None], p)
                               IN IF ok \/ Bug = "no_rereport_on_refusal" THEN c ELSE [c EXCEPT !.ends = @ \cup {p}]
                          \* A refusal leaves the old session handed off, so EndSession below reports it, then closes it.
                          ELSE b0
               outcome == CASE ~current   -> "stale"
                          []   ~delivered -> "unreachable"
                          []   ~ok        -> "refused"
                          []   OTHER      -> "granted"
               retry == outcome = "unreachable" /\ att[a].kind # "fresh"
               \* endUnusedGrant: a grant that came back after a stop connects its call, muted, so the end can hang it up.
               b2 == CASE outcome = "stale"   -> IF ~ok THEN b1
                                                 ELSE IF Bug = "early_stop_ends_at_once"
                                                      THEN [b1 EXCEPT !.ends = @ \cup {r.nw}, !.call[r.nw] = "never"]
                                                      ELSE [b1 EXCEPT !.draining = @ \cup {r.nw}]
                     []   outcome = "granted" -> [b1 EXCEPT !.grantS = r.nw]
                     []   retry               -> HandOff(b1)
                     []   OTHER               -> EndSession(b1, FALSE, FALSE)
           IN /\ Commit(b2, Take(inflight, r), {}, IF replyLost THEN 1 ELSE 0,
                        IF replyLost THEN orphan \cup ({p} \ {None}) ELSE {})
              /\ known' = IF ok THEN [known EXCEPT ![r.nw] = TRUE] ELSE known
              /\ att' = [att EXCEPT ![a] = IF outcome = "granted" THEN [@ EXCEPT !.stage = "sdk", !.s = r.nw]
                                           ELSE [@ EXCEPT !.stage = "done"]]
              /\ cur' = IF outcome \in {"stale", "granted"} THEN cur ELSE None
              /\ phase' = IF outcome \in {"stale", "granted"} \/ retry THEN phase ELSE "idle"
              /\ backoff' = IF retry THEN TRUE ELSE backoff
      /\ UNCHANGED <<now, dbVars, natt, retries, turnedAway, endRefused, hungUp, refunds, badRefund, heard>>

\* connect(): `await session.connect({ apiKey: grant.clientSecret })`, then registerCall() or, if stale, session.close().
BrowserConnectsCall ==
  \E a \in Attempts :
      /\ att[a].stage = "sdk"
      /\ LET s == att[a].s
             current == a = cur
         IN \/ /\ call[s] = "pending"
               /\ IF current
                  THEN /\ Commit([Snap EXCEPT !.call[s] = "open"], inflight, {CallReq(s)}, 0, {})
                       /\ att' = [att EXCEPT ![a].stage = "live"]
                  ELSE IF s \in draining
                  \* Stopped mid-connect: the call registers anyway, and the handed-off session closes it later.
                  THEN /\ Commit([Snap EXCEPT !.call[s] = "open"], inflight, {CallReq(s)}, 0, {})
                       /\ att' = [att EXCEPT ![a].stage = "done"]
                  ELSE /\ Commit([Snap EXCEPT !.call[s] = "closed", !.closedAt[s] = now], inflight, {}, 0, {})
                       /\ att' = [att EXCEPT ![a].stage = "done"]
               /\ UNCHANGED <<phase, cur, backoff>>
            \/ \* connect() rejects: WebRTC failed, or the handoff closed this session before it connected.
               /\ call[s] = "never" \/ (call[s] = "pending" /\ faults < MaxFaults)
               /\ LET failed == call[s] = "pending"
                      b0 == [Snap EXCEPT !.call[s] = "never"]
                      retry == current /\ att[a].kind # "fresh"
                      b == IF ~current THEN b0 ELSE IF retry THEN HandOff(b0) ELSE EndSession(b0, FALSE, FALSE)
                  IN /\ Commit(b, inflight, {}, IF failed THEN 1 ELSE 0, IF failed THEN {s} ELSE {})
                     /\ att' = [att EXCEPT ![a].stage = "done"]
                     /\ cur' = IF current THEN None ELSE cur
                     /\ phase' = IF current /\ ~retry THEN "idle" ELSE phase
                     /\ backoff' = IF retry THEN TRUE ELSE backoff
      /\ UNCHANGED <<now, dbVars, natt, retries, turnedAway, endRefused, hungUp, refunds, badRefund, heard, known>>

\* createRolloverClock's time limit -> rollover("time_limit") -> connect("rollover"), in the grant's last minute.
RolloverClockFires ==
  /\ cur # None
  /\ att[cur].stage = "live"
  /\ grantS # None
  /\ now + 1 >= row[grantS].started + grant0[grantS]
  /\ natt < MaxAttempts
  /\ Commit(HandOff(Snap), inflight, {}, 0, {})
  /\ att' = [Abandon(cur) EXCEPT ![natt + 1] = NewAttempt("rollover")]
  /\ natt' = natt + 1
  /\ cur' = natt + 1
  /\ UNCHANGED <<now, dbVars, phase, backoff, retries, turnedAway, endRefused, hungUp, refunds, badRefund, heard, known>>

\* session error / disconnect -> recover(). Upstream call may or may not have ended.
ConnectionDrops ==
  /\ cur # None
  /\ att[cur].stage = "live"
  /\ faults < MaxFaults
  /\ \E dies \in BOOLEAN :
       LET b0 == IF dies THEN [Snap EXCEPT !.call[grantS] = "closed", !.closedAt[grantS] = now] ELSE Snap
       IN Commit(HandOff(b0), inflight, {}, 1, {grantS})
  /\ att' = Abandon(cur)
  /\ cur' = None
  /\ backoff' = TRUE
  /\ UNCHANGED <<now, dbVars, phase, natt, retries, turnedAway, endRefused, hungUp, refunds, badRefund, heard, known>>

\* recover(): reconnectBudget.next() returns a delay, then connect("reconnect").
ReconnectRetries ==
  /\ backoff
  /\ retries < MaxRetries
  /\ natt < MaxAttempts
  /\ att' = [att EXCEPT ![natt + 1] = NewAttempt("reconnect")]
  /\ natt' = natt + 1
  /\ cur' = natt + 1
  /\ backoff' = FALSE
  /\ retries' = retries + 1
  /\ UNCHANGED <<now, dbVars, callVars, inflight, phase, grantS, handoff, closing, faults, ghostVars>>

\* recover(): reconnectBudget.next() === null -> teardown.
ReconnectGivesUp ==
  /\ backoff
  /\ Commit(EndSession(Snap, FALSE, FALSE), inflight, {}, 0, {})
  /\ phase' = "idle"
  /\ backoff' = FALSE
  /\ UNCHANGED <<now, dbVars, cur, natt, att, retries, turnedAway, endRefused, hungUp, refunds, badRefund, heard, known>>

\* releaseHandoff: setTimeout(handoff.close, END_CLOSE_DELAY_MS)
CloseTimerFires ==
  \E s \in Sessions :
      /\ s \in closing
      /\ CloseWaitsForHangUp => ~ServerBusyWith(s)
      /\ LET b == CloseCall([Snap EXCEPT !.closing = @ \ {s}], s) IN
           /\ call' = b.call
           /\ closedAt' = b.closedAt
           /\ closing' = b.closing
      /\ UNCHANGED <<draining, now, dbVars, inflight, phase, cur, natt, att, grantS, handoff, backoff, retries, faults, ghostVars>>

(***************************************************************************)
(* Route handlers. hangUpAndSettle (src/voice/budget.ts) is the claim,     *)
(* hangup and settle sequence, shared by the session and end routes.       *)
(***************************************************************************)
serverKeeps == <<now, browserVars, known>>

\* What follows an unconfirmed hang-up. Both routes run end_voice_session.
AfterUnconfirmed(r) ==
  CASE r.kind = "end"                         -> "end"
  []   Bug = "settle_on_browser_word"         -> "settle"
  []   Bug = "unconfirmed_handoff_not_ended"  -> "reserve"
  []   OTHER                                  -> "endPrev"

AfterSettle(r) == IF r.kind = "end" THEN "end" ELSE "reserve"

\* Auth (401), rate limit (429), or kill switch (503) refuses a request before any DB call.
\* reportEnd() retries a turned-away end report up to 3 times while releaseHandoff keeps the call open.
ServerTurnsAway ==
  \E r \in DOMAIN inflight :
      /\ Untouched(r)
      /\ faults < MaxFaults
      /\ faults' = faults + 1
      /\ LET resent == r.kind = "end" /\ Bug # "end_not_resent" IN
           /\ inflight' = CASE r.kind = "session" -> Step(r, [r EXCEPT !.pc = "respond", !.res = "refused"])
                          []   resent             -> inflight
                          []   OTHER              -> Take(inflight, r)
           /\ turnedAway' = IF r.s = None \/ resent THEN turnedAway ELSE [turnedAway EXCEPT ![r.s] = TRUE]
           /\ endRefused' = IF r.kind = "end" /\ ~resent THEN [endRefused EXCEPT ![r.s] = TRUE] ELSE endRefused
      /\ UNCHANGED <<serverKeeps, dbVars, callVars, excused, reportLost, hungUp, refunds, badRefund, heard>>

\* claim_voice_hangup
ServerClaimsHangUp ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "claim"
      /\ LET s == r.s
             got == row[s].callId /\ ~row[s].claimed
         IN /\ row' = IF got THEN [row EXCEPT ![s].claimed = TRUE] ELSE row
            /\ inflight' = Step(r, [r EXCEPT !.pc = IF got THEN "hangup" ELSE AfterUnconfirmed(r)])
      /\ UNCHANGED <<serverKeeps, nextS, grant0, callVars, faults, ghostVars>>

\* hangUp(): POST /v1/realtime/calls/{id}/hangup answers 2xx.
OpenAIHangsUp ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "hangup"
      /\ call[r.s] = "open"
      /\ call' = [call EXCEPT ![r.s] = "closed"]
      /\ closedAt' = [closedAt EXCEPT ![r.s] = now]
      /\ UNCHANGED draining
      /\ hungUp' = [hungUp EXCEPT ![r.s] = TRUE]
      /\ inflight' = Step(r, [r EXCEPT !.pc = "settle"])
      /\ UNCHANGED <<serverKeeps, dbVars, faults, excused, turnedAway, endRefused, reportLost, refunds, badRefund, heard>>

\* hangUp(): the client already left the call, so upstream refuses.
OpenAIRefusesHangUp ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "hangup"
      /\ call[r.s] # "open"
      /\ inflight' = Step(r, [r EXCEPT !.pc = AfterUnconfirmed(r)])
      /\ UNCHANGED <<serverKeeps, dbVars, callVars, faults, ghostVars>>

\* hangUp(): timeout or 5xx. The call may or may not have ended.
OpenAIHangUpFails ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "hangup"
      /\ call[r.s] = "open"
      /\ faults < MaxFaults
      /\ faults' = faults + 1
      /\ excused' = [excused EXCEPT ![r.s] = TRUE]
      /\ \E ends \in BOOLEAN :
           /\ call' = IF ends THEN [call EXCEPT ![r.s] = "closed"] ELSE call
           /\ closedAt' = IF ends THEN [closedAt EXCEPT ![r.s] = now] ELSE closedAt
           /\ UNCHANGED draining
      /\ inflight' = Step(r, [r EXCEPT !.pc = AfterUnconfirmed(r)])
      /\ UNCHANGED <<serverKeeps, dbVars, turnedAway, endRefused, reportLost, hungUp, refunds, badRefund, heard>>

\* settle_voice_session
ServerSettles ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "settle"
      /\ LET s == r.s
             rw == row[s]
             applies == (rw.claimed \/ Bug = "settle_on_browser_word") /\ rw.granted > 0
             endT == IF rw.ended THEN rw.endedAt ELSE now
             m == Min(rw.minutes, Max(1, endT - rw.started))
         IN WriteRow(s, IF applies THEN [rw EXCEPT !.ended = TRUE, !.endedAt = endT, !.minutes = m, !.granted = m] ELSE rw,
                     hungUp[s])
      /\ inflight' = Step(r, [r EXCEPT !.pc = AfterSettle(r)])
      /\ UNCHANGED <<serverKeeps, nextS, grant0, callVars, faults, excused, turnedAway, endRefused, reportLost, hungUp, heard>>

\* session route: `end_voice_session` for `previous` after an unconfirmed hang-up.
ServerEndsReplaced ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "endPrev"
      /\ WriteRow(r.s, EndRow(row[r.s]), FALSE)
      /\ inflight' = Step(r, [r EXCEPT !.pc = "reserve"])
      /\ UNCHANGED <<serverKeeps, nextS, grant0, callVars, faults, excused, turnedAway, endRefused, reportLost, hungUp, heard>>

\* start_voice_session: advisory lock, SUM, grant, INSERT, as one transaction.
ServerReserves ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "reserve"
      /\ nextS <= MaxSessions
      /\ heard' = IF r.s # None THEN [heard EXCEPT ![r.s] = TRUE] ELSE heard
      /\ LET g == IF Used >= Cap THEN 0 ELSE Min(MaxGrant, Cap - Used) IN
           IF g < 1
           THEN /\ inflight' = Step(r, [r EXCEPT !.pc = "respond", !.res = "refused"])
                /\ UNCHANGED <<dbVars, callVars>>
           ELSE /\ row' = [row EXCEPT ![nextS] = [NoRow EXCEPT !.started = now, !.minutes = g, !.granted = g]]
                /\ nextS' = nextS + 1
                /\ grant0' = [grant0 EXCEPT ![nextS] = g]
                /\ call' = [call EXCEPT ![nextS] = "pending"]
                /\ inflight' = Step(r, [r EXCEPT !.pc = "mint", !.nw = nextS])
                /\ UNCHANGED <<closedAt, draining>>
      /\ UNCHANGED <<serverKeeps, faults, excused, turnedAway, endRefused, reportLost, hungUp, refunds, badRefund>>

\* Upstream Realtime API answers with a client secret.
OpenAIMintsSecret ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "mint"
      /\ inflight' = Step(r, [r EXCEPT !.pc = "respond", !.res = "ok"])
      /\ UNCHANGED <<serverKeeps, dbVars, callVars, faults, ghostVars>>

\* Upstream Realtime API throws or rejects -> releaseAndFail.
OpenAIMintFails ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "mint"
      /\ faults < MaxFaults
      /\ faults' = faults + 1
      /\ inflight' = Step(r, [r EXCEPT !.pc = "release"])
      /\ UNCHANGED <<serverKeeps, dbVars, callVars, ghostVars>>

\* releaseReservation: end_voice_session with p_release. No secret left the server, so no call can exist.
ServerReleases ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "release"
      /\ WriteRow(r.nw, IF row[r.nw].ended THEN row[r.nw]
                        ELSE [row[r.nw] EXCEPT !.ended = TRUE, !.endedAt = now, !.minutes = 0, !.granted = 0], TRUE)
      /\ call' = [call EXCEPT ![r.nw] = "never"]
      /\ inflight' = Step(r, [r EXCEPT !.pc = "respond", !.res = "refused"])
      /\ UNCHANGED <<serverKeeps, nextS, grant0, closedAt, draining, faults, excused, turnedAway, endRefused, reportLost, hungUp, heard>>

\* end route: end_voice_session after hangUpAndSettle.
ServerEnds ==
  \E r \in DOMAIN inflight :
      /\ r.kind = "end"
      /\ r.pc = "end"
      /\ WriteRow(r.s, EndRow(row[r.s]), FALSE)
      /\ heard' = [heard EXCEPT ![r.s] = TRUE]
      /\ inflight' = Take(inflight, r)
      /\ UNCHANGED <<serverKeeps, nextS, grant0, callVars, faults, excused, turnedAway, endRefused, reportLost, hungUp>>

\* call route: register_voice_call
ServerRegistersCall ==
  \E r \in DOMAIN inflight :
      /\ r.pc = "register"
      /\ LET rw == row[r.s] IN
           row' = IF ~rw.callId /\ ~rw.ended /\ rw.granted > 0 THEN [row EXCEPT ![r.s].callId = TRUE] ELSE row
      /\ inflight' = Take(inflight, r)
      /\ UNCHANGED <<serverKeeps, nextS, grant0, callVars, faults, ghostVars>>

AttemptConnecting(s) == \E a \in Attempts : att[a].stage = "sdk" /\ att[a].s = s

\* endUnusedGrant: the stale grant's call connects, muted with nothing to answer, and registers; or it fails.
DrainConnects ==
  \E s \in draining :
      /\ call[s] = "pending"
      /\ ~AttemptConnecting(s)
      /\ \/ Commit([Snap EXCEPT !.call[s] = "open"], inflight, {CallReq(s)}, 0, {})
         \/ /\ faults < MaxFaults
            /\ Commit([Snap EXCEPT !.call[s] = "never"], inflight, {}, 1, {s})
      /\ UNCHANGED <<now, dbVars, phase, cur, natt, att, backoff, retries, turnedAway, endRefused, hungUp, refunds,
                     badRefund, heard, known>>

\* Once its registration has been answered, or it never connected, the session's end is reported.
DrainEnds ==
  \E s \in draining :
      /\ call[s] # "pending"
      /\ ~RegistrationInFlight(s)
      /\ Commit([Snap EXCEPT !.draining = @ \ {s}, !.ends = {s},
                             !.closing = IF call[s] = "open" THEN @ \cup {s} ELSE @], inflight, {}, 0, {})
      /\ UNCHANGED <<now, dbVars, phase, cur, natt, att, backoff, retries, turnedAway, endRefused, hungUp, refunds,
                     badRefund, heard, known>>

\* A stopped call takes seconds to connect, register and report, well inside a minute.
Quiet ==
  /\ draining = {}
  /\ DOMAIN inflight = {}
  /\ \A a \in Attempts : att[a].stage \notin {"post", "sdk"}
  /\ closing = {}

\* A minute passes. The rollover clock fires 15 s or more before a grant runs out, so no call outlives its window.
Tick ==
  /\ now < DayEnd
  /\ Quiet
  /\ \A s \in Sessions : call[s] = "open" => now + 1 < row[s].started + grant0[s]
  /\ now' = now + 1
  /\ UNCHANGED <<dbVars, callVars, inflight, browserVars, faults, ghostVars>>

Done == Quiet /\ UNCHANGED vars

Init ==
  /\ now = 0
  /\ row = [s \in Sessions |-> NoRow]
  /\ nextS = 1
  /\ grant0 = [s \in Sessions |-> 0]
  /\ call = [s \in Sessions |-> "never"]
  /\ closedAt = [s \in Sessions |-> 0]
  /\ draining = {}
  /\ inflight = [x \in {} |-> 0]
  /\ phase = "idle"
  /\ cur = None
  /\ natt = 0
  /\ att = [a \in Attempts |-> [stage |-> "done", kind |-> "fresh", s |-> None]]
  /\ grantS = None
  /\ handoff = None
  /\ closing = {}
  /\ backoff = FALSE
  /\ retries = 0
  /\ faults = 0
  /\ excused = [s \in Sessions |-> FALSE]
  /\ turnedAway = [s \in Sessions |-> FALSE]
  /\ endRefused = [s \in Sessions |-> FALSE]
  /\ reportLost = [s \in Sessions |-> FALSE]
  /\ hungUp = [s \in Sessions |-> FALSE]
  /\ refunds = [s \in Sessions |-> 0]
  /\ badRefund = [s \in Sessions |-> FALSE]
  /\ heard = [s \in Sessions |-> FALSE]
  /\ known = [s \in Sessions |-> FALSE]

Next ==
  \/ UserStarts
  \/ UserStops
  \/ RolloverClockFires
  \/ ConnectionDrops
  \/ ReconnectRetries
  \/ ReconnectGivesUp
  \/ BrowserAsksForSession
  \/ BrowserGetsSessionReply
  \/ BrowserConnectsCall
  \/ CloseTimerFires
  \/ ServerTurnsAway
  \/ DrainConnects
  \/ DrainEnds
  \/ ServerClaimsHangUp
  \/ OpenAIHangsUp
  \/ OpenAIRefusesHangUp
  \/ OpenAIHangUpFails
  \/ ServerSettles
  \/ ServerEndsReplaced
  \/ ServerReserves
  \/ OpenAIMintsSecret
  \/ OpenAIMintFails
  \/ ServerReleases
  \/ ServerEnds
  \/ ServerRegistersCall
  \/ Tick
  \/ Done

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* Properties                                                              *)
(***************************************************************************)

\* The minutes the user's calls have run, plus what their calls could still run, stay within the daily cap.
CapHolds == ExposureFrom(1) <= Cap

\* Each session counts at least the minutes its call ran plus the minutes it could still run.
CountsWhatCouldStillRun == \A s \in Sessions : s < nextS => Counted(s) >= Ran(s) + CouldRun(s)

\* Before its window ends, a session's grant is given back at most once, and only after upstream
\* confirmed the hang-up, or by the release of a session whose secret never left the server.
RefundOnlyAfterHangUp == \A s \in Sessions : refunds[s] <= 1 /\ ~badRefund[s]

\* Once the server has heard a session end, its row records the end, so it does not count its full
\* grant for the rest of the day.
EndRecordedOnceHeard == \A s \in Sessions : heard[s] => row[s].ended

\* The client never lets go of a session it was granted without reporting it, unless the network lost its
\* end report or the end route turned it away.
NoSessionForgotten ==
  \A s \in Sessions :
    known[s] => s = grantS \/ s = handoff \/ s \in draining \/ heard[s] \/ ServerBusyWith(s) \/ reportLost[s] \/ endRefused[s]

Settled(s) == Counted(s) <= Max(1, Ran(s))

\* Once the server got to hang a session's call up, the session counts only the minutes it ran, unless the
\* network, upstream or WebRTC failed on it, or the server turned a request about it away unread.
HangUpSettles ==
  \A s \in Sessions :
    (s < nextS /\ row[s].claimed /\ ~ServerBusyWith(s) /\ ~excused[s] /\ ~turnedAway[s]) => Settled(s)

\* Every session whose end the server handled counts only the minutes it ran. Failed before Finding A was fixed.
EveryEndFreesUnusedMinutes ==
  \A s \in Sessions :
    (heard[s] /\ call[s] \in {"closed", "never"} /\ ~ServerBusyWith(s) /\ ~excused[s] /\ ~turnedAway[s]) => Settled(s)

\* HangUpSettles with no excuse for a session request the server turned away unread. Failed before Finding B was fixed.
TurnedAwayHandOffStillSettles ==
  \A s \in Sessions : (s < nextS /\ row[s].claimed /\ ~ServerBusyWith(s) /\ ~excused[s]) => Settled(s)

\* NoSessionForgotten with no excuse for an end report the end route turned away. Failed before Finding C was fixed.
TurnedAwayEndStillEnds ==
  \A s \in Sessions : known[s] => s = grantS \/ s = handoff \/ s \in draining \/ heard[s] \/ ServerBusyWith(s) \/ reportLost[s]

TypeOK ==
  /\ now \in 0..DayEnd
  /\ nextS \in 1..(MaxSessions + 1)
  /\ phase \in {"idle", "busy"}
  /\ grantS \in 0..MaxSessions
  /\ handoff \in 0..MaxSessions
  /\ closing \subseteq Sessions
  /\ draining \subseteq Sessions
  /\ faults \in 0..MaxFaults
  /\ phase = "idle" => grantS = None /\ handoff = None /\ cur = None
=============================================================================
