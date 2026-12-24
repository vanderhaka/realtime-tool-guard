-- Minimal domain-neutral line-item ledger with optimistic-concurrency versions
-- and a reversible agent changelog.

BEGIN;

CREATE TABLE IF NOT EXISTS public.ledgers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ledger_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ledger_id UUID NOT NULL REFERENCES public.ledgers(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  label TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  is_published BOOLEAN NOT NULL DEFAULT false,
  data JSONB NOT NULL DEFAULT '{"groups": []}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ledger_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_ledger_versions_ledger
  ON public.ledger_versions (ledger_id, version_number DESC);

CREATE TABLE IF NOT EXISTS public.ledger_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ledger_id UUID NOT NULL REFERENCES public.ledgers(id) ON DELETE CASCADE,
  version_id UUID REFERENCES public.ledger_versions(id) ON DELETE SET NULL,
  change_number INTEGER NOT NULL CHECK (change_number >= 1),
  actor_id UUID NOT NULL,
  source TEXT NOT NULL DEFAULT 'agent' CHECK (source IN ('voice', 'mcp', 'agent')),
  kind TEXT NOT NULL CHECK (kind IN ('edit', 'action')),
  summary TEXT NOT NULL,
  command JSONB NOT NULL,
  revision_before INTEGER,
  revision_after INTEGER,
  before_data JSONB,
  undone_at TIMESTAMPTZ,
  undone_by_change_id UUID REFERENCES public.ledger_changes(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ledger_id, change_number)
);

CREATE INDEX IF NOT EXISTS idx_ledger_changes_ledger_created
  ON public.ledger_changes (ledger_id, created_at DESC);

-- The Idempotency-Key that produced a change. Each key can land one change per actor, ever,
-- so a retry cannot apply a saved change again whatever happened to its reservation.
ALTER TABLE public.ledger_changes ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_changes_idempotency_key
  ON public.ledger_changes (actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Optimistic-concurrency save or publish for a ledger version. Writes no history entry:
-- agent changes go through commit_ledger_change.
CREATE OR REPLACE FUNCTION public.mutate_ledger_version(
  p_ledger_id UUID,
  p_version_id UUID,
  p_operation TEXT,
  p_expected_revision INTEGER,
  p_data JSONB DEFAULT NULL
)
RETURNS TABLE (ok BOOLEAN, code TEXT, message TEXT, revision INTEGER)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_row public.ledger_versions;
BEGIN
  SELECT * INTO v_row
  FROM public.ledger_versions
  WHERE id = p_version_id AND ledger_id = p_ledger_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'not_found'::TEXT, 'Ledger version not found'::TEXT, NULL::INTEGER;
    RETURN;
  END IF;

  IF v_row.is_published THEN
    RETURN QUERY SELECT false, 'published'::TEXT, 'Version is published and locked'::TEXT, v_row.revision;
    RETURN;
  END IF;

  IF v_row.revision <> p_expected_revision THEN
    RETURN QUERY SELECT false, 'conflict'::TEXT, 'Version revision changed concurrently'::TEXT, v_row.revision;
    RETURN;
  END IF;

  IF p_operation = 'save' THEN
    UPDATE public.ledger_versions
    SET data = p_data, revision = v_row.revision + 1, updated_at = now()
    WHERE id = p_version_id;
    RETURN QUERY SELECT true, 'ok'::TEXT, 'Saved'::TEXT, v_row.revision + 1;
    RETURN;
  ELSIF p_operation = 'publish' THEN
    UPDATE public.ledger_versions
    SET is_published = true, revision = v_row.revision + 1, updated_at = now()
    WHERE id = p_version_id;
    UPDATE public.ledgers
    SET status = 'published', updated_at = now()
    WHERE id = p_ledger_id;
    RETURN QUERY SELECT true, 'ok'::TEXT, 'Published'::TEXT, v_row.revision + 1;
    RETURN;
  END IF;

  RETURN QUERY SELECT false, 'validation'::TEXT, 'Unsupported operation'::TEXT, v_row.revision;
END;
$$;

-- Saves or publishes a version, records its history entry, and (for an undo) marks the
-- original change undone, all in one transaction. If any part fails, none of it happens.
CREATE OR REPLACE FUNCTION public.commit_ledger_change(
  p_ledger_id UUID,
  p_version_id UUID,
  p_operation TEXT,
  p_expected_revision INTEGER,
  p_data JSONB,
  p_actor_id UUID,
  p_source TEXT,
  p_idempotency_key TEXT,
  p_summary TEXT,
  p_command JSONB,
  p_before_data JSONB DEFAULT NULL,
  p_undoes_change_id UUID DEFAULT NULL
)
RETURNS TABLE (ok BOOLEAN, code TEXT, message TEXT, revision INTEGER, change_id UUID)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_saved RECORD;
  v_change_id UUID;
BEGIN
  -- One commit at a time per ledger keeps change numbers unique and makes the checks below hold.
  PERFORM 1 FROM public.ledgers WHERE id = p_ledger_id FOR NO KEY UPDATE;

  IF p_idempotency_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.ledger_changes c
    WHERE c.actor_id = p_actor_id AND c.idempotency_key = p_idempotency_key
  ) THEN
    RETURN QUERY SELECT false, 'already_applied'::TEXT, 'This Idempotency-Key already changed the ledger'::TEXT,
      NULL::INTEGER, NULL::UUID;
    RETURN;
  END IF;

  IF p_undoes_change_id IS NOT NULL THEN
    PERFORM 1 FROM public.ledger_changes c
    WHERE c.id = p_undoes_change_id AND c.undone_at IS NULL AND c.undone_by_change_id IS NULL
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN QUERY SELECT false, 'already_undone'::TEXT, 'Change was already undone'::TEXT,
        NULL::INTEGER, NULL::UUID;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO v_saved
  FROM public.mutate_ledger_version(p_ledger_id, p_version_id, p_operation, p_expected_revision, p_data);
  IF NOT v_saved.ok THEN
    RETURN QUERY SELECT false, v_saved.code, v_saved.message, v_saved.revision, NULL::UUID;
    RETURN;
  END IF;

  INSERT INTO public.ledger_changes
    (ledger_id, version_id, change_number, actor_id, source, kind, summary, command,
     revision_before, revision_after, before_data, idempotency_key)
  VALUES (
    p_ledger_id,
    p_version_id,
    (SELECT COALESCE(MAX(c.change_number), 0) + 1 FROM public.ledger_changes c WHERE c.ledger_id = p_ledger_id),
    p_actor_id,
    p_source,
    CASE p_operation WHEN 'publish' THEN 'action' ELSE 'edit' END,
    p_summary,
    p_command,
    CASE p_operation WHEN 'publish' THEN NULL ELSE p_expected_revision END,
    CASE p_operation WHEN 'publish' THEN NULL ELSE v_saved.revision END,
    p_before_data,
    p_idempotency_key
  )
  RETURNING id INTO v_change_id;

  IF p_undoes_change_id IS NOT NULL THEN
    UPDATE public.ledger_changes c
    SET undone_at = now(), undone_by_change_id = v_change_id
    WHERE c.id = p_undoes_change_id;
  END IF;

  RETURN QUERY SELECT true, 'ok'::TEXT, v_saved.message, v_saved.revision, v_change_id;
END;
$$;

-- The three undo functions below are kept only for library versions that predate
-- commit_ledger_change, so the SQL can be applied before the code is upgraded.

-- Atomically claims a change row for undo so two concurrent undos cannot both apply.
CREATE OR REPLACE FUNCTION public.claim_ledger_undo(p_change_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  UPDATE public.ledger_changes
  SET undone_at = now()
  WHERE id = p_change_id AND undone_at IS NULL;
  RETURN FOUND;
END;
$$;

-- Releases an undo claim if the undo failed or was refused (e.g. stale state).
CREATE OR REPLACE FUNCTION public.release_ledger_undo(p_change_id UUID)
RETURNS VOID
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.ledger_changes
  SET undone_at = NULL
  WHERE id = p_change_id AND undone_by_change_id IS NULL;
$$;

-- Links the original change to the compensating undo change row.
CREATE OR REPLACE FUNCTION public.link_ledger_undo(p_original_id UUID, p_undo_id UUID)
RETURNS VOID
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.ledger_changes
  SET undone_by_change_id = p_undo_id
  WHERE id = p_original_id;
$$;

COMMIT;
