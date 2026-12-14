-- Migration: 000207_cancel_queue_mark_definer.sql
-- Follow-up fix (cancel-queue done marker). 000206 is taken by the CLQ-23 branch, so this is 000207.
--
-- Bug: public.billing_cancel_queue_system (000185) is SECURITY INVOKER and service_role holds only SELECT on
-- billing_internal.subscriptions_to_cancel. Its 'done' and 'failed' actions UPDATE that table, so both failed with 42501 for
-- service_role (the only caller). billing.housekeeping and the owner commands cancelled the provider subscription, but the row
-- was never marked done and its attempts never grew, so every hourly run listed it again and cancelled it again, forever
-- (the attempts < 50 cap could never be reached either).
--
-- Fix (narrow, same shape as billing_internal.queue_cancel): a SECURITY DEFINER helper with a fixed empty search_path that can
-- do exactly the two writes, on one queued row: set done_at (done) or add one to attempts (failed), and only while the row is
-- not done. The public RPC stays SECURITY INVOKER (its 'list' keeps running with service_role's SELECT and its actor guard is
-- unchanged); only its two write branches call the helper. No table privilege changes: service_role still holds only SELECT on
-- the table, anon / authenticated hold nothing on it or on either function.
-- The public function's body is its 000185 body with only the 'done' / 'failed' branches changed and 'attempts' added to each
-- 'list' item (now that attempts grow, the 50-attempt cap is reachable; the handler alerts on the last attempt). CREATE OR REPLACE keeps its
-- owner, ACL and comment. Proof: tests/billing/cancel-queue-mark-db.spec.ts.

CREATE FUNCTION billing_internal.cancel_queue_mark(p_sub text, p_done boolean, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
BEGIN
    -- Defence in depth: the only caller is the service-role RPC below; refuse anything else even if EXECUTE were granted.
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_done IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_done THEN
        UPDATE billing_internal.subscriptions_to_cancel x SET done_at = coalesce(p_now, now())
         WHERE x.provider_subscription_id = p_sub AND x.done_at IS NULL;
    ELSE
        UPDATE billing_internal.subscriptions_to_cancel x SET attempts = x.attempts + 1
         WHERE x.provider_subscription_id = p_sub AND x.done_at IS NULL;
    END IF;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.cancel_queue_mark(text, boolean, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION billing_internal.cancel_queue_mark(text, boolean, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.cancel_queue_mark(text, boolean, timestamptz) IS
    '000207: marks one queued provider cancel done (done_at) or failed (attempts + 1) while not done. Only public.billing_cancel_queue_system (service role) calls it.';

CREATE OR REPLACE FUNCTION public.billing_cancel_queue_system(p_action text, p_sub text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NOT NULL OR current_setting('role', true) IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'ACTOR_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'list' THEN
        -- 000207: 'attempts' added (additive) so billing.housekeeping can raise an alert on the last attempt before the cap.
        RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('subscription_id', q.provider_subscription_id, 'at_cycle_end', q.at_cycle_end,
                                                             'attempts', q.attempts))
                           FROM (SELECT * FROM billing_internal.subscriptions_to_cancel x
                                  WHERE x.done_at IS NULL AND x.attempts < 50 ORDER BY x.queued_at LIMIT 200) q), '[]'::jsonb);
    ELSIF p_action = 'done' THEN
        -- 000207: through the definer helper (service_role holds only SELECT on the table).
        RETURN to_jsonb(billing_internal.cancel_queue_mark(p_sub, true, p_now));
    ELSIF p_action = 'failed' THEN
        -- 000207: through the definer helper.
        RETURN to_jsonb(billing_internal.cancel_queue_mark(p_sub, false, p_now));
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
