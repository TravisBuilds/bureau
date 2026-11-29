-- Question Slack notify: DM the person when asked or escalated, and a daily stale nudge.
-- Date: 2026-11-29
--
-- 1. Notification timestamps on bureau.questions (dedupe: claim-then-send).
-- 2. answer_question accepts open and escalated (so a person can answer after escalate).
-- 3. ask_question fills target_user_id from the clone owner when it was omitted.
-- 4. Definer functions for the webhook/cron path (no user session). Ciphertext only through
--    slack_get_installation_for_workspace; decrypted in app code. EXECUTE granted only to bureau_app.
--
-- Never grants bureau_app USAGE on auth, role membership, or anything on oauth_tokens /
-- oauth_codes / oauth_device_codes / slack_bot_tokens. Does not touch PulseCheck objects.

SET search_path TO bureau, extensions;

-- ---------------------------------------------------------------------------
-- 1. Dedupe timestamps
-- ---------------------------------------------------------------------------
ALTER TABLE bureau.questions
  ADD COLUMN IF NOT EXISTS slack_asked_notified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS slack_escalated_notified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS slack_nudged_at TIMESTAMPTZ;

COMMENT ON COLUMN bureau.questions.slack_asked_notified_at IS 'When Bureau first Slack-DMed the target that this question was asked (NULL = never, or skipped because they were unlinked).';
COMMENT ON COLUMN bureau.questions.slack_escalated_notified_at IS 'When Bureau Slack-DMed the target that their AI escalated this question.';
COMMENT ON COLUMN bureau.questions.slack_nudged_at IS 'When Bureau last Slack-DMed a stale-question nudge for this row.';

CREATE INDEX IF NOT EXISTS idx_questions_slack_nudge
  ON bureau.questions (status, asked_at)
  WHERE status IN ('open', 'escalated');

-- ---------------------------------------------------------------------------
-- 2. People can answer escalated questions
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION bureau.answer_question(
  p_workspace_id UUID,
  p_owner_user_id UUID,
  p_question_id UUID,
  p_answer_text TEXT,
  p_answered_by_clone BOOLEAN DEFAULT TRUE
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM bureau.questions q
    JOIN bureau.digital_clones dc ON dc.id = q.target_clone_id
    WHERE q.id = p_question_id
      AND q.workspace_id = p_workspace_id
      AND dc.owner_user_id = p_owner_user_id
  ) THEN
    RAISE EXCEPTION 'Question not found or access denied';
  END IF;

  UPDATE bureau.questions
  SET
    answer_text = p_answer_text,
    answered_by_clone = p_answered_by_clone,
    status = 'answered',
    answered_at = NOW()
  WHERE id = p_question_id AND status IN ('open', 'escalated');

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION bureau.answer_question FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION bureau.answer_question TO bureau_app;

-- ---------------------------------------------------------------------------
-- 3. ask_question fills target_user_id from the clone owner
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION bureau.ask_question(
  p_workspace_id UUID,
  p_question_text TEXT,
  p_asker_user_id UUID DEFAULT NULL,
  p_asker_name TEXT DEFAULT NULL,
  p_asker_slack_user_id TEXT DEFAULT NULL,
  p_target_clone_id UUID DEFAULT NULL,
  p_target_user_id UUID DEFAULT NULL,
  p_source bureau.question_source DEFAULT 'web'
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
DECLARE
  v_question_id UUID;
  v_target_user_id UUID := p_target_user_id;
BEGIN
  IF p_target_clone_id IS NULL AND v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'Must specify either target_clone_id or target_user_id';
  END IF;

  IF p_target_clone_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM bureau.digital_clones
      WHERE id = p_target_clone_id AND workspace_id = p_workspace_id
    ) THEN
      RAISE EXCEPTION 'Clone not found in this workspace';
    END IF;
    IF v_target_user_id IS NULL THEN
      SELECT owner_user_id INTO v_target_user_id
      FROM bureau.digital_clones
      WHERE id = p_target_clone_id AND workspace_id = p_workspace_id;
    END IF;
  END IF;

  INSERT INTO bureau.questions (
    workspace_id, asker_user_id, asker_name, asker_slack_user_id,
    target_clone_id, target_user_id, source, question_text
  ) VALUES (
    p_workspace_id, p_asker_user_id, p_asker_name, p_asker_slack_user_id,
    p_target_clone_id, v_target_user_id, p_source, p_question_text
  )
  RETURNING id INTO v_question_id;

  RETURN v_question_id;
END;
$$;

REVOKE ALL ON FUNCTION bureau.ask_question FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION bureau.ask_question TO bureau_app;

-- ---------------------------------------------------------------------------
-- 4. Definer helpers (ciphertexts only here; no policies/grants on slack_bot_tokens)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION bureau.slack_get_installation_for_workspace(p_workspace_id UUID)
RETURNS TABLE (team_id TEXT, workspace_id UUID, status TEXT, bot_user_id TEXT, team_name TEXT, encrypted_bot_token TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
  SELECT i.team_id, i.workspace_id, i.status, i.bot_user_id, i.team_name,
         CASE WHEN i.status = 'active' THEN t.encrypted_bot_token END
    FROM bureau.slack_installations i
    LEFT JOIN bureau.slack_bot_tokens t ON t.team_id = i.team_id
   WHERE i.workspace_id = p_workspace_id AND i.status = 'active'
   ORDER BY i.updated_at DESC
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION bureau.slack_user_id_for_member(p_workspace_id UUID, p_user_id UUID)
RETURNS TABLE (slack_team_id TEXT, slack_user_id TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
  SELECT l.slack_team_id, l.slack_user_id
    FROM bureau.slack_user_links l
    JOIN bureau.slack_installations i
      ON i.workspace_id = l.workspace_id AND i.team_id = l.slack_team_id AND i.status = 'active'
    JOIN bureau.workspace_members wm
      ON wm.workspace_id = l.workspace_id AND wm.user_id = l.member_user_id AND wm.removed_at IS NULL
   WHERE l.workspace_id = p_workspace_id
     AND l.member_user_id = p_user_id
     AND l.linked_how IS NOT NULL
   ORDER BY l.updated_at DESC
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION bureau.question_for_slack_notify(p_question_id UUID)
RETURNS TABLE (
  id UUID,
  workspace_id UUID,
  question_text TEXT,
  asker_name TEXT,
  asker_user_id UUID,
  target_user_id UUID,
  clone_owner_user_id UUID,
  status TEXT,
  escalation_reason TEXT,
  asked_at TIMESTAMPTZ,
  escalated_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
  SELECT q.id, q.workspace_id, q.question_text,
         COALESCE(q.asker_name, wm.email),
         q.asker_user_id,
         q.target_user_id,
         dc.owner_user_id,
         q.status::text,
         q.escalation_reason,
         q.asked_at,
         q.escalated_at
    FROM bureau.questions q
    LEFT JOIN bureau.digital_clones dc ON dc.id = q.target_clone_id
    LEFT JOIN bureau.workspace_members wm
      ON wm.workspace_id = q.workspace_id AND wm.user_id = q.asker_user_id AND wm.removed_at IS NULL
   WHERE q.id = p_question_id
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION bureau.claim_question_slack_notice(p_question_id UUID, p_kind TEXT)
RETURNS TABLE (
  id UUID,
  workspace_id UUID,
  question_text TEXT,
  asker_name TEXT,
  asker_user_id UUID,
  target_user_id UUID,
  clone_owner_user_id UUID,
  status TEXT,
  escalation_reason TEXT,
  asked_at TIMESTAMPTZ,
  escalated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
BEGIN
  IF p_kind = 'asked' THEN
    UPDATE bureau.questions
       SET slack_asked_notified_at = NOW()
     WHERE bureau.questions.id = p_question_id
       AND bureau.questions.slack_asked_notified_at IS NULL
       AND bureau.questions.status = 'open';
  ELSIF p_kind = 'escalated' THEN
    UPDATE bureau.questions
       SET slack_escalated_notified_at = NOW()
     WHERE bureau.questions.id = p_question_id
       AND bureau.questions.slack_escalated_notified_at IS NULL
       AND bureau.questions.status = 'escalated';
  ELSIF p_kind = 'nudge' THEN
    UPDATE bureau.questions
       SET slack_nudged_at = NOW()
     WHERE bureau.questions.id = p_question_id
       AND bureau.questions.status IN ('open', 'escalated')
       AND (bureau.questions.slack_nudged_at IS NULL OR bureau.questions.slack_nudged_at < NOW() - INTERVAL '24 hours')
       AND (
         (bureau.questions.status = 'open' AND bureau.questions.asked_at < NOW() - INTERVAL '24 hours')
         OR (bureau.questions.status = 'escalated' AND bureau.questions.escalated_at < NOW() - INTERVAL '24 hours')
       );
  ELSE
    RAISE EXCEPTION 'invalid notice kind';
  END IF;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT * FROM bureau.question_for_slack_notify(p_question_id);
END;
$$;

CREATE OR REPLACE FUNCTION bureau.list_questions_due_slack_nudge()
RETURNS TABLE (id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
  SELECT q.id
    FROM bureau.questions q
    JOIN bureau.digital_clones dc ON dc.id = q.target_clone_id
   WHERE q.status IN ('open', 'escalated')
     AND (q.slack_nudged_at IS NULL OR q.slack_nudged_at < NOW() - INTERVAL '24 hours')
     AND (
       (q.status = 'open' AND q.asked_at < NOW() - INTERVAL '24 hours')
       OR (q.status = 'escalated' AND q.escalated_at < NOW() - INTERVAL '24 hours')
     )
     AND (q.asker_user_id IS NULL OR q.asker_user_id IS DISTINCT FROM COALESCE(q.target_user_id, dc.owner_user_id))
   ORDER BY q.asked_at
   LIMIT 200;
$$;

DO $$
DECLARE f TEXT;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bureau.slack_get_installation_for_workspace(uuid)',
    'bureau.slack_user_id_for_member(uuid, uuid)',
    'bureau.question_for_slack_notify(uuid)',
    'bureau.claim_question_slack_notice(uuid, text)',
    'bureau.list_questions_due_slack_nudge()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f); END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bureau_app', f);
  END LOOP;
END $$;

COMMENT ON FUNCTION bureau.slack_get_installation_for_workspace IS 'Active Slack install + token ciphertext for a Bureau workspace (decrypted in app code only).';
COMMENT ON FUNCTION bureau.slack_user_id_for_member IS 'Slack user id for a linked Bureau member in the workspace''s active Slack team.';
COMMENT ON FUNCTION bureau.question_for_slack_notify IS 'Question fields needed to build a Slack DM (no tokens).';
COMMENT ON FUNCTION bureau.claim_question_slack_notice IS 'Atomically claim an asked/escalated/nudge Slack notice so it is sent at most once (nudge: once per 24h).';
COMMENT ON FUNCTION bureau.list_questions_due_slack_nudge IS 'Open or escalated questions older than 24h that are due a Slack nudge (excludes self-asks).';
