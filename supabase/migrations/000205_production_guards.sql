-- Migration: 000205_production_guards.sql
-- V2-15 plan 15-01 (production environment as code; 15-PLAN migrations note "only DB-side guards, e.g. a refusal of
-- test-mode plan ids when platform_settings.environment = 'production'"). Expand only: one new column with a default, two
-- new triggers, one predicate, one platform RPC. No data change on any existing database; no PO value in this file.
--
-- 1. public.platform_settings.environment: which deployment this database serves ('local' | 'staging' | 'production').
--    Default 'local', so every local stack, CI database and the existing staging project keep working unchanged (staging
--    may stay 'local' or be marked 'staging'; nothing reads 'staging' yet). Production is marked once, by the PO, in
--    docs/runbooks/production-bootstrap.sql, through platform.set_environment (3), never by a migration.
-- 2. private.provider_plan_id_looks_test(id): true for a provider plan id that cannot be a live Razorpay plan id:
--    not of the Razorpay plan shape `plan_<8-40 letters/digits>`, or carrying a test marker (test, fake, synth, dummy,
--    sample, example, mock, stub; case-insensitive). HONEST LIMIT: Razorpay issues test-mode and live-mode plan ids with
--    the same `plan_` prefix and shape, so the database cannot tell a real test-mode id from a live one; this refuses the
--    ids our seeds, fixtures and runbook placeholders use and obvious paste errors. The compensating controls are outside
--    the database: the env schema refuses an rzp_test_ key in production (lib/env.ts), the readiness checker reports the
--    key mode, and the bootstrap runbook has the PO fetch the plan with the LIVE key (a test-mode id answers 400 there).
-- 3. Trigger plan_prices_production_guard (BEFORE INSERT OR UPDATE OF provider_plan_id ON public.plan_prices): while
--    environment = 'production', a test-looking provider_plan_id is refused (P0001 PROVIDER_PLAN_ID_NOT_LIVE), whatever
--    the path (platform.create_plan_price, the portal wrapper, a direct insert in the SQL editor).
-- 4. Trigger platform_settings_environment_guard (BEFORE UPDATE OF environment ON public.platform_settings), on every path:
--    - one-way: a database marked 'production' never leaves it (P0001 ENVIRONMENT_ONE_WAY);
--    - becoming 'production' is refused while any plan_prices row holds a test-looking provider_plan_id
--      (P0001 PROVIDER_PLAN_ID_NOT_LIVE), so the state "production with a test plan id" cannot be reached through it.
-- 5. platform.set_environment(p_environment, p_reason, p_actor): the audited setter. Actor rule of every platform.* RPC
--    (private.platform_actor, SUB §8.1): a JWT caller must be an active platform admin with an aal2 session (p_actor is
--    ignored, channel ui); postgres / service_role must name an active admin in p_actor (channel sql: the bootstrap SQL).
--    Accepts only 'staging' or 'production' (there is no path back to 'local'); the same value again is a no-op that writes
--    nothing; a change writes one platform_audit_log row (settings.set_environment, reason, before, after). Grants as the
--    other platform.* writes: no PUBLIC / anon; authenticated and service_role.
-- The two trigger functions are SECURITY INVOKER: every writer of plan_prices / platform_settings (the definer RPCs, postgres,
-- service_role) can read both tables, and a writer that could not would be refused (fail closed).
-- Proof: supabase/tests/database/production_guards.test.sql.

-- 1. -----------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.platform_settings
    ADD COLUMN environment text NOT NULL DEFAULT 'local'
        CONSTRAINT platform_settings_environment_check CHECK (environment IN ('local', 'staging', 'production'));
COMMENT ON COLUMN public.platform_settings.environment IS
    'V2-15 15-01: the deployment this database serves (local | staging | production). Default local; set only through platform.set_environment; production is one-way (platform_settings_environment_guard).';

-- 2. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.provider_plan_id_looks_test(p_id text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  select p_id is not null
     and (p_id !~ '^plan_[A-Za-z0-9]{8,40}$'
          or p_id ~* '(test|fake|synth|dummy|sample|example|mock|stub)')
$$;
REVOKE EXECUTE ON FUNCTION private.provider_plan_id_looks_test(text) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION private.provider_plan_id_looks_test(text) IS
    'V2-15 15-01: true when a provider plan id cannot be a live Razorpay plan id (not plan_<8-40 alphanumerics>, or a test marker). Test- and live-mode Razorpay ids share one shape: this cannot tell them apart (see 000205 header).';

-- 3. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.plan_prices_production_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF NEW.provider_plan_id IS NOT NULL
       AND private.provider_plan_id_looks_test(NEW.provider_plan_id)
       AND EXISTS (SELECT 1 FROM public.platform_settings s WHERE s.id AND s.environment = 'production') THEN
        RAISE 'PROVIDER_PLAN_ID_NOT_LIVE' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION private.plan_prices_production_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER plan_prices_production_guard
    BEFORE INSERT OR UPDATE OF provider_plan_id ON public.plan_prices
    FOR EACH ROW EXECUTE FUNCTION private.plan_prices_production_guard();

-- 4. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION private.platform_settings_environment_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF NEW.environment IS DISTINCT FROM OLD.environment THEN
        IF OLD.environment = 'production' THEN
            RAISE 'ENVIRONMENT_ONE_WAY' USING ERRCODE = 'P0001';
        END IF;
        IF NEW.environment = 'production' AND EXISTS (
            SELECT 1 FROM public.plan_prices pp WHERE private.provider_plan_id_looks_test(pp.provider_plan_id)
        ) THEN
            RAISE 'PROVIDER_PLAN_ID_NOT_LIVE' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION private.platform_settings_environment_guard() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER platform_settings_environment_guard
    BEFORE UPDATE OF environment ON public.platform_settings
    FOR EACH ROW EXECUTE FUNCTION private.platform_settings_environment_guard();

-- 5. -----------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.set_environment(p_environment text, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS public.platform_settings
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    v_before public.platform_settings;
    v_after public.platform_settings;
BEGIN
    SELECT a.actor, a.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) a;
    PERFORM set_config('lock_timeout', '5s', true);
    v_reason := private.platform_reason(p_reason);
    IF p_environment IS NULL OR p_environment NOT IN ('staging', 'production') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;

    SELECT * INTO v_before FROM public.platform_settings s WHERE s.id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SETTINGS_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_before.environment = p_environment THEN
        RETURN v_before;
    END IF;

    -- The guard trigger (4) refuses leaving production and becoming production with a test-looking plan id.
    UPDATE public.platform_settings s SET environment = p_environment, updated_at = now() WHERE s.id
    RETURNING s.* INTO v_after;

    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'settings.set_environment', NULL,
            jsonb_build_object('reason', v_reason, 'before', v_before.environment, 'after', v_after.environment));
    RETURN v_after;
END;
$$;
REVOKE EXECUTE ON FUNCTION platform.set_environment(text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.set_environment(text, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.set_environment(text, text, uuid) IS
    'V2-15 15-01: marks this database staging or production (aal2 platform admin, or postgres/service_role with an admin p_actor); audited; production is one-way.';
