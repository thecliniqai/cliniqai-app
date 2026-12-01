-- V2-13b (deferred to the V2-13 merge; 13B-NOTES "Deferred to V2-13 merge"; SUB §5.1, §6.6, §10.2; AUTH §3.1; T-13B-11): the billing
-- tables in the V2-13 retention registry. Seeded dry_run like every rule; a platform admin approves each (platform.approve_retention_rule)
-- after a reviewed dry run (PO action). Executors follow the 000177 pattern: one WHERE for both modes, live only inside
-- private.retention_execute, at most p_batch rows FOR UPDATE SKIP LOCKED.
--
--   webhook_payloads_90d      billing_internal.provider_webhook_events: payload cleared 90 days after receipt (T-13B-11).
--   incomplete_clinics_7d     a clinic still `incomplete` 7 days after creation (no mandate ever authorised: no clinical data, no
--                             invoice) is deleted (SUB §5.1); its memberships, profile and audit rows go with it (the V2-13 tenant-gone
--                             audit exception).
--   unconfirmed_users_7d      an auth account whose email was never confirmed, 7 days after creation, with no membership, is deleted
--                             (AUTH §3.1); its signup-completion row with it.
--   billing_notices_13m       owner notice dedupe rows older than 13 months.
--   billing_findings_13m      reconcile findings older than 13 months; cancelled-subscription queue rows done 90 days ago.
--   saas_billing_8y           SaaS payments, invoices and credit notes are KEPT 8 years (statutory survivors of a tenant purge,
--                             SUB §6.6; counts only).

CREATE FUNCTION private.ret_webhook_payloads_90d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*) INTO v_rows FROM billing_internal.provider_webhook_events e
         WHERE e.received_at < p_now - INTERVAL '90 days' AND e.payload <> '{}'::jsonb;
        RETURN private.retention_result(v_rows, 0, 0, false);
    END IF;
    WITH c AS (
        SELECT e.event_id FROM billing_internal.provider_webhook_events e
         WHERE e.received_at < p_now - INTERVAL '90 days' AND e.payload <> '{}'::jsonb
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), u AS (
        UPDATE billing_internal.provider_webhook_events e SET payload = '{}'::jsonb WHERE e.event_id IN (SELECT c.event_id FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_rows FROM u;
    RETURN private.retention_result(v_rows, 0, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_incomplete_clinics_7d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*) INTO v_rows FROM public.tenants t JOIN public.tenant_subscriptions s ON s.tenant_id = t.id
         WHERE s.status = 'incomplete' AND t.created_at < p_now - INTERVAL '7 days'
           AND NOT EXISTS (SELECT 1 FROM public.saas_payments p WHERE p.tenant_id = t.id);
        RETURN private.retention_result(v_rows, v_rows, 0, false);
    END IF;
    WITH c AS (
        SELECT t.id FROM public.tenants t JOIN public.tenant_subscriptions s ON s.tenant_id = t.id
         WHERE s.status = 'incomplete' AND t.created_at < p_now - INTERVAL '7 days'
           AND NOT EXISTS (SELECT 1 FROM public.saas_payments p WHERE p.tenant_id = t.id)
         LIMIT p_batch FOR UPDATE OF t SKIP LOCKED
    ), d AS (
        DELETE FROM public.tenants t WHERE t.id IN (SELECT c.id FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_rows FROM d;
    RETURN private.retention_result(v_rows, v_rows, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_unconfirmed_users_7d(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*) INTO v_rows FROM auth.users u
         WHERE u.email_confirmed_at IS NULL AND u.created_at < p_now - INTERVAL '7 days'
           AND NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = u.id);
        RETURN private.retention_result(v_rows, 0, 0, false);
    END IF;
    WITH c AS (
        SELECT u.id FROM auth.users u
         WHERE u.email_confirmed_at IS NULL AND u.created_at < p_now - INTERVAL '7 days'
           AND NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = u.id)
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), s AS (
        DELETE FROM billing_internal.signup_completions x WHERE x.user_id IN (SELECT c.id FROM c)
    ), d AS (
        DELETE FROM auth.users u WHERE u.id IN (SELECT c.id FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_rows FROM d;
    RETURN private.retention_result(v_rows, 0, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_billing_notices_13m(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT count(*) INTO v_rows FROM billing_internal.billing_notices n WHERE n.claimed_at < p_now - INTERVAL '13 months';
        RETURN private.retention_result(v_rows, 0, 0, false);
    END IF;
    WITH c AS (
        SELECT n.ctid AS row_ref FROM billing_internal.billing_notices n WHERE n.claimed_at < p_now - INTERVAL '13 months'
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM billing_internal.billing_notices n WHERE n.ctid IN (SELECT c.row_ref FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_rows FROM d;
    RETURN private.retention_result(v_rows, 0, 0, v_rows = p_batch);
END;
$$;

CREATE FUNCTION private.ret_billing_findings_13m(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_queue bigint := 0;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'dry_run' THEN
        SELECT (SELECT count(*) FROM billing_internal.reconcile_findings r WHERE r.found_at < p_now - INTERVAL '13 months')
             + (SELECT count(*) FROM billing_internal.subscriptions_to_cancel q WHERE q.done_at < p_now - INTERVAL '90 days')
          INTO v_rows;
        RETURN private.retention_result(v_rows, 0, 0, false);
    END IF;
    WITH c AS (
        SELECT r.id FROM billing_internal.reconcile_findings r WHERE r.found_at < p_now - INTERVAL '13 months'
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM billing_internal.reconcile_findings r WHERE r.id IN (SELECT c.id FROM c) RETURNING 1
    )
    SELECT count(*) INTO v_rows FROM d;
    WITH c AS (
        SELECT q.provider_subscription_id FROM billing_internal.subscriptions_to_cancel q WHERE q.done_at < p_now - INTERVAL '90 days'
         LIMIT p_batch FOR UPDATE SKIP LOCKED
    ), d AS (
        DELETE FROM billing_internal.subscriptions_to_cancel q WHERE q.provider_subscription_id IN (SELECT c.provider_subscription_id FROM c)
        RETURNING 1
    )
    SELECT count(*) INTO v_queue FROM d;
    RETURN private.retention_result(v_rows + v_queue, 0, 0, v_rows = p_batch OR v_queue = p_batch);
END;
$$;

CREATE FUNCTION private.ret_saas_billing_8y(p_mode text, p_now timestamptz, p_batch integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
    v_rows bigint;
    v_tenants bigint;
BEGIN
    PERFORM private.retention_check(p_mode, p_now, p_batch);
    IF p_mode = 'live' THEN
        RETURN private.retention_result(0, 0, 0, false);
    END IF;
    SELECT count(*), count(DISTINCT i.tenant_id) INTO v_rows, v_tenants
      FROM public.saas_invoices i WHERE i.issued_at < p_now - INTERVAL '8 years';
    RETURN private.retention_result(v_rows, v_tenants, 0, false);
END;
$$;

REVOKE ALL ON FUNCTION private.ret_webhook_payloads_90d(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.ret_incomplete_clinics_7d(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.ret_unconfirmed_users_7d(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.ret_billing_notices_13m(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.ret_billing_findings_13m(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.ret_saas_billing_8y(text, timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO private.retention_rules (key, sort, category, description, horizon, horizon_note, basis, action, executor, proposed_by, housekeeping) VALUES
    ('saas_billing_8y', 210, 'billing', 'ClinicOS subscription payments, GST invoices and credit notes are kept 8 years after issue; they survive a tenant purge (statutory platform records).',
     INTERVAL '8 years', '8 years after the invoice date', 'CGST Act s.36 (books of account); SUB §6.6', 'keep',
     'private.ret_saas_billing_8y(text, timestamptz, integer)', 'migration:000186_billing_retention', false),
    ('webhook_payloads_90d', 220, 'platform_logs', 'The minimised payload of a Razorpay webhook event is cleared 90 days after receipt; the event id row stays for dedupe.',
     INTERVAL '90 days', '90 days after receipt', 'DPDP Act s.8(7); T-13B-11', 'null_columns',
     'private.ret_webhook_payloads_90d(text, timestamptz, integer)', 'migration:000186_billing_retention', true),
    ('incomplete_clinics_7d', 230, 'identity', 'A clinic still awaiting its first mandate 7 days after creation (no clinical data, no payment) is deleted with its memberships.',
     INTERVAL '7 days', '7 days after the clinic was created', 'SUB §5.1; DPDP Act s.8(7)', 'delete',
     'private.ret_incomplete_clinics_7d(text, timestamptz, integer)', 'migration:000186_billing_retention', true),
    ('unconfirmed_users_7d', 240, 'identity', 'An account whose email was never confirmed and that belongs to no clinic is deleted 7 days after signup.',
     INTERVAL '7 days', '7 days after signup', 'AUTH_REDESIGN §3.1; DPDP Act s.8(7)', 'delete',
     'private.ret_unconfirmed_users_7d(text, timestamptz, integer)', 'migration:000186_billing_retention', true),
    ('billing_notices_13m', 250, 'communications', 'Owner billing notice dedupe rows are deleted 13 months after the notice.',
     INTERVAL '13 months', '13 months after the notice', 'operational', 'delete',
     'private.ret_billing_notices_13m(text, timestamptz, integer)', 'migration:000186_billing_retention', true),
    ('billing_findings_13m', 260, 'platform_logs', 'Billing reconcile findings older than 13 months and provider-cancel queue rows done 90 days ago are deleted.',
     INTERVAL '13 months', '13 months after the finding; 90 days after the cancel', 'operational', 'delete',
     'private.ret_billing_findings_13m(text, timestamptz, integer)', 'migration:000186_billing_retention', true);
