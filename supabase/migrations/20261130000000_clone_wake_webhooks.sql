-- Opt-in clone wake-up webhooks (BUR-31)
-- Date: 2026-11-30
--
-- 1. Claim/delivered timestamps on bureau.questions.
-- 2. bureau.clone_wake_webhooks: per-clone URL + sender key, AES-256-GCM ciphertext
--    made in app code. RLS on, NO policies, NO grants to bureau_app (explicit revoke
--    because default privileges would otherwise grant SELECT/INSERT/UPDATE/DELETE).
-- 3. bureau.clone_wake_events: append-only audit (no secrets). INSERT via definer only.
-- 4. Definer functions for owner register/status/remove and the background sender path.
--
-- Never grants bureau_app USAGE on auth, role membership, or anything on oauth_tokens /
-- oauth_codes / oauth_device_codes / slack_bot_tokens. Does not touch PulseCheck objects.

SET search_path TO bureau, extensions;

-- ---------------------------------------------------------------------------
-- 1. Claim-then-send timestamps (failed wakes stay retryable until delivered)
-- ---------------------------------------------------------------------------
ALTER TABLE bureau.questions
  ADD COLUMN IF NOT EXISTS wake_asked_claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS wake_asked_delivered_at TIMESTAMPTZ;

COMMENT ON COLUMN bureau.questions.wake_asked_claimed_at IS 'When a worker last claimed the opt-in clone wake for this question. NULL = never claimed.';
COMMENT ON COLUMN bureau.questions.wake_asked_delivered_at IS 'When Bureau got HTTP 200 from the clone wake webhook. NULL = not delivered (retryable).';

CREATE INDEX IF NOT EXISTS idx_questions_wake_retry
  ON bureau.questions (asked_at)
  WHERE status = 'open' AND wake_asked_delivered_at IS NULL;

-- ---------------------------------------------------------------------------
-- 2. Encrypted webhook URL + sender key (definer-only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bureau.clone_wake_webhooks (
  clone_id UUID PRIMARY KEY REFERENCES bureau.digital_clones(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES bureau.workspaces(id) ON DELETE CASCADE,
  url_host TEXT NOT NULL CHECK (url_host = 'api2.cursor.sh'),
  encrypted_url TEXT NOT NULL CHECK (encrypted_url ~ '^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$'),
  encrypted_sender_key TEXT NOT NULL CHECK (encrypted_sender_key ~ '^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_tested_at TIMESTAMPTZ,
  last_delivered_at TIMESTAMPTZ,
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 200)
);

COMMENT ON TABLE bureau.clone_wake_webhooks IS 'Per-clone Grok Bot wake webhook. URL and sender key are AES-256-GCM ciphertext (encrypted in app code). No direct access for bureau_app: definer functions only.';

ALTER TABLE bureau.clone_wake_webhooks ENABLE ROW LEVEL SECURITY;
-- Deliberately no policies: with RLS on and no grants, nobody but the table owner can read it.
REVOKE ALL ON bureau.clone_wake_webhooks FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON bureau.clone_wake_webhooks FROM anon'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON bureau.clone_wake_webhooks FROM authenticated'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bureau_app') THEN EXECUTE 'REVOKE ALL ON bureau.clone_wake_webhooks FROM bureau_app'; END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Append-only audit (no secrets, no raw URL, no question text)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bureau.clone_wake_events (
  id UUID PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  workspace_id UUID NOT NULL REFERENCES bureau.workspaces(id) ON DELETE CASCADE,
  clone_id UUID NOT NULL REFERENCES bureau.digital_clones(id) ON DELETE CASCADE,
  question_id UUID REFERENCES bureau.questions(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('asked', 'test', 'retry')),
  outcome TEXT NOT NULL CHECK (outcome IN ('sent', 'skipped', 'claimed_elsewhere', 'failed')),
  http_status INTEGER CHECK (http_status IS NULL OR (http_status >= 100 AND http_status < 600)),
  error_class TEXT CHECK (error_class IS NULL OR length(error_class) <= 80),
  url_host TEXT CHECK (url_host IS NULL OR length(url_host) <= 253),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR (duration_ms >= 0 AND duration_ms < 120000)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '90 days')
);

CREATE INDEX IF NOT EXISTS idx_clone_wake_events_ws ON bureau.clone_wake_events (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_clone_wake_events_expiry ON bureau.clone_wake_events (expires_at);

COMMENT ON TABLE bureau.clone_wake_events IS 'Audit trail for clone wake webhook deliveries and tests. No secrets, no raw URL, no question body.';

ALTER TABLE bureau.clone_wake_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY clone_wake_events_select ON bureau.clone_wake_events
  FOR SELECT
  USING (
    bureau.is_workspace_leader(workspace_id)
    OR EXISTS (
      SELECT 1 FROM bureau.digital_clones dc
      WHERE dc.id = clone_id
        AND dc.workspace_id = clone_wake_events.workspace_id
        AND dc.owner_user_id = auth.uid()
    )
  );

REVOKE ALL ON bureau.clone_wake_events FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON bureau.clone_wake_events FROM anon'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON bureau.clone_wake_events FROM authenticated'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bureau_app') THEN
    EXECUTE 'REVOKE ALL ON bureau.clone_wake_events FROM bureau_app';
    EXECUTE 'GRANT SELECT ON bureau.clone_wake_events TO bureau_app';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Definer functions
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION bureau.clone_wake_upsert(
  p_workspace_id UUID,
  p_clone_id UUID,
  p_owner_user_id UUID,
  p_url_host TEXT,
  p_encrypted_url TEXT,
  p_encrypted_sender_key TEXT
) RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
BEGIN
  IF p_url_host IS DISTINCT FROM 'api2.cursor.sh' THEN
    RAISE EXCEPTION 'WAKE_HOST_NOT_ALLOWED';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM bureau.digital_clones dc
      JOIN bureau.workspace_members wm
        ON wm.workspace_id = dc.workspace_id AND wm.user_id = dc.owner_user_id AND wm.removed_at IS NULL
     WHERE dc.id = p_clone_id
       AND dc.workspace_id = p_workspace_id
       AND dc.owner_user_id = p_owner_user_id
  ) THEN
    RAISE EXCEPTION 'CLONE_NOT_OWNED';
  END IF;

  INSERT INTO bureau.clone_wake_webhooks (
    clone_id, workspace_id, url_host, encrypted_url, encrypted_sender_key, status, created_by, updated_at, last_error
  ) VALUES (
    p_clone_id, p_workspace_id, p_url_host, p_encrypted_url, p_encrypted_sender_key, 'active', p_owner_user_id, NOW(), NULL
  )
  ON CONFLICT (clone_id) DO UPDATE SET
    workspace_id = EXCLUDED.workspace_id,
    url_host = EXCLUDED.url_host,
    encrypted_url = EXCLUDED.encrypted_url,
    encrypted_sender_key = EXCLUDED.encrypted_sender_key,
    status = 'active',
    updated_at = NOW(),
    last_error = NULL;

  RETURN 'ok';
END;
$$;

CREATE OR REPLACE FUNCTION bureau.clone_wake_remove(
  p_workspace_id UUID,
  p_clone_id UUID,
  p_owner_user_id UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM bureau.digital_clones
     WHERE id = p_clone_id AND workspace_id = p_workspace_id AND owner_user_id = p_owner_user_id
  ) THEN
    RAISE EXCEPTION 'CLONE_NOT_OWNED';
  END IF;

  DELETE FROM bureau.clone_wake_webhooks
   WHERE clone_id = p_clone_id AND workspace_id = p_workspace_id;
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION bureau.clone_wake_list_for_owner(
  p_workspace_id UUID,
  p_owner_user_id UUID
) RETURNS TABLE (
  clone_id UUID,
  display_name TEXT,
  handle TEXT,
  has_webhook BOOLEAN,
  status TEXT,
  url_host TEXT,
  last_tested_at TIMESTAMPTZ,
  last_delivered_at TIMESTAMPTZ,
  last_error TEXT,
  updated_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
  SELECT dc.id,
         dc.display_name,
         dc.handle,
         (w.clone_id IS NOT NULL) AS has_webhook,
         w.status,
         w.url_host,
         w.last_tested_at,
         w.last_delivered_at,
         w.last_error,
         w.updated_at
    FROM bureau.digital_clones dc
    JOIN bureau.workspace_members wm
      ON wm.workspace_id = dc.workspace_id AND wm.user_id = dc.owner_user_id AND wm.removed_at IS NULL
    LEFT JOIN bureau.clone_wake_webhooks w ON w.clone_id = dc.id
   WHERE dc.workspace_id = p_workspace_id
     AND dc.owner_user_id = p_owner_user_id
   ORDER BY dc.display_name;
$$;

CREATE OR REPLACE FUNCTION bureau.clone_wake_get_for_clone(p_clone_id UUID)
RETURNS TABLE (
  clone_id UUID,
  workspace_id UUID,
  url_host TEXT,
  encrypted_url TEXT,
  encrypted_sender_key TEXT,
  status TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
  SELECT w.clone_id, w.workspace_id, w.url_host, w.encrypted_url, w.encrypted_sender_key, w.status
    FROM bureau.clone_wake_webhooks w
   WHERE w.clone_id = p_clone_id AND w.status = 'active'
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION bureau.clone_wake_get_for_question(p_question_id UUID)
RETURNS TABLE (
  question_id UUID,
  clone_id UUID,
  workspace_id UUID,
  url_host TEXT,
  encrypted_url TEXT,
  encrypted_sender_key TEXT,
  status TEXT,
  question_status TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
  SELECT q.id, w.clone_id, w.workspace_id, w.url_host, w.encrypted_url, w.encrypted_sender_key, w.status, q.status::text
    FROM bureau.questions q
    JOIN bureau.clone_wake_webhooks w
      ON w.clone_id = q.target_clone_id AND w.workspace_id = q.workspace_id AND w.status = 'active'
   WHERE q.id = p_question_id
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION bureau.claim_question_wake(p_question_id UUID)
RETURNS TABLE (
  id UUID,
  workspace_id UUID,
  target_clone_id UUID,
  status TEXT,
  asked_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
BEGIN
  UPDATE bureau.questions
     SET wake_asked_claimed_at = NOW()
   WHERE bureau.questions.id = p_question_id
     AND bureau.questions.status = 'open'
     AND bureau.questions.target_clone_id IS NOT NULL
     AND bureau.questions.wake_asked_delivered_at IS NULL
     AND (
       bureau.questions.wake_asked_claimed_at IS NULL
       OR bureau.questions.wake_asked_claimed_at < NOW() - INTERVAL '60 seconds'
     );

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT q.id, q.workspace_id, q.target_clone_id, q.status::text, q.asked_at
    FROM bureau.questions q
   WHERE q.id = p_question_id;
END;
$$;

CREATE OR REPLACE FUNCTION bureau.mark_question_wake_delivered(p_question_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
BEGIN
  UPDATE bureau.questions
     SET wake_asked_delivered_at = NOW()
   WHERE bureau.questions.id = p_question_id
     AND bureau.questions.wake_asked_delivered_at IS NULL;
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION bureau.list_questions_due_clone_wake()
RETURNS TABLE (id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
  SELECT q.id
    FROM bureau.questions q
    JOIN bureau.clone_wake_webhooks w
      ON w.clone_id = q.target_clone_id AND w.workspace_id = q.workspace_id AND w.status = 'active'
   WHERE q.status = 'open'
     AND q.wake_asked_delivered_at IS NULL
     AND (q.wake_asked_claimed_at IS NULL OR q.wake_asked_claimed_at < NOW() - INTERVAL '60 seconds')
   ORDER BY q.asked_at
   LIMIT 200;
$$;

CREATE OR REPLACE FUNCTION bureau.insert_clone_wake_event(
  p_workspace_id UUID,
  p_clone_id UUID,
  p_question_id UUID,
  p_kind TEXT,
  p_outcome TEXT,
  p_http_status INTEGER,
  p_error_class TEXT,
  p_url_host TEXT,
  p_duration_ms INTEGER
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
DECLARE
  v_id UUID;
BEGIN
  INSERT INTO bureau.clone_wake_events (
    workspace_id, clone_id, question_id, kind, outcome, http_status, error_class, url_host, duration_ms
  ) VALUES (
    p_workspace_id, p_clone_id, p_question_id, p_kind, p_outcome, p_http_status, p_error_class, p_url_host, p_duration_ms
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION bureau.touch_clone_wake_webhook(
  p_clone_id UUID,
  p_which TEXT,
  p_last_error TEXT
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
BEGIN
  IF p_which = 'tested' THEN
    UPDATE bureau.clone_wake_webhooks
       SET last_tested_at = NOW(),
           last_error = p_last_error,
           updated_at = NOW()
     WHERE clone_id = p_clone_id;
  ELSIF p_which = 'delivered' THEN
    UPDATE bureau.clone_wake_webhooks
       SET last_delivered_at = NOW(),
           last_error = p_last_error,
           updated_at = NOW()
     WHERE clone_id = p_clone_id;
  ELSIF p_which = 'error' THEN
    UPDATE bureau.clone_wake_webhooks
       SET last_error = p_last_error,
           updated_at = NOW()
     WHERE clone_id = p_clone_id;
  ELSE
    RAISE EXCEPTION 'invalid touch kind';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION bureau.purge_expired_clone_wake_events()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = bureau, pg_temp
AS $$
DECLARE
  n INTEGER;
BEGIN
  DELETE FROM bureau.clone_wake_events WHERE expires_at < NOW();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

DO $$
DECLARE f TEXT;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bureau.clone_wake_upsert(uuid, uuid, uuid, text, text, text)',
    'bureau.clone_wake_remove(uuid, uuid, uuid)',
    'bureau.clone_wake_list_for_owner(uuid, uuid)',
    'bureau.clone_wake_get_for_clone(uuid)',
    'bureau.clone_wake_get_for_question(uuid)',
    'bureau.claim_question_wake(uuid)',
    'bureau.mark_question_wake_delivered(uuid)',
    'bureau.list_questions_due_clone_wake()',
    'bureau.insert_clone_wake_event(uuid, uuid, uuid, text, text, integer, text, text, integer)',
    'bureau.touch_clone_wake_webhook(uuid, text, text)',
    'bureau.purge_expired_clone_wake_events()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f); END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bureau_app', f);
  END LOOP;
END $$;

COMMENT ON FUNCTION bureau.clone_wake_upsert IS 'Owner-only: store encrypted Grok Bot webhook URL and sender key for a clone.';
COMMENT ON FUNCTION bureau.clone_wake_remove IS 'Owner-only: remove a clone wake webhook.';
COMMENT ON FUNCTION bureau.clone_wake_list_for_owner IS 'Owner-only status list (host and timestamps only; no secrets).';
COMMENT ON FUNCTION bureau.clone_wake_get_for_clone IS 'Ciphertexts for an active clone webhook (decrypted in app code only).';
COMMENT ON FUNCTION bureau.clone_wake_get_for_question IS 'Ciphertexts for the target clone of a question (decrypted in app code only).';
COMMENT ON FUNCTION bureau.claim_question_wake IS 'Atomically claim a clone wake so it is sent at most once until delivered; reclaim after 60s if still undelivered.';
COMMENT ON FUNCTION bureau.mark_question_wake_delivered IS 'Record a successful (HTTP 200) clone wake.';
COMMENT ON FUNCTION bureau.list_questions_due_clone_wake IS 'Open questions with an active webhook that have not been woken yet and are past the claim lock.';
COMMENT ON FUNCTION bureau.insert_clone_wake_event IS 'Append a clone-wake audit row (no secrets).';
COMMENT ON FUNCTION bureau.touch_clone_wake_webhook IS 'Update last_tested_at, last_delivered_at, or last_error (short class only).';
COMMENT ON FUNCTION bureau.purge_expired_clone_wake_events IS 'Delete clone-wake audit rows past expires_at (90 days).';
