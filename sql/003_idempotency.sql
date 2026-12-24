-- Atomic Idempotency-Key + SHA-256 request-hash reservation for agent mutations.
--
-- Reserves the key BEFORE any target resolution or mutation runs:
--   - First caller gets state = 'reserved'.
--   - Concurrent retry with the same key & hash gets state = 'in_progress'.
--   - Retry after completion gets state = 'replay' with the stored JSON result
--     (even if the mutated entity no longer exists, e.g. a retried delete).
--   - Retry with the same key and a DIFFERENT request hash gets state = 'conflict'.
--   - A pending reservation older than 2 minutes (crashed worker) can be taken over.
--     If the crashed worker had already saved its change, commit_ledger_change
--     (sql/001_ledger.sql) refuses to apply that key again.
--   - A call that mutated state but failed to store its result is marked 'mutated'
--     so retries never take it over and double-apply.

BEGIN;

CREATE TABLE IF NOT EXISTS public.agent_idempotency_keys (
  actor_id UUID NOT NULL,
  key TEXT NOT NULL CHECK (char_length(key) BETWEEN 1 AND 200),
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'mutated', 'done')),
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, key)
);

CREATE OR REPLACE FUNCTION public.reserve_agent_idempotency_key(
  p_actor_id UUID,
  p_key TEXT,
  p_request_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_row public.agent_idempotency_keys;
BEGIN
  INSERT INTO public.agent_idempotency_keys (actor_id, key, request_hash, status)
  VALUES (p_actor_id, p_key, p_request_hash, 'pending')
  ON CONFLICT (actor_id, key) DO NOTHING;

  IF FOUND THEN
    -- Bounded cleanup of keys old enough that no client still retries them.
    DELETE FROM public.agent_idempotency_keys
    WHERE ctid IN (
      SELECT ctid FROM public.agent_idempotency_keys
      WHERE created_at < now() - interval '1 day'
      LIMIT 100
    );
    RETURN jsonb_build_object('state', 'reserved');
  END IF;

  SELECT * INTO v_row
  FROM public.agent_idempotency_keys
  WHERE actor_id = p_actor_id AND key = p_key
  FOR UPDATE;

  IF v_row.request_hash <> p_request_hash THEN
    RETURN jsonb_build_object('state', 'conflict');
  END IF;
  IF v_row.status = 'done' THEN
    RETURN jsonb_build_object('state', 'replay', 'result', v_row.result);
  END IF;
  IF v_row.status = 'mutated' THEN
    RETURN jsonb_build_object('state', 'mutated');
  END IF;
  IF v_row.created_at > now() - interval '2 minutes' THEN
    RETURN jsonb_build_object('state', 'in_progress');
  END IF;

  UPDATE public.agent_idempotency_keys
  SET created_at = now()
  WHERE actor_id = p_actor_id AND key = p_key;

  RETURN jsonb_build_object('state', 'reserved');
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_agent_idempotency_key(
  p_actor_id UUID,
  p_key TEXT,
  p_result JSONB
)
RETURNS VOID
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.agent_idempotency_keys
  SET status = 'done', result = p_result
  WHERE actor_id = p_actor_id AND key = p_key AND status = 'pending';
$$;

-- Status-only fallback when storing the full result fails after a mutation landed.
CREATE OR REPLACE FUNCTION public.mark_agent_idempotency_key_mutated(
  p_actor_id UUID,
  p_key TEXT
)
RETURNS VOID
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.agent_idempotency_keys
  SET status = 'mutated'
  WHERE actor_id = p_actor_id AND key = p_key AND status = 'pending';
$$;

-- Releases a pending reservation when the mutation failed or was refused before writing.
CREATE OR REPLACE FUNCTION public.release_agent_idempotency_key(
  p_actor_id UUID,
  p_key TEXT
)
RETURNS VOID
LANGUAGE sql
SET search_path = public
AS $$
  DELETE FROM public.agent_idempotency_keys
  WHERE actor_id = p_actor_id AND key = p_key AND status = 'pending';
$$;

COMMIT;
