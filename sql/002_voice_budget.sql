-- Per-user realtime voice minute budget with advisory-lock daily & monthly caps,
-- deferred refunds, and server-confirmed hang-up settlement.
--
-- Formally verified in formal/voice-budget/VoiceBudget.tla.

BEGIN;

CREATE TABLE IF NOT EXISTS public.voice_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  ledger_id UUID REFERENCES public.ledgers(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  minutes INTEGER NOT NULL CHECK (minutes >= 0),
  granted_minutes INTEGER NOT NULL DEFAULT 0 CHECK (granted_minutes >= 0),
  call_id TEXT UNIQUE,
  hangup_claimed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_voice_sessions_user_started
  ON public.voice_sessions (user_id, started_at DESC);

-- Reserves up to p_max_minutes within both the user's daily cap and optional
-- monthly cap (computed in p_timezone, default UTC).
--
-- Deferred refund invariant: a session counts its full granted_minutes until
-- started_at + granted_minutes has elapsed, unless the server explicitly
-- confirmed an upstream hang-up (settle_voice_session) or released an unminted
-- reservation (end_voice_session with p_release = true).
--
-- The transaction-scoped advisory lock serialises concurrent starts and settles
-- for the same user.
CREATE OR REPLACE FUNCTION public.start_voice_session(
  p_user_id UUID,
  p_ledger_id UUID,
  p_max_minutes INTEGER,
  p_daily_cap INTEGER,
  p_monthly_cap INTEGER DEFAULT NULL,
  p_timezone TEXT DEFAULT 'UTC'
)
RETURNS TABLE (
  session_id UUID,
  granted_minutes INTEGER,
  used_daily_minutes INTEGER,
  used_monthly_minutes INTEGER,
  limit_reason TEXT
)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_day_start TIMESTAMPTZ :=
    date_trunc('day', now() AT TIME ZONE p_timezone) AT TIME ZONE p_timezone;
  v_month_start TIMESTAMPTZ :=
    date_trunc('month', now() AT TIME ZONE p_timezone) AT TIME ZONE p_timezone;
  v_used_day INTEGER;
  v_used_month INTEGER;
  v_remaining_day INTEGER;
  v_remaining_month INTEGER;
  v_grant INTEGER;
  v_id UUID;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('voice_sessions:' || p_user_id::text));

  SELECT COALESCE(SUM(
    CASE
      WHEN now() < s.started_at + make_interval(mins => s.granted_minutes) THEN s.granted_minutes
      ELSE s.minutes
    END
  ), 0)::INTEGER INTO v_used_day
  FROM public.voice_sessions s
  WHERE s.user_id = p_user_id AND s.started_at >= v_day_start;

  SELECT COALESCE(SUM(
    CASE
      WHEN now() < s.started_at + make_interval(mins => s.granted_minutes) THEN s.granted_minutes
      ELSE s.minutes
    END
  ), 0)::INTEGER INTO v_used_month
  FROM public.voice_sessions s
  WHERE s.user_id = p_user_id AND s.started_at >= v_month_start;

  v_remaining_day := p_daily_cap - v_used_day;
  IF v_remaining_day < 1 THEN
    RETURN QUERY SELECT NULL::UUID, 0, v_used_day, v_used_month, 'daily_cap'::TEXT;
    RETURN;
  END IF;

  IF p_monthly_cap IS NOT NULL THEN
    v_remaining_month := p_monthly_cap - v_used_month;
    IF v_remaining_month < 1 THEN
      RETURN QUERY SELECT NULL::UUID, 0, v_used_day, v_used_month, 'monthly_cap'::TEXT;
      RETURN;
    END IF;
    v_grant := LEAST(p_max_minutes, v_remaining_day, v_remaining_month);
  ELSE
    v_grant := LEAST(p_max_minutes, v_remaining_day);
  END IF;

  INSERT INTO public.voice_sessions (user_id, ledger_id, minutes, granted_minutes)
  VALUES (p_user_id, p_ledger_id, v_grant, v_grant)
  RETURNING id INTO v_id;

  RETURN QUERY SELECT v_id, v_grant, v_used_day, v_used_month, NULL::TEXT;
END;
$$;

-- Ends a session once. p_release = true frees the entire reservation immediately
-- (used only when the upstream client secret was never issued). Otherwise
-- `minutes` is trimmed to elapsed whole minutes (at least 1, at most reserved),
-- while `granted_minutes` stays intact until the window passes or settle runs.
CREATE OR REPLACE FUNCTION public.end_voice_session(
  p_session_id UUID,
  p_user_id UUID,
  p_release BOOLEAN DEFAULT false
)
RETURNS VOID
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.voice_sessions
  SET ended_at = now(),
      minutes = CASE
        WHEN p_release THEN 0
        ELSE LEAST(minutes, GREATEST(1, CEIL(EXTRACT(EPOCH FROM now() - started_at) / 60)::INTEGER))
      END,
      granted_minutes = CASE WHEN p_release THEN 0 ELSE granted_minutes END
  WHERE id = p_session_id AND user_id = p_user_id AND ended_at IS NULL;
$$;

-- Records the session's upstream realtime call_id once, while live.
CREATE OR REPLACE FUNCTION public.register_voice_call(
  p_session_id UUID,
  p_user_id UUID,
  p_call_id TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  UPDATE public.voice_sessions
  SET call_id = p_call_id
  WHERE id = p_session_id AND user_id = p_user_id
    AND call_id IS NULL AND ended_at IS NULL AND granted_minutes > 0;
  RETURN FOUND;
EXCEPTION WHEN unique_violation THEN
  RETURN false;
END;
$$;

-- Claims the session's single hang-up attempt and returns its call_id, or NULL
-- when no call_id was registered or the attempt was already claimed.
CREATE OR REPLACE FUNCTION public.claim_voice_hangup(
  p_session_id UUID,
  p_user_id UUID
)
RETURNS TEXT
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.voice_sessions
  SET hangup_claimed_at = now()
  WHERE id = p_session_id AND user_id = p_user_id
    AND call_id IS NOT NULL AND hangup_claimed_at IS NULL
  RETURNING call_id;
$$;

-- After an upstream-confirmed hang-up: trims both `minutes` and `granted_minutes`
-- to the elapsed whole minutes, immediately freeing unused budget.
CREATE OR REPLACE FUNCTION public.settle_voice_session(
  p_session_id UUID,
  p_user_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('voice_sessions:' || p_user_id::text));
  UPDATE public.voice_sessions s
  SET ended_at = COALESCE(s.ended_at, now()),
      minutes = LEAST(s.minutes, GREATEST(1, CEIL(EXTRACT(EPOCH FROM COALESCE(s.ended_at, now()) - s.started_at) / 60)::INTEGER)),
      granted_minutes = LEAST(s.minutes, GREATEST(1, CEIL(EXTRACT(EPOCH FROM COALESCE(s.ended_at, now()) - s.started_at) / 60)::INTEGER))
  WHERE s.id = p_session_id AND s.user_id = p_user_id
    AND s.hangup_claimed_at IS NOT NULL AND s.granted_minutes > 0;
END;
$$;

COMMIT;
