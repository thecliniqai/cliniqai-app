-- Migration: 000200_clq16_reminder_lock.sql
-- CLQ-16 exact limit (PR-1 lane A2; NEXT-PHASES-PLAN §2). 000198 counts the reminders the provider accepted plus those claimed and in
-- flight (private.reminders_sent_this_month), but the count and the claim are not serialised: two claims of the same clinic that run
-- at the same time each count limit - 1 in their own snapshot, both pass private.message_claim_check and both go out, so a clinic can
-- end the month above its limit by up to the number of concurrent senders.
--
-- One change, CREATE OR REPLACE of public.communication_queue_claim (latest body: 000161; 000164 L-4 added lock_timeout 2s, restated
-- below because CREATE OR REPLACE resets the function's SET options): for an appointment_reminder row only, after the row is locked
-- and before private.message_claim_check counts, the claim takes a per-clinic transaction advisory lock
--   pg_advisory_xact_lock(hashtextextended('reminder_limit:' || tenant_id, 0)).
-- The lock is held to the end of the claim's transaction, so the next claim of the same clinic waits until this one has committed
-- its 'processing' row; its count (a new statement, so a new READ COMMITTED snapshot) then includes it. Exactly the limit goes out.
-- Other message types take no lock and never wait on one; other clinics use other keys. The 2 s lock_timeout bounds the wait: a claim
-- that cannot get the lock fails (55P03) and its message.send job retries, as it does for a row lock today.
--
-- Signature, SECURITY DEFINER, search_path, owner and grants are unchanged (CREATE OR REPLACE keeps the ACL). Nothing here touches
-- plan entitlements: retiring messaging.monthly_quota waits on the PO's decision D1 and goes in a later migration.

CREATE OR REPLACE FUNCTION public.communication_queue_claim(p_id uuid)
RETURNS SETOF public.communication_queue
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_row public.communication_queue;
    v_check RECORD;
BEGIN
    -- The row, if this caller may claim it now (status, due time, actor rule unchanged since 000035/000037); locked so two claims never both pass.
    SELECT q.* INTO v_row
      FROM public.communication_queue q
     WHERE q.id = p_id
       AND q.status IN ('pending', 'failed')
       AND q.next_retry_at <= now()
       AND (
           v_uid IS NULL
           OR (q.created_by = v_uid AND q.tenant_id = (SELECT authz.full_tenant_ids() LIMIT 1))
       )
     FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    -- CLQ-16 exact limit (000200): reminder claims of one clinic run one at a time from here to commit, so the count below always sees
    -- the previous claim's 'processing' row. Reminders only; the key is per clinic.
    IF v_row.message_type = 'appointment_reminder' THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('reminder_limit:' || v_row.tenant_id::text, 0));
    END IF;

    -- 12A-03 (D-3): the governance rule again, at send time. Blocked: the row is cancelled with the reason (its payload is scrubbed by
    -- communication_queue_scrub_payload) and nothing is returned, so the message.send handler finishes the job. Deferred: the row waits for
    -- send_at and the handler defers the job to it.
    SELECT c.decision, c.reason, c.send_at INTO v_check FROM private.message_claim_check(v_row) c;
    IF v_check.decision = 'block' THEN
        UPDATE public.communication_queue q
           SET status = 'cancelled', error_message = left('governance:' || coalesce(v_check.reason, 'BLOCKED'), 500), updated_at = now()
         WHERE q.id = v_row.id;
        RETURN;
    ELSIF v_check.decision = 'defer' THEN
        UPDATE public.communication_queue q
           SET next_retry_at = greatest(v_check.send_at, now() + INTERVAL '1 second'), updated_at = now()
         WHERE q.id = v_row.id;
        RETURN;
    END IF;

    RETURN QUERY
    UPDATE public.communication_queue q
    SET status = 'processing', updated_at = now()
    WHERE q.id = v_row.id
    RETURNING q.*;
END;
$$;
COMMENT ON FUNCTION public.communication_queue_claim(uuid) IS
    $c$V2-04 + V2-12A 12A-03 + CLQ-16 (000200): claims one due row for the sender (pending/failed -> processing). An appointment_reminder row first takes the clinic's transaction advisory lock (hashtextextended('reminder_limit:' || tenant_id, 0)), so the clinic's reminder claims are serialised and the monthly limit is exact; other types take no lock. Then private.message_claim_check: block -> the row is cancelled with error_message 'governance:<REASON>' and nothing is returned; defer -> next_retry_at = send_at and nothing is returned (the message.send handler then finishes or defers the job from the row's state). lock_timeout 2s (000164 L-4).$c$;
