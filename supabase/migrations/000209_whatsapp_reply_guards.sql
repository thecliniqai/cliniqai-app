-- Migration: 000209_whatsapp_reply_guards.sql
-- fix/msg91-webhook-loop (staging, 2026-12-19): database guards on the bot's free-text WhatsApp replies.
--
-- Root cause (lib/messaging/webhook-helpers.ts): MSG91 "Webhook (New)" status callbacks for our own outbound messages
-- (direction "1", eventName sent / delivered / failed / read, customerNumber = the patient) were parsed as INBOUND patient
-- messages, so each one queued a `bot_not_found` reply; that reply's own `failed` callback (Meta 131047, outside the 24 h
-- window) came back with a new WAMID, a new dedupe key, and queued the next reply: a reply every runner pass. The parser is
-- fixed in the app; this migration is the database backstop, whatever the webhook classifies.
--
-- Both tables key a number by sha256 of its canonical E.164 form ('+91' || private.indian_mobile_national). That is
-- pseudonymised personal data, not anonymous (the Indian mobile space is small enough to brute-force): rows live 24 h,
-- carry no tenant, are removed in small batches on every write and by the retention rule whatsapp_reply_guards_1d.
--
-- 1. ops.whatsapp_service_window (PO 2026-12-19): Meta allows free-text (non-template) WhatsApp only inside the 24 h
--    customer-service window. One row per number with the time of the last REAL inbound customer message (the provider's
--    own timestamp when it is earlier than receipt: a late retry never extends the window), written only by
--    public.whatsapp_service_window_record, which the webhook calls for a positively identified inbound message (never
--    for a status callback). public.whatsapp_service_window_open(number), any spelling of the number, is true for 24 h
--    after it. The send jobs refuse a free-text WhatsApp message to a number whose window is closed
--    (dead, code outside_service_window); business-initiated messages are catalogue templates and are not affected.
-- 2. ops.unmatched_reply_throttle: one row per recipient, keyed by sha256 of the E.164 number (never the number), with the
--    time of the last unmatched reply. A row older than 24 h is dead and removed by the next call.
-- 3. public.enqueue_unmatched_reply_system (same signature, same checks): queues nothing (NULL) unless the number's
--    service window is open; then claims the recipient's row in the same transaction
--    as the job (INSERT … ON CONFLICT DO UPDATE … WHERE older than 24 h). A second call for the same number within 24 h,
--    concurrent or not, finds the claim taken and returns NULL (nothing queued); the caller treats NULL as "throttled".
--    A repeat of the same dedupe key within 24 h is also NULL (it queued once already).
-- 4. private.ret_whatsapp_reply_guards_1d + retention rule (dry_run, like every proposed rule): rows older than a day.
-- Synthetic data only. Proof: tests/messaging/msg91-status-loop-db.spec.ts, retention_registry.test.sql,
-- definer_functions.test.sql.

CREATE TABLE ops.whatsapp_service_window (
    recipient_hash BYTEA PRIMARY KEY CHECK (octet_length(recipient_hash) = 32),
    last_inbound_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX whatsapp_service_window_last_inbound_at ON ops.whatsapp_service_window (last_inbound_at);

COMMENT ON TABLE ops.whatsapp_service_window IS
    'fix/msg91-webhook-loop (000209): the last real inbound WhatsApp message per number (sha256 of the canonical E.164 '
    'number: pseudonymised, not the plain number), for the 24 h customer-service window of free-text replies. Rows older '
    'than 24 h are removed by whatsapp_service_window_record and the retention rule whatsapp_reply_guards_1d. Written only '
    'by that function.';

ALTER TABLE ops.whatsapp_service_window ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ops.whatsapp_service_window FROM PUBLIC, anon, authenticated, service_role;

-- The key of a number in either table: sha256 of its canonical E.164 form, or NULL for anything but an Indian mobile.
CREATE FUNCTION private.whatsapp_number_key(p_phone TEXT)
RETURNS BYTEA
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT CASE WHEN n IS NULL THEN NULL ELSE pg_catalog.sha256(pg_catalog.convert_to('+91' || n, 'UTF8')) END
      FROM (SELECT private.indian_mobile_national(p_phone) AS n) s;
$$;

REVOKE ALL ON FUNCTION private.whatsapp_number_key(TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.whatsapp_service_window_record(p_from TEXT, p_at TIMESTAMPTZ DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_at TIMESTAMPTZ := LEAST(now(), coalesce(p_at, now()));
BEGIN
    IF auth.uid() IS NOT NULL THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_from IS NULL OR p_from !~ '^\+91[6-9][0-9]{9}$' THEN
        RAISE EXCEPTION 'RECIPIENT_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;
    -- Expired windows, a small batch per call (never waits on a row another call holds).
    DELETE FROM ops.whatsapp_service_window w
     WHERE w.ctid IN (
        SELECT x.ctid FROM ops.whatsapp_service_window x
         WHERE x.last_inbound_at <= now() - INTERVAL '24 hours'
         LIMIT 50 FOR UPDATE SKIP LOCKED
     );
    -- A message the provider dates more than 24 h ago (a late retry or replay) opens nothing.
    IF v_at <= now() - INTERVAL '24 hours' THEN
        RETURN;
    END IF;
    INSERT INTO ops.whatsapp_service_window AS w (recipient_hash, last_inbound_at)
    VALUES (private.whatsapp_number_key(p_from), v_at)
    ON CONFLICT (recipient_hash) DO UPDATE SET last_inbound_at = GREATEST(w.last_inbound_at, EXCLUDED.last_inbound_at);
END;
$$;

REVOKE ALL ON FUNCTION public.whatsapp_service_window_record(TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_service_window_record(TEXT, TIMESTAMPTZ) TO service_role;

COMMENT ON FUNCTION public.whatsapp_service_window_record(TEXT, TIMESTAMPTZ) IS
    'fix/msg91-webhook-loop (000209): opens (or extends) the 24 h WhatsApp customer-service window of an Indian mobile in '
    'E.164 on a real inbound customer message, from the earlier of now() and the provider''s message time (p_at). Called '
    'only by the MSG91 webhook after it identified an inbound message. service_role only.';

CREATE FUNCTION public.whatsapp_service_window_open(p_to TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM ops.whatsapp_service_window w
         WHERE w.recipient_hash = private.whatsapp_number_key(p_to)
           AND w.last_inbound_at > now() - INTERVAL '24 hours'
    );
$$;

REVOKE ALL ON FUNCTION public.whatsapp_service_window_open(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_service_window_open(TEXT) TO service_role;

COMMENT ON FUNCTION public.whatsapp_service_window_open(TEXT) IS
    'fix/msg91-webhook-loop (000209): true when the number (any spelling of an Indian mobile) sent a real inbound '
    'WhatsApp message in the last 24 h (free text may be sent to it). service_role only.';

CREATE TABLE ops.unmatched_reply_throttle (
    recipient_hash BYTEA PRIMARY KEY CHECK (octet_length(recipient_hash) = 32),
    last_reply_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX unmatched_reply_throttle_last_reply_at ON ops.unmatched_reply_throttle (last_reply_at);

COMMENT ON TABLE ops.unmatched_reply_throttle IS
    'fix/msg91-webhook-loop (000209): the last unmatched-sender bot reply per recipient (sha256 of the canonical E.164 '
    'number: pseudonymised); at most one reply per number per 24 h. Rows older than 24 h are removed by '
    'enqueue_unmatched_reply_system and the retention rule whatsapp_reply_guards_1d. Written only by that function.';

ALTER TABLE ops.unmatched_reply_throttle ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ops.unmatched_reply_throttle FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.enqueue_unmatched_reply_system(
    p_system_actor TEXT,
    p_to TEXT,
    p_template_id TEXT,
    p_dedupe_key TEXT
)
RETURNS UUID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_hash BYTEA;
BEGIN
    IF auth.uid() IS NOT NULL OR p_system_actor IS DISTINCT FROM 'system:messaging_webhook' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_dedupe_key IS NULL OR char_length(p_dedupe_key) NOT BETWEEN 1 AND 200 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_to IS NULL OR p_to !~ '^\+91[6-9][0-9]{9}$' THEN
        RAISE EXCEPTION 'RECIPIENT_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM ops.message_templates t
         WHERE t.template_id = p_template_id AND t.channel = 'whatsapp' AND t.unmatched_ok
    ) THEN
        RAISE EXCEPTION 'TEMPLATE_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;

    -- Free text only inside the number's 24 h customer-service window (a real inbound message from it).
    IF NOT public.whatsapp_service_window_open(p_to) THEN
        RETURN NULL;
    END IF;

    -- Expired claims, a small batch per call (never waits on a row another call holds).
    DELETE FROM ops.unmatched_reply_throttle t
     WHERE t.ctid IN (
        SELECT x.ctid FROM ops.unmatched_reply_throttle x
         WHERE x.last_reply_at <= now() - INTERVAL '24 hours'
         LIMIT 50 FOR UPDATE SKIP LOCKED
     );

    -- Atomic claim: a concurrent call for the same number waits on the primary key and then sees the fresh row.
    v_hash := private.whatsapp_number_key(p_to);
    INSERT INTO ops.unmatched_reply_throttle AS t (recipient_hash, last_reply_at)
    VALUES (v_hash, now())
    ON CONFLICT (recipient_hash) DO UPDATE
        SET last_reply_at = EXCLUDED.last_reply_at
        WHERE t.last_reply_at <= now() - INTERVAL '24 hours';
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    RETURN ops.enqueue_job(
        'message.reply_unmatched', NULL, jsonb_build_object('to', p_to, 'template_id', p_template_id),
        p_dedupe_key, now(), 3
    );
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_unmatched_reply_system(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_unmatched_reply_system(TEXT, TEXT, TEXT, TEXT) TO service_role;

COMMENT ON FUNCTION public.enqueue_unmatched_reply_system(TEXT, TEXT, TEXT, TEXT) IS
    'V2-04 04-03c (R-25), 000209: queues the bot reply to an inbound sender no patient matches: a tenant-less '
    'message.reply_unmatched job {to, template_id}; only system:messaging_webhook, an Indian mobile in E.164 and an '
    'unmatched_ok WhatsApp template. Only inside the number''s 24 h service window, and at most one per number per 24 h (ops.unmatched_reply_throttle, same transaction): '
    'a further call returns NULL and queues nothing. service_role only.';

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. Retention (V2-13 registry pattern; proposed in dry_run like every rule, live once the PO approves a run)
-- ---------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION private.ret_whatsapp_reply_guards_1d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_window bigint;
    v_throttle bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT (SELECT count(*) FROM ops.whatsapp_service_window w WHERE w.last_inbound_at < p_now - INTERVAL '1 day')
             + (SELECT count(*) FROM ops.unmatched_reply_throttle t WHERE t.last_reply_at < p_now - INTERVAL '1 day')
          INTO v_window;
        RETURN private.retention_result(v_window, 0, 0, false);
    END IF;
    WITH c AS (
        SELECT w.ctid AS row_ref FROM ops.whatsapp_service_window w WHERE w.last_inbound_at < p_now - INTERVAL '1 day'
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM ops.whatsapp_service_window w WHERE w.ctid IN (SELECT c.row_ref FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_window FROM d;
    WITH c AS (
        SELECT t.ctid AS row_ref FROM ops.unmatched_reply_throttle t WHERE t.last_reply_at < p_now - INTERVAL '1 day'
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM ops.unmatched_reply_throttle t WHERE t.ctid IN (SELECT c.row_ref FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_throttle FROM d;
    RETURN private.retention_result(v_window + v_throttle, 0, 0, v_window = p_batch OR v_throttle = p_batch);
END;
$$;

REVOKE ALL ON FUNCTION private.ret_whatsapp_reply_guards_1d(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO private.retention_rules (key, sort, category, description, horizon, horizon_note, basis, action, executor, proposed_by, housekeeping) VALUES
    ('whatsapp_reply_guards_1d', 135, 'rate_limits', 'WhatsApp service-window and unmatched-reply claims (hashed numbers) older than a day are deleted.',
     INTERVAL '1 day', '1 day after the last inbound message or reply', 'DPDP Act s.8(7); operational', 'delete',
     'private.ret_whatsapp_reply_guards_1d(text, timestamptz, integer)', 'migration:000209_whatsapp_reply_guards', true);
