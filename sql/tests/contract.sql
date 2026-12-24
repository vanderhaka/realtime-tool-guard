-- Contract tests for Postgres voice budget, idempotency, and ledger RPCs.
-- Run against a fresh database after applying sql/001_ledger.sql,
-- sql/002_voice_budget.sql, and sql/003_idempotency.sql.

\set ON_ERROR_STOP on

DO $$
DECLARE
  v_user UUID := gen_random_uuid();
  v_user2 UUID := gen_random_uuid();
  v_actor UUID := gen_random_uuid();
  v_ledger UUID;
  v_ver UUID;
  v_s1 UUID;
  v_s2 UUID;
  v_grant INTEGER;
  v_used_day INTEGER;
  v_used_month INTEGER;
  v_reason TEXT;
  v_call_id TEXT;
  v_registered BOOLEAN;
  v_res JSONB;
  v_ok BOOLEAN;
  v_code TEXT;
  v_msg TEXT;
  v_rev INTEGER;
  v_change UUID;
  v_undo UUID;
BEGIN
  -- 1. Ledger + optimistic concurrency + publish lock
  INSERT INTO public.ledgers (title) VALUES ('Warehouse Audit') RETURNING id INTO v_ledger;
  INSERT INTO public.ledger_versions (ledger_id, version_number, data)
  VALUES (v_ledger, 1, '{"groups": []}'::jsonb) RETURNING id INTO v_ver;

  SELECT ok, code, message, revision INTO v_ok, v_code, v_msg, v_rev
  FROM public.mutate_ledger_version(v_ledger, v_ver, 'save', 1, '{"groups": [{"name": "Zone A", "items": []}]}'::jsonb);
  ASSERT v_ok AND v_rev = 2, 'Expected save to bump revision to 2';

  -- Stale revision must fail with conflict
  SELECT ok, code INTO v_ok, v_code
  FROM public.mutate_ledger_version(v_ledger, v_ver, 'save', 1, '{"groups": []}'::jsonb);
  ASSERT NOT v_ok AND v_code = 'conflict', 'Expected stale save to fail with conflict';

  -- Publish locks version permanently
  SELECT ok, code, revision INTO v_ok, v_code, v_rev
  FROM public.mutate_ledger_version(v_ledger, v_ver, 'publish', 2, NULL);
  ASSERT v_ok AND v_rev = 3, 'Expected publish to succeed';

  SELECT ok, code INTO v_ok, v_code
  FROM public.mutate_ledger_version(v_ledger, v_ver, 'save', 3, '{"groups": []}'::jsonb);
  ASSERT NOT v_ok AND v_code = 'published', 'Expected save on published version to fail';

  -- 2. Voice budget: daily cap + deferred refund prevents start->end->start bypass
  SELECT session_id, granted_minutes, used_daily_minutes, limit_reason
  INTO v_s1, v_grant, v_used_day, v_reason
  FROM public.start_voice_session(v_user, v_ledger, 30, 30, 60, 'UTC');
  ASSERT v_s1 IS NOT NULL AND v_grant = 30 AND v_used_day = 0 AND v_reason IS NULL, 'Expected first 30m grant';

  -- Ending without hang-up settlement must NOT immediately refund granted_minutes
  PERFORM public.end_voice_session(v_s1, v_user, false);

  SELECT session_id, granted_minutes, used_daily_minutes, limit_reason
  INTO v_s2, v_grant, v_used_day, v_reason
  FROM public.start_voice_session(v_user, v_ledger, 30, 30, 60, 'UTC');
  ASSERT v_s2 IS NULL AND v_grant = 0 AND v_used_day = 30 AND v_reason = 'daily_cap',
    'Expected deferred refund to keep daily cap enforced before window elapses';

  -- 3. Voice budget: register -> claim -> settle frees unused minutes
  SELECT session_id, granted_minutes INTO v_s1, v_grant
  FROM public.start_voice_session(v_user2, v_ledger, 30, 40, 45, 'UTC');
  ASSERT v_s1 IS NOT NULL AND v_grant = 30, 'Expected 30m grant for user2';

  v_registered := public.register_voice_call(v_s1, v_user2, 'rtc_call_001');
  ASSERT v_registered, 'Expected call_id registration to succeed';

  -- Second registration must fail
  v_registered := public.register_voice_call(v_s1, v_user2, 'rtc_call_002');
  ASSERT NOT v_registered, 'Expected duplicate registration on same session to fail';

  v_call_id := public.claim_voice_hangup(v_s1, v_user2);
  ASSERT v_call_id = 'rtc_call_001', 'Expected hangup claim to return call_id';

  -- Second claim must return NULL
  ASSERT public.claim_voice_hangup(v_s1, v_user2) IS NULL, 'Expected second hangup claim to return NULL';

  -- Settle trims granted_minutes to elapsed (1m), freeing 29m immediately
  PERFORM public.settle_voice_session(v_s1, v_user2);

  SELECT session_id, granted_minutes, used_daily_minutes, used_monthly_minutes
  INTO v_s2, v_grant, v_used_day, v_used_month
  FROM public.start_voice_session(v_user2, v_ledger, 30, 40, 45, 'UTC');
  ASSERT v_s2 IS NOT NULL AND v_used_day = 1 AND v_used_month = 1 AND v_grant = 30,
    'Expected settled session to count 1m and allow next 30m grant';

  -- Release refunds unminted reservation immediately
  PERFORM public.end_voice_session(v_s2, v_user2, true);
  SELECT session_id, granted_minutes, used_daily_minutes
  INTO v_s2, v_grant, v_used_day
  FROM public.start_voice_session(v_user2, v_ledger, 30, 40, 45, 'UTC');
  ASSERT v_s2 IS NOT NULL AND v_used_day = 1, 'Expected released session to refund immediately';

  -- Monthly cap enforcement: 1m + 30m = 31m used, cap 35m -> only 4m left
  SELECT session_id, granted_minutes, limit_reason
  INTO v_s2, v_grant, v_reason
  FROM public.start_voice_session(v_user2, v_ledger, 30, 120, 35, 'UTC');
  ASSERT v_s2 IS NOT NULL AND v_grant = 4 AND v_reason IS NULL, 'Expected monthly cap to clamp grant to 4m';

  SELECT session_id, limit_reason
  INTO v_s2, v_reason
  FROM public.start_voice_session(v_user2, v_ledger, 30, 120, 35, 'UTC');
  ASSERT v_s2 IS NULL AND v_reason = 'monthly_cap', 'Expected monthly_cap refusal';

  -- 4. Atomic Idempotency-Key + SHA-256 request-hash state machine
  v_res := public.reserve_agent_idempotency_key(v_actor, 'key-1', 'hash-aaa');
  ASSERT v_res->>'state' = 'reserved', 'Expected reserved';

  v_res := public.reserve_agent_idempotency_key(v_actor, 'key-1', 'hash-aaa');
  ASSERT v_res->>'state' = 'in_progress', 'Expected in_progress for concurrent retry';

  v_res := public.reserve_agent_idempotency_key(v_actor, 'key-1', 'hash-bbb');
  ASSERT v_res->>'state' = 'conflict', 'Expected conflict for different request hash';

  PERFORM public.complete_agent_idempotency_key(v_actor, 'key-1', '{"ok": true, "summary": "Deleted item"}'::jsonb);
  v_res := public.reserve_agent_idempotency_key(v_actor, 'key-1', 'hash-aaa');
  ASSERT v_res->>'state' = 'replay' AND (v_res->'result'->>'ok')::boolean = true, 'Expected replay with stored result';

  -- Mutated fallback prevents takeover
  v_res := public.reserve_agent_idempotency_key(v_actor, 'key-2', 'hash-ccc');
  ASSERT v_res->>'state' = 'reserved', 'Expected reserved for key-2';
  PERFORM public.mark_agent_idempotency_key_mutated(v_actor, 'key-2');
  v_res := public.reserve_agent_idempotency_key(v_actor, 'key-2', 'hash-ccc');
  ASSERT v_res->>'state' = 'mutated', 'Expected mutated state';

  -- Release allows retry
  v_res := public.reserve_agent_idempotency_key(v_actor, 'key-3', 'hash-ddd');
  PERFORM public.release_agent_idempotency_key(v_actor, 'key-3');
  v_res := public.reserve_agent_idempotency_key(v_actor, 'key-3', 'hash-ddd');
  ASSERT v_res->>'state' = 'reserved', 'Expected released key to be re-reservable';

  -- 5. A change and its history entry are saved together, once per Idempotency-Key
  INSERT INTO public.ledgers (title) VALUES ('Commit Audit') RETURNING id INTO v_ledger;
  INSERT INTO public.ledger_versions (ledger_id, version_number) VALUES (v_ledger, 1) RETURNING id INTO v_ver;

  SELECT ok, revision, change_id INTO v_ok, v_rev, v_change
  FROM public.commit_ledger_change(v_ledger, v_ver, 'save', 1, '{"groups": [{"name": "Zone A", "items": []}]}'::jsonb,
    v_actor, 'mcp', 'commit-1', 'Added Zone A', '{"kind": "add"}'::jsonb, '{"groups": []}'::jsonb);
  ASSERT v_ok AND v_rev = 2, 'Expected commit to bump revision to 2';
  ASSERT (SELECT revision_before = 1 AND revision_after = 2 AND kind = 'edit' AND change_number = 1
          FROM public.ledger_changes WHERE id = v_change), 'Expected commit to record its history entry';

  SELECT ok, code INTO v_ok, v_code
  FROM public.commit_ledger_change(v_ledger, v_ver, 'save', 2, '{"groups": []}'::jsonb,
    v_actor, 'mcp', 'commit-1', 'Retry', '{"kind": "add"}'::jsonb, '{"groups": []}'::jsonb);
  ASSERT NOT v_ok AND v_code = 'already_applied', 'Expected a used key to be refused';

  SELECT ok, code INTO v_ok, v_code
  FROM public.commit_ledger_change(v_ledger, v_ver, 'save', 1, '{"groups": []}'::jsonb,
    v_actor, 'mcp', 'commit-2', 'Stale', '{"kind": "add"}'::jsonb, '{"groups": []}'::jsonb);
  ASSERT NOT v_ok AND v_code = 'conflict', 'Expected a stale commit to be refused';

  -- An unknown source breaks the history entry, so the save must not survive either
  BEGIN
    PERFORM public.commit_ledger_change(v_ledger, v_ver, 'save', 2, '{"groups": []}'::jsonb,
      v_actor, 'unknown', 'commit-3', 'Broken history', '{"kind": "add"}'::jsonb, '{"groups": []}'::jsonb);
    ASSERT false, 'Expected the broken history entry to raise';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  ASSERT (SELECT revision FROM public.ledger_versions WHERE id = v_ver) = 2, 'Expected the save to roll back';
  ASSERT (SELECT count(*) FROM public.ledger_changes WHERE ledger_id = v_ledger) = 1, 'Expected one history entry';

  SELECT ok, change_id INTO v_ok, v_undo
  FROM public.commit_ledger_change(v_ledger, v_ver, 'save', 2, '{"groups": []}'::jsonb,
    v_actor, 'mcp', NULL, 'Undid', '{"kind": "undo"}'::jsonb, '{"groups": []}'::jsonb, v_change);
  ASSERT v_ok AND (SELECT undone_at IS NOT NULL AND undone_by_change_id = v_undo
                   FROM public.ledger_changes WHERE id = v_change), 'Expected undo to mark the original undone';

  SELECT ok, code INTO v_ok, v_code
  FROM public.commit_ledger_change(v_ledger, v_ver, 'save', 3, '{"groups": []}'::jsonb,
    v_actor, 'mcp', NULL, 'Undid again', '{"kind": "undo"}'::jsonb, '{"groups": []}'::jsonb, v_change);
  ASSERT NOT v_ok AND v_code = 'already_undone', 'Expected a second undo to be refused';

  RAISE NOTICE 'ALL POSTGRES CONTRACT ASSERTIONS PASSED';
END $$;
