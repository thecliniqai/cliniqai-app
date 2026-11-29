-- Migration: 000169_review_fixes_12b.sql
-- V2-12B 12B-05a: the review fix round (isolated review and adversarial review of 12B; 12B-NOTES "Review fixes"). Replaces two function
-- bodies of 000165/000166 (signatures, settings and grants kept) and adds one internal helper. No table, column, policy or data change.
--
-- 1. (adversarial L-1) `public.ai_record_call`: the stored cost is the database's estimate (`private.ai_cost_paise`: paise per million tokens of
--    the pinned models, 0 for another model) from token counts capped per call (input 20,000, output 2,048), latency capped at 120 s and
--    fabrication drops at 100; the caller's cost argument is ignored, so a direct PostgREST call cannot inflate the weekly view or the platform
--    aggregate. (A direct `ai_reserve` + `ai_record_call` can still record an `ok` row without a provider call: it uses the caller's own quota
--    and gives provenance only for that caller's own text; recorded in the threat register.)
-- 2. (review 5, 6) `public.save_consultation_draft`: each claimed provenance section needs its field in the same patch (complaints ->
--    chief_complaints, examination -> clinical_notes, advice -> advice; INPUT_INVALID otherwise), and three sections accepted as-is make the call
--    `all` however many accepts it took.
-- 3. (P1-08 delete rules, the 05-03 composite-FK register) the visit references of `ai_quota_reservations` and `ai_calls` become plain
--    `visit_id -> visits(id) ON DELETE RESTRICT` (was a composite FK with CASCADE / SET NULL): no history cascades from a visit, and the
--    composite register stays the 05-03 set. The visit's clinic is the row's by construction (ai_reserve gates the visit in the active clinic;
--    ai_record_call copies the reservation's).
-- 4. (authz matrix) `ai_calls` SELECT is the clinic's owner or admin at full access (`authz.billing_tenant_ids()` and `full_tenant_ids()`, the matrix's
--    `billing` + `full` rules), not the owner alone: an admin manages the clinic and the rows are metadata only (no text, no patient id).

CREATE FUNCTION private.ai_cost_paise(p_model text, p_input integer, p_output integer)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    -- Paise per million tokens (input, output) of the pinned models (lib/integrations/ai/config.ts PAISE_PER_MILLION; AI §6.3 estimate).
    SELECT CASE split_part(coalesce(p_model, ''), '@', 1)
        WHEN 'gemini-3.5-flash-lite' THEN ceil((coalesce(p_input, 0) * 2640 + coalesce(p_output, 0) * 22000) / 1000000.0)::integer
        WHEN 'gemini-3.5-flash' THEN ceil((coalesce(p_input, 0) * 4400 + coalesce(p_output, 0) * 35200) / 1000000.0)::integer
        ELSE 0 END
$$;
REVOKE ALL ON FUNCTION private.ai_cost_paise(text, integer, integer) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.ai_cost_paise(text, integer, integer) IS
    '12B-05a (L-1): the cost estimate of one AI call in paise from its token counts (pinned models only; 0 otherwise). Internal.';

CREATE OR REPLACE FUNCTION public.ai_record_call(
    p_reservation uuid,
    p_visit_id uuid,
    p_feature text,
    p_model text,
    p_prompt_version text,
    p_status text,
    p_error_class text,
    p_input_tokens integer,
    p_output_tokens integer,
    p_latency_ms integer,
    p_fabrication_drops integer,
    p_cost_estimate_paise integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_uid uuid := (SELECT auth.uid());
    v_tenant uuid;
    v_row public.ai_quota_reservations;
    v_id uuid;
    -- 000169 (L-1): token counts capped at what one scribe call can use (input: notes + context + prompt; output: AI_SCRIBE_MAX_OUTPUT_TOKENS).
    v_in integer := greatest(0, least(20000, coalesce(p_input_tokens, 0)));
    v_out integer := greatest(0, least(2048, coalesce(p_output_tokens, 0)));
BEGIN
    -- The caller holds consultations:edit in the active clinic (raises AI_FORBIDDEN otherwise); no system path: a call has a user.
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'AI_FORBIDDEN' USING ERRCODE = 'P0001';
    END IF;
    v_tenant := private.ai_reservation_tenant();
    IF p_reservation IS NULL OR p_visit_id IS NULL
       OR p_status IS NULL OR p_status NOT IN ('ok', 'invalid_output', 'provider_error', 'timeout', 'pii_blocked', 'discarded', 'expired')
       OR p_model IS NULL OR p_model !~ '^[a-z0-9][a-z0-9.@_-]{0,63}$'
       OR p_prompt_version IS NULL OR p_prompt_version !~ '^[a-z0-9][a-z0-9._-]{0,31}$'
       OR (p_error_class IS NOT NULL AND p_error_class !~ '^[a-z][a-z0-9_]{0,31}$') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    -- The caller's own reservation in the active clinic, read without a lock first only to learn which usage row it meters.
    SELECT * INTO v_row
      FROM public.ai_quota_reservations r
     WHERE r.id = p_reservation AND r.tenant_id = v_tenant AND r.created_by = v_uid;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'AI_RESERVATION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- D-7: the reservation was made for this visit and this feature.
    IF v_row.visit_id IS DISTINCT FROM p_visit_id OR v_row.feature IS DISTINCT FROM p_feature THEN
        RAISE EXCEPTION 'AI_RESERVATION_VISIT_MISMATCH' USING ERRCODE = 'P0001';
    END IF;

    -- The usage row lock first (000094 N-1: the lock ai_reserve holds while it counts live reservations), then the reservation itself.
    INSERT INTO public.ai_usage_monthly (tenant_id, period, feature, units)
    VALUES (v_row.tenant_id, v_row.period, v_row.feature, 0)
    ON CONFLICT (tenant_id, period, feature) DO NOTHING;
    PERFORM 1 FROM public.ai_usage_monthly u
      WHERE u.tenant_id = v_row.tenant_id AND u.period = v_row.period AND u.feature = v_row.feature
        FOR UPDATE;
    SELECT * INTO v_row FROM public.ai_quota_reservations r WHERE r.id = v_row.id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'AI_RESERVATION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;

    IF p_status = 'ok' THEN
        -- 000094: expiry at the wall clock, under the lock. A late draft is discarded by the gateway (05b hand-off).
        IF v_row.expires_at <= clock_timestamp() THEN
            RAISE EXCEPTION 'AI_RESERVATION_EXPIRED' USING ERRCODE = 'P0001';
        END IF;
        UPDATE public.ai_usage_monthly u
           SET units = u.units + 1, updated_at = now()
         WHERE u.tenant_id = v_row.tenant_id AND u.period = v_row.period AND u.feature = v_row.feature;
    END IF;
    DELETE FROM public.ai_quota_reservations r WHERE r.id = v_row.id;

    INSERT INTO public.ai_calls (tenant_id, user_id, visit_id, feature, provider, model, region, prompt_version, input_tokens, output_tokens,
                                 latency_ms, status, error_class, pii_blocked, fabrication_drops, cost_estimate_paise)
    VALUES (v_row.tenant_id, v_uid, v_row.visit_id, v_row.feature, 'vertex', p_model, 'asia-south1', p_prompt_version,
            v_in, v_out,
            greatest(0, least(120000, coalesce(p_latency_ms, 0))),
            p_status, p_error_class, p_status = 'pii_blocked',
            greatest(0, least(100, coalesce(p_fabrication_drops, 0))),
            -- 000169 (L-1): the cost is the database's own estimate from the capped token counts, never the caller's number.
            private.ai_cost_paise(p_model, v_in, v_out))
    RETURNING id INTO v_id;

    RETURN jsonb_build_object('call_id', v_id, 'committed', p_status = 'ok');
END;
$$;
COMMENT ON FUNCTION public.ai_record_call(uuid, uuid, text, text, text, text, text, integer, integer, integer, integer, integer) IS
    'AI-04 (12B-01, AI §4.1 step 11; 000169): ends the caller''s own reservation for this visit and feature (ok: commits one unit, expiry at clock_timestamp(), AI_RESERVATION_EXPIRED; otherwise releases) and writes its metadata-only ai_calls row in the same transaction; tokens capped and the cost computed in SQL (the cost argument is ignored). Returns {call_id, committed}.';

CREATE OR REPLACE FUNCTION public.save_consultation_draft(
    p_tenant_id uuid,
    p_visit_id uuid,
    p_expected_version integer,
    p_patch jsonb,
    p_client_request_id uuid,
    p_ai_provenance jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_result jsonb;
    v_call_id uuid;
    v_call public.ai_calls;
    v_sections jsonb;
    v_key text;
    v_el jsonb;
    v_all boolean := false;
    v_existing jsonb;
    v_merged jsonb;
    v_mode text;
    v_role text;
    v_version integer;
BEGIN
    IF p_ai_provenance IS NULL OR jsonb_typeof(p_ai_provenance) = 'null' THEN
        RETURN private.save_consultation_draft_core(p_tenant_id, p_visit_id, p_expected_version, p_patch, p_client_request_id);
    END IF;

    -- The provenance shape first (nothing is written for a malformed one).
    IF jsonb_typeof(p_ai_provenance) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_ai_provenance) k WHERE k NOT IN ('ai_call_id', 'sections', 'all'))
       OR jsonb_typeof(p_ai_provenance -> 'ai_call_id') IS DISTINCT FROM 'string'
       OR (p_ai_provenance ->> 'ai_call_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR jsonb_typeof(p_ai_provenance -> 'sections') IS DISTINCT FROM 'object'
       OR (p_ai_provenance ? 'all' AND jsonb_typeof(p_ai_provenance -> 'all') <> 'boolean') THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_call_id := (p_ai_provenance ->> 'ai_call_id')::uuid;
    v_sections := p_ai_provenance -> 'sections';
    IF v_sections = '{}'::jsonb THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR v_key, v_el IN SELECT e.key, e.value FROM jsonb_each(v_sections) e LOOP
        IF v_key NOT IN ('complaints', 'examination', 'advice')
           OR jsonb_typeof(v_el) IS DISTINCT FROM 'string' OR (v_el #>> '{}') NOT IN ('as_is', 'edited') THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        -- 000169 (review 5): a section is claimed only with the field it fills in this patch (complaints -> chief_complaints,
        -- examination -> clinical_notes, advice -> advice).
        IF NOT p_patch ? (CASE v_key WHEN 'complaints' THEN 'chief_complaints' WHEN 'examination' THEN 'clinical_notes' ELSE 'advice' END) THEN
            RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
    END LOOP;
    v_all := coalesce((p_ai_provenance ->> 'all')::boolean, false);

    -- Every check and write of the save (000112/000116): actor, active clinic, consultations:edit, idempotency, locks, sealed record, version.
    v_result := private.save_consultation_draft_core(p_tenant_id, p_visit_id, p_expected_version, p_patch, p_client_request_id);
    IF coalesce((v_result ->> 'replayed')::boolean, false) THEN
        -- A replay wrote nothing the first time's provenance did not already write.
        RETURN v_result;
    END IF;

    -- The call: this visit's, this clinic's, the caller's own, ok and at most 2 hours old (locked: two saves of one call serialise).
    SELECT * INTO v_call
      FROM public.ai_calls c
     WHERE c.id = v_call_id AND c.tenant_id = p_tenant_id AND c.visit_id = p_visit_id AND c.user_id = v_uid
       AND c.status = 'ok' AND c.created_at > now() - INTERVAL '2 hours'
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'AI_PROVENANCE_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT n.ai_provenance INTO v_existing
      FROM public.clinical_notes n
     WHERE n.tenant_id = p_tenant_id AND n.visit_id = p_visit_id;
    v_merged := coalesce(v_existing, '{}'::jsonb)
        || jsonb_build_object(v_call_id::text, coalesce(v_existing -> v_call_id::text, '{}'::jsonb) || v_sections);
    IF octet_length(v_merged::text) > 8192 THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    -- The row's version trigger counts this write too: the answer carries the version after it (the saver's next expected version).
    UPDATE public.clinical_notes n SET ai_provenance = v_merged
     WHERE n.tenant_id = p_tenant_id AND n.visit_id = p_visit_id
    RETURNING n.draft_version INTO v_version;

    -- The call's acceptance: edited if any accepted section was edited; "Accept all" as-is is all; anything else partial.
    v_mode := CASE
        WHEN EXISTS (SELECT 1 FROM jsonb_each_text(v_merged -> v_call_id::text) e WHERE e.value = 'edited') THEN 'edited'
        -- 000169 (review 6): all three sections accepted as-is is all, however many clicks it took.
        WHEN v_all OR v_call.accepted = 'all'
             OR (SELECT count(*) FROM jsonb_each_text(v_merged -> v_call_id::text) e WHERE e.value = 'as_is') = 3 THEN 'all'
        ELSE 'partial' END;
    UPDATE public.ai_calls c SET accepted = v_mode WHERE c.id = v_call.id;

    SELECT m.role INTO v_role FROM public.memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = v_uid AND m.status = 'active';
    INSERT INTO public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, entity_id, metadata)
    VALUES (p_tenant_id, v_uid, v_role, 'ai.draft.accepted', 'visit', p_visit_id,
            jsonb_build_object('ai_call_id', v_call_id, 'sections', v_sections, 'accepted', v_mode));

    RETURN v_result || jsonb_build_object('ai_accepted', v_mode, 'draft_version', v_version);
END;
$$;
COMMENT ON FUNCTION public.save_consultation_draft(uuid, uuid, integer, jsonb, uuid, jsonb) IS
    'V2-09b 09B-01 (R-3), 09B-06a (S-4), V2-12B 000166/000169: saves the consult draft in one transaction (the 000116 body, private.save_consultation_draft_core: the keys present in p_patch are written to clinical_notes, visits and follow_ups, a waiting visit is started, consultation.draft_save is audited; consultations:edit; DRAFT_CONFLICT / DRAFT_LOCKED / INPUT_INVALID; idempotent by p_client_request_id; result visit_id, draft_version, started, replayed). With p_ai_provenance {ai_call_id, sections, all?} (12B-03, Rule H1) and not a replay, also: each section''s field must be in the patch; the call must be this visit''s, clinic''s and caller''s own, ok and at most 2 h old (AI_PROVENANCE_INVALID, the save rolls back); the sections are merged into clinical_notes.ai_provenance, ai_calls.accepted is set (edited / all / partial) and ai.draft.accepted is audited (ids and modes only); the result gains ai_accepted and the version after the provenance write.';

-- 3. visit references: RESTRICT, single column ---------------------------------------------------------------------------------------------------------
ALTER TABLE public.ai_quota_reservations DROP CONSTRAINT ai_quota_reservations_tenant_visit_fkey;
ALTER TABLE public.ai_quota_reservations
    ADD CONSTRAINT ai_quota_reservations_visit_id_fkey FOREIGN KEY (visit_id) REFERENCES public.visits (id) ON DELETE RESTRICT;
ALTER TABLE public.ai_calls DROP CONSTRAINT ai_calls_tenant_visit_fkey;
ALTER TABLE public.ai_calls
    ADD CONSTRAINT ai_calls_visit_id_fkey FOREIGN KEY (visit_id) REFERENCES public.visits (id) ON DELETE RESTRICT;
CREATE INDEX idx_ai_quota_reservations_visit_id ON public.ai_quota_reservations (visit_id);
CREATE INDEX idx_ai_calls_visit_id ON public.ai_calls (visit_id);

-- 4. ai_calls: owner or admin of the active clinic -----------------------------------------------------------------------------------------------------
DROP POLICY ai_calls_owner_select ON public.ai_calls;
CREATE POLICY ai_calls_billing_select ON public.ai_calls
  FOR SELECT TO authenticated
  USING (tenant_id IN (SELECT authz.billing_tenant_ids()) AND tenant_id IN (SELECT authz.full_tenant_ids()));

-- 5. (CI hosted-dump drift) the two closed-list CHECKs of ai_calls as anchored patterns: a varchar `IN (...)` list does not survive a dump and
--    restore in the same text, so the drift tool reported it. Same allowed values.
ALTER TABLE public.ai_calls DROP CONSTRAINT ai_calls_status_check;
ALTER TABLE public.ai_calls
    ADD CONSTRAINT ai_calls_status_check CHECK (status ~ '^(ok|invalid_output|provider_error|timeout|pii_blocked|discarded|expired)$');
ALTER TABLE public.ai_calls DROP CONSTRAINT ai_calls_accepted_check;
ALTER TABLE public.ai_calls ADD CONSTRAINT ai_calls_accepted_check CHECK (accepted ~ '^(none|partial|all|edited)$');
