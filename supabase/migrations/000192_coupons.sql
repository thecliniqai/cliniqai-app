-- V2-13b 13B-06 (SUB-COUPON-01/02/03/07; SUBSCRIPTIONS_AND_PLANS §14.2-§14.6, §14.10; plan D-10, D-15; threat T-13B-08): coupons.
-- One server-validated code per subscription defers or discounts debits; no stacking; caps hold under concurrency.
--
-- 1. platform_settings.offer_coupons_enabled (D-15, §14.10 item 7; default false): percent/amount coupons need it on.
-- 2. tenant_subscriptions.funded_until / funded_by: the deferred first debit of a free-cycles or UAT coupon (the provider
--    subscription's start_at). T1 keeps the trial to its natural anchor; the tick moves trialing (or active) at its end into a
--    coupon-funded active period to funded_until (`FUND`, §14.4 "State and entitlements"); access runs to funded_until + buffer
--    while a charge is scheduled there, to the period end with no buffer once cancelled (§14.6).
-- 3. Tables in billing_internal (no Data API exposure, no tenant access; 13B-NOTES E-53): coupons (kind CHECKs per §14.3),
--    coupon_applicability (empty = fail closed), coupon_codes (normalised upper case, UNIQUE; no citext: the stored form is already
--    normalised, E-54), coupon_provider_offers (one per coupon, price and supply type), coupon_redemptions (partial unique
--    (tenant_id) WHERE status IN ('reserved','applied') = no stacking; tenant FK CASCADE, saas_invoices.coupon_redemption_id
--    RESTRICT keeps every invoiced redemption: statutory survivors with the invoices, §6.6).
-- 4. Pricing (billing_internal.coupon_pricing, TS twin lib/billing/coupon-pricing.ts): discount on the GST-exclusive base,
--    half-up; GST on the taxable value for BOTH supply types; flat offer = charge − discounted total per supply type (§14.4).
-- 5. Redemption: billing_internal.coupon_eligibility (window, status, assigned email, applicability, min base, offers + switch,
--    global / per-code / per-owner / per-tenant caps counting reservations, first_subscription_only); coupon_reserve (checkout:
--    the coupon and code rows locked FOR UPDATE before the caps are counted: the reservation lock, T-13B-08); coupon_preview
--    (no reservation; the per-clinic limiter `coupon.tenant`, 20 per day); coupon_terms (start_at shift, offer, first amount).
--    begin_checkout links the reservation to the created provider subscription and stores funded_until; apply_provider_state
--    applies it with T1 (or T2) in the same transaction (UAT grants become tenant_entitlement_overrides expiring at free_until);
--    checkout_expired and billing.housekeeping release stale reservations; a subscription entering `expired` forfeits a live one.
-- 6. Charges: issue_invoice writes the discount line of a discounted cycle (taxable = gross − discount, label = coupon name and
--    cycle, never the code), compares the captured amount with the discounted expected total (mismatch → finding + alert, invoice
--    from the captured amount, cycle not counted) and counts cycles; a free-time coupon ends at the first charge.
-- 7. platform.* RPCs (SQL first, §8.1 actor rule, platform_audit_log): create_coupon, generate_codes (returns the codes once),
--    register_provider_offer (refuses an amount other than the computed one), set_coupon_status (percent/amount need both offers
--    and the switch), apply_coupon_to_tenant (before checkout: an admin reservation used at checkout; after the mandate: a
--    re-confirm task, the owner's "Re-confirm AutoPay" replacement, §14.5 step 6), revoke_redemption.
-- 8. The owner's view: my_billing_overview gains funded_until / funded_by and a `coupon` object (name, kind, dates, cycles,
--    re-confirm flag) without the code or any id. Owner replacement terms (resume / change method carry, re-confirm) and the
--    checkout reservation are reached through public.billing_coupon_system (service role, features/subscriptions/system.ts).
-- 9. Rate limits: coupon.user and coupon.ip (5 per 15 minutes, §14.5 step 2) and the internal coupon.tenant (20 per day).
-- 10. Notices and the debit_without_gstin alert read the real next debit (funded_until while a free period is ahead).

-- 1. ---------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.platform_settings ADD COLUMN offer_coupons_enabled boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.platform_settings.offer_coupons_enabled IS
    '13B-06 (D-15, SUB §14.10 item 7): percent/amount coupons (Razorpay flat offers) can be created and enabled only while true; stays false until the PO passes the Razorpay test-mode checklist (§14.9).';

-- 2. ---------------------------------------------------------------------------------------------------------------------------
ALTER TABLE public.tenant_subscriptions
    ADD COLUMN funded_until timestamptz,
    ADD COLUMN funded_by text CHECK (funded_by IS NULL OR funded_by = 'coupon');
COMMENT ON COLUMN public.tenant_subscriptions.funded_until IS
    '13B-06 (SUB §14.4): the deferred first debit of a free-cycles / UAT coupon (the provider start_at). The trial ends at its natural anchor; the tick then runs an active, coupon-funded period to this instant.';
COMMENT ON COLUMN public.tenant_subscriptions.funded_by IS
    '13B-06: coupon while the current active period is a free coupon period (no debit); cleared when a paid period applies.';

ALTER TABLE public.tenant_subscriptions DROP CONSTRAINT tenant_subscriptions_pending_mode_check;
ALTER TABLE public.tenant_subscriptions ADD CONSTRAINT tenant_subscriptions_pending_mode_check
    CHECK (pending_mode IS NULL OR pending_mode IN ('resume', 'change_method', 'repurchase', 'reconfirm'));

-- 3. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE billing_internal.coupons (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 60 AND name !~ '[\r\n]'),
    purpose text NOT NULL CHECK (purpose IN ('marketing', 'uat', 'goodwill', 'partner')),
    kind text NOT NULL CHECK (kind IN ('percent', 'amount', 'free_cycles', 'trial_extension', 'uat')),
    percent_bp integer,
    amount_off_paise bigint,
    free_cycles integer,
    trial_extra_days integer,
    free_until timestamptz,
    duration text NOT NULL CHECK (duration IN ('once', 'repeating', 'forever')),
    duration_cycles integer,
    currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
    valid_from timestamptz NOT NULL,
    valid_to timestamptz NOT NULL,
    max_redemptions integer CHECK (max_redemptions IS NULL OR max_redemptions >= 1),
    max_per_owner integer NOT NULL DEFAULT 1 CHECK (max_per_owner >= 1),
    max_per_tenant integer NOT NULL DEFAULT 1 CHECK (max_per_tenant >= 1),
    first_subscription_only boolean NOT NULL DEFAULT true,
    min_base_amount_paise bigint CHECK (min_base_amount_paise IS NULL OR min_base_amount_paise >= 0),
    grant_entitlements jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(grant_entitlements) = 'array' AND jsonb_array_length(grant_entitlements) <= 10),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT coupons_window CHECK (valid_to > valid_from),
    -- SUB §14.3: exactly the fields of the kind are set.
    CONSTRAINT coupons_kind_fields CHECK (
        (kind = 'percent' AND percent_bp BETWEEN 1 AND 9900 AND amount_off_paise IS NULL AND free_cycles IS NULL
            AND trial_extra_days IS NULL AND free_until IS NULL)
        OR (kind = 'amount' AND amount_off_paise >= 1 AND percent_bp IS NULL AND free_cycles IS NULL AND trial_extra_days IS NULL
            AND free_until IS NULL)
        OR (kind = 'free_cycles' AND free_cycles BETWEEN 1 AND 12 AND duration = 'repeating' AND duration_cycles = free_cycles
            AND percent_bp IS NULL AND amount_off_paise IS NULL AND trial_extra_days IS NULL AND free_until IS NULL)
        OR (kind = 'trial_extension' AND trial_extra_days BETWEEN 1 AND 90 AND duration = 'once' AND percent_bp IS NULL
            AND amount_off_paise IS NULL AND free_cycles IS NULL AND free_until IS NULL)
        OR (kind = 'uat' AND free_until IS NOT NULL AND free_until <= valid_to + interval '12 months' AND duration = 'once'
            AND percent_bp IS NULL AND amount_off_paise IS NULL AND free_cycles IS NULL AND trial_extra_days IS NULL)),
    CONSTRAINT coupons_duration_cycles CHECK ((duration = 'repeating') = (duration_cycles IS NOT NULL)
                                             AND (duration_cycles IS NULL OR duration_cycles BETWEEN 1 AND 120)),
    CONSTRAINT coupons_grants_uat_only CHECK (kind = 'uat' OR grant_entitlements = '[]'::jsonb)
);
COMMENT ON TABLE billing_internal.coupons IS
    '13B-06 (SUB §14.3): coupon campaigns. Never deleted (archived instead); no tenant access; written only by the platform.* coupon RPCs.';

CREATE TABLE billing_internal.coupon_applicability (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    coupon_id uuid NOT NULL REFERENCES billing_internal.coupons (id) ON DELETE RESTRICT,
    plan_id uuid REFERENCES public.plans (id) ON DELETE RESTRICT,
    plan_price_id uuid REFERENCES public.plan_prices (id) ON DELETE RESTRICT,
    billing_model text CHECK (billing_model IS NULL OR billing_model = 'flat_recurring'),
    CONSTRAINT coupon_applicability_one CHECK (num_nonnulls(plan_id, plan_price_id, billing_model) = 1)
);
CREATE INDEX idx_coupon_applicability_coupon ON billing_internal.coupon_applicability (coupon_id);
CREATE INDEX idx_coupon_applicability_plan ON billing_internal.coupon_applicability (plan_id);
CREATE INDEX idx_coupon_applicability_price ON billing_internal.coupon_applicability (plan_price_id);

CREATE TABLE billing_internal.coupon_codes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    coupon_id uuid NOT NULL REFERENCES billing_internal.coupons (id) ON DELETE RESTRICT,
    -- Stored normalised (upper case, no spaces or hyphens): `uat-ab12` and `UATAB12` are the same code (UNIQUE).
    code text NOT NULL UNIQUE CHECK (code ~ '^[0-9A-Z]{4,32}$'),
    batch_id uuid,
    single_use boolean NOT NULL DEFAULT true,
    max_redemptions integer CHECK (max_redemptions IS NULL OR max_redemptions >= 1),
    assigned_email text CHECK (assigned_email IS NULL OR (assigned_email = lower(assigned_email) AND char_length(assigned_email) <= 254
                                                       AND assigned_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_coupon_codes_coupon ON billing_internal.coupon_codes (coupon_id);
COMMENT ON TABLE billing_internal.coupon_codes IS
    '13B-06 (SUB §14.3): bearer codes of a campaign; never listable by any API role; returned once by platform.generate_codes.';

CREATE TABLE billing_internal.coupon_provider_offers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    coupon_id uuid NOT NULL REFERENCES billing_internal.coupons (id) ON DELETE RESTRICT,
    plan_price_id uuid NOT NULL REFERENCES public.plan_prices (id) ON DELETE RESTRICT,
    supply_type text NOT NULL CHECK (supply_type IN ('intra', 'inter')),
    provider text NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
    provider_offer_id text NOT NULL CHECK (provider_offer_id ~ '^[A-Za-z0-9_]{1,64}$'),
    offer_amount_paise bigint NOT NULL CHECK (offer_amount_paise >= 1),
    redemption_type text NOT NULL CHECK (redemption_type IN ('single_use', 'limited_cycles', 'forever')),
    cycles integer CHECK (cycles IS NULL OR cycles BETWEEN 1 AND 120),
    registered_by uuid NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT now(),
    verified_at timestamptz,
    CONSTRAINT coupon_provider_offers_one UNIQUE (coupon_id, plan_price_id, supply_type)
);
CREATE INDEX idx_coupon_provider_offers_price ON billing_internal.coupon_provider_offers (plan_price_id);
CREATE INDEX idx_coupon_provider_offers_offer ON billing_internal.coupon_provider_offers (provider_offer_id);

CREATE TABLE billing_internal.coupon_redemptions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    coupon_id uuid NOT NULL REFERENCES billing_internal.coupons (id) ON DELETE RESTRICT,
    coupon_code_id uuid NOT NULL REFERENCES billing_internal.coupon_codes (id) ON DELETE RESTRICT,
    tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
    owner_user_id uuid,
    plan_price_id uuid REFERENCES public.plan_prices (id) ON DELETE RESTRICT,
    provider_subscription_id text CHECK (provider_subscription_id IS NULL OR provider_subscription_id ~ '^[A-Za-z0-9_]{1,64}$'),
    channel text NOT NULL CHECK (channel IN ('checkout', 'admin')),
    applied_by uuid,
    status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'applied', 'ended', 'released', 'forfeited', 'revoked')),
    reserved_until timestamptz,
    reconfirm boolean NOT NULL DEFAULT false,
    supply_type text CHECK (supply_type IS NULL OR supply_type IN ('intra', 'inter')),
    offer_id text CHECK (offer_id IS NULL OR offer_id ~ '^[A-Za-z0-9_]{1,64}$'),
    discount_base_paise bigint NOT NULL DEFAULT 0 CHECK (discount_base_paise >= 0),
    cycles_total integer CHECK (cycles_total IS NULL OR cycles_total >= 1),
    cycles_used integer NOT NULL DEFAULT 0 CHECK (cycles_used >= 0),
    start_at timestamptz,
    free_until timestamptz,
    start_at_shift interval,
    reserved_at timestamptz NOT NULL DEFAULT now(),
    applied_at timestamptz,
    ends_at timestamptz,
    reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1)
);
-- SUB §14.2: one coupon per subscription, no stacking.
CREATE UNIQUE INDEX uq_coupon_redemptions_live ON billing_internal.coupon_redemptions (tenant_id) WHERE status IN ('reserved', 'applied');
CREATE INDEX idx_coupon_redemptions_tenant ON billing_internal.coupon_redemptions (tenant_id, status);
CREATE INDEX idx_coupon_redemptions_coupon ON billing_internal.coupon_redemptions (coupon_id, status);
CREATE INDEX idx_coupon_redemptions_code ON billing_internal.coupon_redemptions (coupon_code_id, status);
CREATE INDEX idx_coupon_redemptions_owner ON billing_internal.coupon_redemptions (owner_user_id);
CREATE INDEX idx_coupon_redemptions_price ON billing_internal.coupon_redemptions (plan_price_id);
COMMENT ON TABLE billing_internal.coupon_redemptions IS
    '13B-06 (SUB §14.3): a coupon on a clinic: reserved → applied → ended, or released / forfeited / revoked. Written only by billing_internal and platform.* functions. Invoiced redemptions survive a purge with their invoices (FK RESTRICT from saas_invoices).';

ALTER TABLE public.saas_invoices
    ADD CONSTRAINT saas_invoices_coupon_redemption_fk FOREIGN KEY (coupon_redemption_id)
        REFERENCES billing_internal.coupon_redemptions (id) ON DELETE RESTRICT;
CREATE INDEX idx_saas_invoices_coupon_redemption ON public.saas_invoices (coupon_redemption_id);

ALTER TABLE billing_internal.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_internal.coupon_applicability ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_internal.coupon_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_internal.coupon_provider_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_internal.coupon_redemptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_internal.coupons, billing_internal.coupon_applicability, billing_internal.coupon_codes,
    billing_internal.coupon_provider_offers, billing_internal.coupon_redemptions FROM PUBLIC, anon, authenticated, service_role;
-- The service role reads redemptions (jobs, specs); codes and campaigns stay behind the functions.
GRANT SELECT ON billing_internal.coupon_redemptions TO service_role;

-- 4. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION billing_internal.normalise_code(p_code text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
    SELECT upper(regexp_replace(coalesce(p_code, ''), '[\s-]', '', 'g'))
$$;
REVOKE ALL ON FUNCTION billing_internal.normalise_code(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.normalise_code(text) TO service_role;

-- The IST calendar month shift of SUB §14.4 (10:00 IST anchors stay at 10:00 IST; 31 Jan + 1 month = 28/29 Feb).
CREATE FUNCTION billing_internal.add_ist_months(p_at timestamptz, p_months integer)
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT ((p_at AT TIME ZONE 'Asia/Kolkata') + make_interval(months => p_months)) AT TIME ZONE 'Asia/Kolkata'
$$;
REVOKE ALL ON FUNCTION billing_internal.add_ist_months(timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.add_ist_months(timestamptz, integer) TO service_role;

CREATE FUNCTION billing_internal.coupon_pricing(p_kind text, p_percent_bp integer, p_amount_off bigint, p_base bigint, p_rate_bp integer,
                                                p_charge bigint)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
    v_discount bigint;
    v_taxable bigint;
    ti record;
    te record;
    v_intra bigint;
    v_inter bigint;
BEGIN
    v_discount := CASE p_kind WHEN 'percent' THEN round(p_base * p_percent_bp / 10000.0)::bigint
                              WHEN 'amount' THEN p_amount_off ELSE 0 END;
    v_taxable := p_base - coalesce(v_discount, 0);
    IF v_taxable < 0 THEN
        RETURN jsonb_build_object('valid', false, 'discount_base', v_discount);
    END IF;
    SELECT * INTO ti FROM billing_internal.tax_split(v_taxable, p_rate_bp, true);
    SELECT * INTO te FROM billing_internal.tax_split(v_taxable, p_rate_bp, false);
    v_intra := v_taxable + ti.cgst + ti.sgst;
    v_inter := v_taxable + te.igst;
    RETURN jsonb_build_object(
        'discount_base', v_discount, 'taxable', v_taxable,
        'total_intra', v_intra, 'total_inter', v_inter,
        'offer_intra', p_charge - v_intra, 'offer_inter', p_charge - v_inter,
        -- Razorpay offers apply only while the chargeable amount stays above ₹1 (SUB §14.1).
        'valid', least(v_intra, v_inter) > 100 AND (p_kind NOT IN ('percent', 'amount') OR least(p_charge - v_intra, p_charge - v_inter) >= 1));
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.coupon_pricing(text, integer, bigint, bigint, integer, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.coupon_pricing(text, integer, bigint, bigint, integer, bigint) TO service_role;
COMMENT ON FUNCTION billing_internal.coupon_pricing(text, integer, bigint, bigint, integer, bigint) IS
    '13B-06 (SUB §14.4): a percent/amount discount on the GST-exclusive base (half-up), GST on the taxable value for both supply types, the flat offer per supply type (charge − discounted total). lib/billing/coupon-pricing.ts is the TypeScript twin. 20 % → 141506 both; 50 % → 88442 intra / 88441 inter.';

CREATE FUNCTION billing_internal.supply_type(p_tenant uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    -- The place of supply exactly as issue_invoice decides it (the billing profile's state, else the supplier's).
    SELECT CASE WHEN coalesce(b.state_code, ps.supplier_state, '97') IS NOT DISTINCT FROM ps.supplier_state THEN 'intra' ELSE 'inter' END
      FROM (SELECT 1) one
      LEFT JOIN public.billing_profiles b ON b.tenant_id = p_tenant
      LEFT JOIN public.platform_settings ps ON ps.id
$$;
REVOKE ALL ON FUNCTION billing_internal.supply_type(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.supply_type(uuid) TO service_role;

-- The purchasable Standard price at p_now (the one my_billing_overview offers).
CREATE FUNCTION billing_internal.standard_price(p_now timestamptz)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT pp.id FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id
     WHERE p.code = 'standard' AND p.kind = 'base' AND p.purchasable AND p.status = 'active'
       AND pp.active_from <= p_now AND (pp.active_until IS NULL OR pp.active_until > p_now)
     ORDER BY pp.active_from DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION billing_internal.standard_price(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.standard_price(timestamptz) TO service_role;

-- 5. ---------------------------------------------------------------------------------------------------------------------------
-- The terms of a coupon for a price, a supply type and the unshifted first-charge instant (trial anchor or now).
CREATE FUNCTION billing_internal.coupon_terms(p_coupon uuid, p_price uuid, p_supply text, p_base timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    c billing_internal.coupons;
    pp public.plan_prices;
    v_pricing jsonb;
    v_start timestamptz;
    v_funded timestamptz;
    v_offer text;
    v_first bigint;
    v_cycles integer;
BEGIN
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = p_coupon;
    SELECT * INTO pp FROM public.plan_prices x WHERE x.id = p_price;
    IF c.id IS NULL OR pp.id IS NULL THEN
        RETURN NULL;
    END IF;
    v_pricing := billing_internal.coupon_pricing(c.kind, c.percent_bp, c.amount_off_paise, pp.base_amount_paise, pp.tax_rate_bp,
                                                 pp.charge_amount_paise);
    v_start := CASE c.kind
        WHEN 'free_cycles' THEN billing_internal.add_ist_months(p_base, c.free_cycles)
        WHEN 'trial_extension' THEN p_base + make_interval(days => c.trial_extra_days)
        WHEN 'uat' THEN greatest(p_base, c.free_until)
        ELSE p_base END;
    v_funded := CASE WHEN c.kind IN ('free_cycles', 'uat') AND v_start > p_base THEN v_start END;
    IF c.kind IN ('percent', 'amount') THEN
        SELECT o.provider_offer_id INTO v_offer FROM billing_internal.coupon_provider_offers o
         WHERE o.coupon_id = c.id AND o.plan_price_id = pp.id AND o.supply_type = p_supply;
        v_first := (v_pricing ->> CASE WHEN p_supply = 'intra' THEN 'total_intra' ELSE 'total_inter' END)::bigint;
        v_cycles := CASE c.duration WHEN 'once' THEN 1 WHEN 'repeating' THEN c.duration_cycles END;
    ELSE
        v_first := pp.charge_amount_paise;
        v_cycles := CASE WHEN c.kind = 'free_cycles' THEN c.free_cycles ELSE 1 END;
    END IF;
    RETURN jsonb_build_object(
        'coupon_id', c.id, 'name', c.name, 'kind', c.kind, 'duration', c.duration, 'supply_type', p_supply,
        'plan_price_id', pp.id, 'base_start', p_base, 'start_at', v_start, 'funded_until', v_funded,
        'start_at_shift', (v_start - p_base)::text, 'offer_id', v_offer,
        'discount_base', CASE WHEN c.kind IN ('percent', 'amount') THEN (v_pricing ->> 'discount_base')::bigint ELSE 0 END,
        'taxable', CASE WHEN c.kind IN ('percent', 'amount') THEN (v_pricing ->> 'taxable')::bigint ELSE pp.base_amount_paise END,
        'cycles_total', v_cycles, 'first_amount', v_first, 'charge_paise', pp.charge_amount_paise, 'base_paise', pp.base_amount_paise,
        'free_cycles', c.free_cycles, 'trial_extra_days', c.trial_extra_days, 'free_until', c.free_until,
        'pricing_valid', (v_pricing ->> 'valid')::boolean);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.coupon_terms(uuid, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.coupon_terms(uuid, uuid, text, timestamptz) TO service_role;

-- NULL = eligible; otherwise `invalid` (the uniform refusal) or `already_used` (this owner already redeemed this coupon).
-- The caller holds the coupon and code row locks when it is about to reserve (the caps then count reservations safely).
CREATE FUNCTION billing_internal.coupon_eligibility(p_coupon uuid, p_code uuid, p_tenant uuid, p_owner uuid, p_price uuid,
                                                     p_now timestamptz)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    c billing_internal.coupons;
    k billing_internal.coupon_codes;
    pp record;
    v_email text;
    v_pricing jsonb;
    v_n integer;
BEGIN
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = p_coupon;
    SELECT * INTO k FROM billing_internal.coupon_codes x WHERE x.id = p_code AND x.coupon_id = p_coupon;
    IF c.id IS NULL OR k.id IS NULL OR c.status <> 'active' OR k.status <> 'active'
       OR p_now < c.valid_from OR p_now >= c.valid_to OR (k.expires_at IS NOT NULL AND p_now >= k.expires_at) THEN
        RETURN 'invalid';
    END IF;
    IF k.assigned_email IS NOT NULL THEN
        SELECT lower(btrim(u.email)) INTO v_email FROM auth.users u WHERE u.id = p_owner;
        IF v_email IS DISTINCT FROM k.assigned_email THEN
            RETURN 'invalid';
        END IF;
    END IF;
    SELECT x.id, x.plan_id, x.billing_model, x.base_amount_paise, x.tax_rate_bp, x.charge_amount_paise INTO pp
      FROM public.plan_prices x WHERE x.id = p_price;
    IF pp.id IS NULL OR pp.billing_model <> 'flat_recurring'
       OR NOT EXISTS (SELECT 1 FROM billing_internal.coupon_applicability a
                       WHERE a.coupon_id = c.id
                         AND (a.plan_price_id = pp.id OR a.plan_id = pp.plan_id OR a.billing_model = pp.billing_model))
       OR (c.min_base_amount_paise IS NOT NULL AND pp.base_amount_paise < c.min_base_amount_paise) THEN
        RETURN 'invalid';
    END IF;
    IF c.kind IN ('percent', 'amount') THEN
        v_pricing := billing_internal.coupon_pricing(c.kind, c.percent_bp, c.amount_off_paise, pp.base_amount_paise, pp.tax_rate_bp,
                                                     pp.charge_amount_paise);
        IF NOT coalesce((SELECT ps.offer_coupons_enabled FROM public.platform_settings ps WHERE ps.id), false)
           OR NOT coalesce((v_pricing ->> 'valid')::boolean, false)
           OR (SELECT count(*) FROM billing_internal.coupon_provider_offers o
                WHERE o.coupon_id = c.id AND o.plan_price_id = pp.id) < 2 THEN
            RETURN 'invalid';
        END IF;
    END IF;

    -- Caps (SUB §14.2): every redemption that holds a slot counts, reservations included; a released one frees it. This clinic's
    -- own live reservation of this same code is the one being re-used, not a second slot.
    IF c.max_redemptions IS NOT NULL THEN
        SELECT count(*) INTO v_n FROM billing_internal.coupon_redemptions r
         WHERE r.coupon_id = c.id AND r.status <> 'released'
           AND NOT (r.tenant_id = p_tenant AND r.status = 'reserved' AND r.coupon_code_id = k.id);
        IF v_n >= c.max_redemptions THEN
            RETURN 'invalid';
        END IF;
    END IF;
    SELECT count(*) INTO v_n FROM billing_internal.coupon_redemptions r
     WHERE r.coupon_code_id = k.id AND r.status <> 'released'
       AND NOT (r.tenant_id = p_tenant AND r.status = 'reserved');
    IF (k.single_use AND v_n >= 1) OR (k.max_redemptions IS NOT NULL AND v_n >= k.max_redemptions) THEN
        RETURN 'invalid';
    END IF;
    SELECT count(*) INTO v_n FROM billing_internal.coupon_redemptions r
     WHERE r.coupon_id = c.id AND r.tenant_id = p_tenant AND r.status <> 'released'
       AND NOT (r.status = 'reserved' AND r.coupon_code_id = k.id);
    IF v_n >= c.max_per_tenant THEN
        RETURN 'invalid';
    END IF;
    IF c.first_subscription_only AND (
           EXISTS (SELECT 1 FROM billing_internal.billing_owner_ledger l WHERE l.owner_user_id = p_owner AND l.first_charge_at IS NOT NULL)
           OR EXISTS (SELECT 1 FROM public.saas_payments sp WHERE sp.tenant_id = p_tenant AND sp.status IN ('captured', 'refunded')
                                                              AND sp.amount_paise > 500)
           OR EXISTS (SELECT 1 FROM billing_internal.coupon_redemptions r
                       WHERE (r.owner_user_id = p_owner OR r.tenant_id = p_tenant) AND r.coupon_id <> c.id
                         AND r.status IN ('applied', 'ended', 'forfeited', 'revoked'))) THEN
        RETURN 'invalid';
    END IF;
    SELECT count(*) INTO v_n FROM billing_internal.coupon_redemptions r
     WHERE r.coupon_id = c.id AND r.owner_user_id = p_owner AND r.status <> 'released'
       AND NOT (r.tenant_id = p_tenant AND r.status = 'reserved' AND r.coupon_code_id = k.id);
    IF v_n >= c.max_per_owner THEN
        RETURN 'already_used';
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.coupon_eligibility(uuid, uuid, uuid, uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.coupon_eligibility(uuid, uuid, uuid, uuid, uuid, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.coupon_eligibility(uuid, uuid, uuid, uuid, uuid, timestamptz) IS
    '13B-06 (SUB §14.2): NULL when the code may be redeemed by this owner on this clinic and price; `invalid` (uniform) or `already_used` (this owner, this coupon). Counts reservations in every cap.';

-- The unshifted first charge of a checkout: the SUB §4 trial anchor for a trial-eligible clinic, else now (immediate start).
CREATE FUNCTION billing_internal.checkout_base_start(p_tenant uuid, p_price uuid, p_now timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT CASE WHEN s.trial_eligible
                THEN (((p_now AT TIME ZONE 'Asia/Kolkata')::date + coalesce(nullif(pl.trial_days, 0), 14)) + time '10:00') AT TIME ZONE 'Asia/Kolkata'
                ELSE p_now END
      FROM public.tenant_subscriptions s
      LEFT JOIN public.plan_prices pp ON pp.id = p_price
      LEFT JOIN public.plans pl ON pl.id = pp.plan_id
     WHERE s.tenant_id = p_tenant
$$;
REVOKE ALL ON FUNCTION billing_internal.checkout_base_start(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.checkout_base_start(uuid, uuid, timestamptz) TO service_role;

CREATE FUNCTION billing_internal.signup_open()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT coalesce((SELECT ps.public_signup_open AND ps.supplier_gstin IS NOT NULL FROM public.platform_settings ps WHERE ps.id), false)
$$;
REVOKE ALL ON FUNCTION billing_internal.signup_open() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.signup_open() TO service_role;

-- The code-entry preview (SUB §14.5 step 2): no reservation, no lock; the clinic's daily budget is spent first.
CREATE FUNCTION billing_internal.coupon_preview(p_tenant uuid, p_owner uuid, p_code text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    k billing_internal.coupon_codes;
    c billing_internal.coupons;
    v_price uuid;
    v_reason text;
    v_terms jsonb;
    v_allowed boolean;
BEGIN
    SELECT h.allowed INTO v_allowed FROM private.rate_limit_hit_key('coupon.tenant', p_tenant::text) h;
    IF NOT coalesce(v_allowed, false) THEN
        RETURN jsonb_build_object('status', 'limited');
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant;
    SELECT * INTO k FROM billing_internal.coupon_codes x WHERE x.code = billing_internal.normalise_code(p_code);
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = k.coupon_id;
    v_price := billing_internal.standard_price(p_now);
    IF s.tenant_id IS NULL OR s.status <> 'incomplete' OR k.id IS NULL OR v_price IS NULL
       OR (c.kind IN ('free_cycles', 'trial_extension', 'uat') AND NOT s.trial_eligible) THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;
    v_reason := billing_internal.coupon_eligibility(c.id, k.id, p_tenant, p_owner, v_price, p_now);
    IF v_reason IS NOT NULL THEN
        RETURN jsonb_build_object('status', v_reason);
    END IF;
    IF c.kind <> 'uat' AND NOT billing_internal.signup_open() THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;
    v_terms := billing_internal.coupon_terms(c.id, v_price, billing_internal.supply_type(p_tenant),
                                             billing_internal.checkout_base_start(p_tenant, v_price, p_now));
    RETURN jsonb_build_object('status', 'ok') || (v_terms - 'coupon_id' - 'plan_price_id' - 'offer_id');
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.coupon_preview(uuid, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.coupon_preview(uuid, uuid, text, timestamptz) TO service_role;

-- Start trial with a code (SUB §14.5 step 3): the clinic row, then the coupon and code rows are locked, every constraint is
-- re-checked with reservations counted, and the redemption is reserved for 60 minutes. Without a code: a live reservation the
-- platform admin attached (channel admin) is used. Returns {status: reserved|none|invalid|already_used|signup_closed, terms}.
CREATE FUNCTION billing_internal.coupon_reserve(p_tenant uuid, p_owner uuid, p_code text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    r billing_internal.coupon_redemptions;
    k billing_internal.coupon_codes;
    c billing_internal.coupons;
    v_norm text := NULLIF(billing_internal.normalise_code(p_code), '');
    v_price uuid;
    v_reason text;
    v_terms jsonb;
    v_base timestamptz;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND OR s.status <> 'incomplete' THEN
        RETURN jsonb_build_object('status', CASE WHEN v_norm IS NULL THEN 'none' ELSE 'invalid' END);
    END IF;
    v_price := billing_internal.standard_price(p_now);
    -- This clinic's earlier checkout reservations: a stale one always ends; a new code replaces an unused one.
    UPDATE billing_internal.coupon_redemptions x
       SET status = 'released', ends_at = p_now, version = x.version + 1
     WHERE x.tenant_id = p_tenant AND x.status = 'reserved' AND x.channel = 'checkout'
       AND (x.reserved_until < p_now OR v_norm IS NOT NULL);
    SELECT * INTO r FROM billing_internal.coupon_redemptions x WHERE x.tenant_id = p_tenant AND x.status IN ('reserved', 'applied');

    IF v_norm IS NULL THEN
        IF r.id IS NULL OR r.status <> 'reserved' THEN
            RETURN jsonb_build_object('status', 'none');
        END IF;
        SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = r.coupon_id;
    ELSE
        SELECT * INTO k FROM billing_internal.coupon_codes x WHERE x.code = v_norm;
        IF k.id IS NULL OR v_price IS NULL OR (r.id IS NOT NULL AND r.coupon_code_id IS DISTINCT FROM k.id) THEN
            -- No stacking: an admin-attached coupon is the clinic's one coupon.
            RETURN jsonb_build_object('status', 'invalid');
        END IF;
        IF r.id IS NULL THEN
            -- The reservation lock (T-13B-08): concurrent redemptions of one coupon / code serialise here, so the caps below
            -- see every reservation committed before them.
            PERFORM 1 FROM billing_internal.coupons x WHERE x.id = k.coupon_id FOR UPDATE;
            PERFORM 1 FROM billing_internal.coupon_codes x WHERE x.id = k.id FOR UPDATE;
        END IF;
        SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = k.coupon_id;
    END IF;

    IF c.kind IN ('free_cycles', 'trial_extension', 'uat') AND NOT s.trial_eligible THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;
    -- D-10: without the supplier GSTIN and open signup only a `uat` code (no debit before free_until) starts a checkout.
    IF c.kind <> 'uat' AND NOT billing_internal.signup_open() THEN
        RETURN jsonb_build_object('status', 'signup_closed');
    END IF;
    IF r.id IS NULL THEN
        v_reason := billing_internal.coupon_eligibility(c.id, k.id, p_tenant, p_owner, v_price, p_now);
        IF v_reason IS NOT NULL THEN
            RETURN jsonb_build_object('status', v_reason);
        END IF;
    END IF;

    v_base := billing_internal.checkout_base_start(p_tenant, v_price, p_now);
    v_terms := billing_internal.coupon_terms(c.id, v_price, billing_internal.supply_type(p_tenant), v_base);
    IF c.kind IN ('percent', 'amount') AND (v_terms ->> 'offer_id') IS NULL THEN
        RETURN jsonb_build_object('status', 'invalid');
    END IF;

    IF r.id IS NULL THEN
        INSERT INTO billing_internal.coupon_redemptions AS x (coupon_id, coupon_code_id, tenant_id, owner_user_id, channel, status,
                                                            reserved_until, reserved_at)
        VALUES (c.id, k.id, p_tenant, p_owner, 'checkout', 'reserved', p_now + interval '60 minutes', p_now)
        RETURNING x.* INTO r;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, payload, occurred_at)
        VALUES (p_tenant, 'base', 'coupon.reserved', s.status, s.status, 'owner', p_owner,
                jsonb_build_object('redemption_id', r.id, 'kind', c.kind, 'channel', 'checkout'), p_now);
    END IF;
    UPDATE billing_internal.coupon_redemptions x
       SET plan_price_id = v_price, supply_type = v_terms ->> 'supply_type', offer_id = v_terms ->> 'offer_id',
           discount_base_paise = (v_terms ->> 'discount_base')::bigint, cycles_total = (v_terms ->> 'cycles_total')::integer,
           start_at = (v_terms ->> 'start_at')::timestamptz, free_until = (v_terms ->> 'funded_until')::timestamptz,
           start_at_shift = (v_terms ->> 'start_at_shift')::interval,
           owner_user_id = coalesce(x.owner_user_id, p_owner),
           reserved_until = CASE WHEN x.channel = 'checkout' THEN p_now + interval '60 minutes' ELSE x.reserved_until END,
           version = x.version + 1
     WHERE x.id = r.id;
    RETURN jsonb_build_object('status', 'reserved', 'redemption_id', r.id) || v_terms;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.coupon_reserve(uuid, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.coupon_reserve(uuid, uuid, text, timestamptz) TO service_role;
COMMENT ON FUNCTION billing_internal.coupon_reserve(uuid, uuid, text, timestamptz) IS
    '13B-06 (SUB §14.5 step 3, T-13B-08): reserves a code for the incomplete clinic''s checkout under the clinic, coupon and code row locks (caps count reservations), or returns the admin-attached reservation; D-10 lets only a uat code through while signup is closed. reserved_until = now + 60 min.';

-- A checkout that failed to start: the reservation it took is released at once.
CREATE FUNCTION billing_internal.coupon_release(p_tenant uuid, p_redemption uuid, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE billing_internal.coupon_redemptions x
       SET status = 'released', ends_at = p_now, version = x.version + 1
     WHERE x.id = p_redemption AND x.tenant_id = p_tenant AND x.status = 'reserved' AND x.channel = 'checkout';
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.coupon_release(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.coupon_release(uuid, uuid, timestamptz) TO service_role;

-- billing.housekeeping (with the 60-minute checkout expiry): checkout reservations past reserved_until are released.
CREATE FUNCTION billing_internal.release_stale_reservations(p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_n integer;
BEGIN
    WITH x AS (
        UPDATE billing_internal.coupon_redemptions r
           SET status = 'released', ends_at = p_now, version = r.version + 1
         WHERE r.status = 'reserved' AND r.channel = 'checkout' AND r.reserved_until < p_now
           AND NOT EXISTS (SELECT 1 FROM public.tenant_subscriptions s
                            WHERE s.tenant_id = r.tenant_id AND s.provider_subscription_id = r.provider_subscription_id
                              AND s.status = 'incomplete' AND coalesce(s.provider_status, 'created') <> 'created')
        RETURNING r.tenant_id)
    SELECT count(*) INTO v_n FROM x;
    RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.release_stale_reservations(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.release_stale_reservations(timestamptz) TO service_role;

-- T1/T2 apply (SUB §14.5 step 4), inside apply_provider_state's transaction: the reservation linked to this provider subscription
-- becomes `applied`; a UAT coupon's grants become overrides expiring at free_until (§14.8).
CREATE FUNCTION billing_internal.coupon_apply(p_tenant uuid, p_subscription_id text, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    r billing_internal.coupon_redemptions;
    c billing_internal.coupons;
    g jsonb;
    v_status text;
BEGIN
    UPDATE billing_internal.coupon_redemptions x
       SET status = 'applied', applied_at = p_now, reserved_until = NULL, reconfirm = false, version = x.version + 1
     WHERE x.tenant_id = p_tenant AND x.status = 'reserved' AND x.provider_subscription_id = p_subscription_id
    RETURNING x.* INTO r;
    IF r.id IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = r.coupon_id;
    SELECT s.status INTO v_status FROM public.tenant_subscriptions s WHERE s.tenant_id = p_tenant;
    IF c.kind = 'uat' AND c.free_until > p_now THEN
        FOR g IN SELECT * FROM jsonb_array_elements(c.grant_entitlements) LOOP
            INSERT INTO public.tenant_entitlement_overrides AS o (tenant_id, key, enabled, limit_value, expires_at, reason, granted_by)
            VALUES (p_tenant, g ->> 'key', coalesce((g ->> 'enabled')::boolean, true), (g ->> 'limit_value')::bigint, c.free_until,
                    'coupon:' || c.name, r.applied_by)
            ON CONFLICT (tenant_id, key) DO UPDATE
               SET enabled = excluded.enabled, limit_value = excluded.limit_value, expires_at = excluded.expires_at,
                   reason = excluded.reason, granted_by = excluded.granted_by, created_at = now();
        END LOOP;
    END IF;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'coupon.applied', v_status, v_status, 'provider',
            jsonb_build_object('redemption_id', r.id, 'kind', c.kind, 'free_until', r.free_until, 'cycles_total', r.cycles_total),
            p_now);
    RETURN r.id;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.coupon_apply(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.coupon_apply(uuid, text, timestamptz) TO service_role;

-- A clinic whose access ended (expired) forfeits a live coupon (SUB §14.6: cancel forfeits the remaining cycles; a resume before
-- the end clears the cancel and keeps it). Row trigger, any writer.
CREATE FUNCTION billing_internal.coupon_forfeit_on_expiry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_id uuid;
BEGIN
    IF NEW.status = 'expired' AND OLD.status IS DISTINCT FROM 'expired' THEN
        UPDATE billing_internal.coupon_redemptions x
           SET status = CASE WHEN x.status = 'reserved' THEN 'released' ELSE 'forfeited' END, ends_at = now(), version = x.version + 1
         WHERE x.tenant_id = NEW.tenant_id AND x.status IN ('reserved', 'applied')
        RETURNING x.id INTO v_id;
        IF v_id IS NOT NULL THEN
            INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload)
            VALUES (NEW.tenant_id, 'base', 'coupon.forfeited', OLD.status, NEW.status, 'system', jsonb_build_object('redemption_id', v_id));
        END IF;
        UPDATE public.tenant_subscriptions t SET funded_by = NULL WHERE t.tenant_id = NEW.tenant_id AND t.funded_by IS NOT NULL;
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.coupon_forfeit_on_expiry() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER tenant_subscriptions_coupon_forfeit AFTER UPDATE OF status ON public.tenant_subscriptions
    FOR EACH ROW EXECUTE FUNCTION billing_internal.coupon_forfeit_on_expiry();

-- Provider snapshot transitions (000185 body) + funded_until: T1 keeps the natural trial anchor when the provider start_at is the
-- coupon-deferred first debit; RESCHEDULE never moves the trial to funded_until; a paid period clears funded_by; access while a
-- free period is ahead runs to funded_until + buffer. lib/billing/lifecycle.ts is the twin.
CREATE OR REPLACE FUNCTION billing_internal.provider_next_state(p_state jsonb, p_snapshot jsonb, p_cfg jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_from text;
    v_raw text := p_snapshot ->> 'status';
    v_status text;
    v_paid integer := coalesce((p_snapshot ->> 'paid_count')::integer, 0);
    v_pay jsonb := CASE WHEN jsonb_typeof(p_snapshot -> 'latest_payment') = 'object' THEN p_snapshot -> 'latest_payment' END;
    v_pay_status text;
    v_pay_at timestamptz;
    v_auth timestamptz := (p_snapshot ->> 'authenticated_at')::timestamptz;
    v_start_at timestamptz := (p_snapshot ->> 'start_at')::timestamptz;
    v_cur_start timestamptz := (p_snapshot ->> 'current_start')::timestamptz;
    v_cur_end timestamptz := (p_snapshot ->> 'current_end')::timestamptz;
    v_buffer interval := make_interval(hours => coalesce((p_cfg ->> 'buffer_hours')::integer, 24));
    v_first integer := coalesce((p_cfg ->> 'first_charge_grace_days')::integer, 4);
    v_renewal integer := coalesce((p_cfg ->> 'renewal_grace_days')::integer, 7);
    v_trial_days integer := coalesce((p_cfg ->> 'trial_days')::integer, 14);
    v_lock integer := coalesce((p_cfg ->> 'lock_window_days')::integer, 30);
    v_purge integer := coalesce((p_cfg ->> 'purge_after_days')::integer, 180);
    v_t text;
    v_recompute boolean := false;
    v_t0 timestamptz;
    v_anchor timestamptz;
    v_since timestamptz;
    v_end timestamptz;
    v_already boolean;
    v_paid_more boolean;
BEGIN
    s := jsonb_populate_record(NULL::public.tenant_subscriptions, p_state);
    s.provider_paid_count := coalesce(s.provider_paid_count, 0);
    s.cancel_at_period_end := coalesce(s.cancel_at_period_end, false);
    s.trial_consumed := coalesce(s.trial_consumed, false);
    v_from := s.status;
    IF v_pay IS NOT NULL THEN
        v_pay_status := v_pay ->> 'status';
        v_pay_at := (v_pay ->> 'at')::timestamptz;
    END IF;
    v_paid_more := v_paid > s.provider_paid_count;
    v_status := CASE WHEN v_raw = 'active' AND v_paid = 0 THEN 'authenticated' ELSE v_raw END;

    IF v_from = 'purged' THEN
        v_t := NULL;

    ELSIF v_status = 'authenticated' THEN
        IF v_from = 'incomplete' AND NOT coalesce(s.trial_eligible, true) THEN
            v_t := NULL;
        ELSIF v_from = 'incomplete' THEN
            v_t0 := coalesce(v_auth, p_now);
            v_anchor := (((v_t0 AT TIME ZONE 'Asia/Kolkata')::date + v_trial_days) + time '10:00') AT TIME ZONE 'Asia/Kolkata';
            s.status := 'trialing';
            s.trial_start := v_t0;
            s.trial_end := CASE
                -- 13B-06: the provider's start_at is the coupon-deferred first debit; the trial keeps its natural anchor.
                WHEN s.funded_until IS NOT NULL AND v_start_at IS NOT NULL AND v_start_at >= s.funded_until THEN least(v_anchor, v_start_at)
                WHEN v_start_at > v_t0 THEN v_start_at
                ELSE v_anchor END;
            s.trial_consumed := true;
            s.cancel_at_period_end := false;
            s.canceled_at := NULL;
            s.cancel_source := NULL;
            s.mandate_authenticated_at := coalesce(s.mandate_authenticated_at, v_t0);
            s.mandate_revoked_at := NULL;
            v_t := 'T1';
            v_recompute := true;
        ELSIF v_from = 'trialing' AND NOT s.cancel_at_period_end
              AND v_start_at IS NOT NULL AND v_start_at > coalesce(s.trial_start, p_now)
              AND v_start_at IS DISTINCT FROM s.trial_end
              AND v_start_at IS DISTINCT FROM s.funded_until THEN
            s.trial_end := v_start_at;
            v_t := 'RESCHEDULE';
            v_recompute := true;
        END IF;

    ELSIF v_status = 'active' THEN
        IF v_cur_end IS NOT NULL AND v_cur_start IS NOT NULL THEN
            IF s.cancel_source = 'owner' AND s.canceled_at IS NOT NULL AND v_from <> 'incomplete' THEN
                IF v_paid_more AND v_pay_status = 'captured' AND coalesce(v_pay_at, p_now) > s.canceled_at THEN
                    s.provider_paid_count := v_paid;
                    v_t := 'CHARGE_AFTER_CANCEL';
                END IF;
            ELSIF v_from IN ('incomplete', 'trialing', 'past_due')
                  OR (v_from IN ('expired', 'archived') AND v_cur_end > p_now)
                  OR (v_from = 'active' AND v_cur_end > coalesce(s.current_period_end, '-infinity'::timestamptz)) THEN
                v_t := CASE v_from WHEN 'incomplete' THEN 'T2' WHEN 'trialing' THEN 'T2' WHEN 'past_due' THEN 'T4'
                                   WHEN 'expired' THEN 'T8' WHEN 'archived' THEN 'T10' ELSE 'RENEW' END;
                IF v_from = 'incomplete' AND v_auth IS NOT NULL AND v_start_at IS NOT NULL AND v_start_at > v_auth THEN
                    s.trial_start := v_auth;
                    s.trial_end := v_start_at;
                    s.trial_consumed := true;
                END IF;
                s.status := 'active';
                s.current_period_start := v_cur_start;
                s.current_period_end := v_cur_end;
                s.past_due_since := NULL;
                s.grace_until := NULL;
                s.halted_at := NULL;
                -- 13B-06: a paid period ends any coupon-funded one.
                s.funded_by := NULL;
                s.mandate_authenticated_at := coalesce(s.mandate_authenticated_at, v_auth, p_now);
                IF v_from IN ('expired', 'archived') THEN
                    s.cancel_at_period_end := false;
                    s.canceled_at := NULL;
                    s.cancel_source := NULL;
                    s.mandate_revoked_at := NULL;
                    s.expired_at := NULL;
                    s.archive_at := NULL;
                    s.archived_at := NULL;
                    s.purge_at := NULL;
                END IF;
                v_recompute := true;
            END IF;
        END IF;

    ELSIF v_status = 'pending' THEN
        IF v_from IN ('trialing', 'active') THEN
            v_since := CASE WHEN v_pay_status = 'failed' THEN coalesce(v_pay_at, p_now) ELSE p_now END;
            s.status := 'past_due';
            s.past_due_since := v_since;
            s.grace_until := v_since + make_interval(days => CASE WHEN v_paid = 0 THEN v_first ELSE v_renewal END);
            s.halted_at := NULL;
            v_t := 'T3';
            v_recompute := true;
        END IF;

    ELSIF v_status = 'halted' THEN
        IF v_from IN ('trialing', 'active', 'past_due') THEN
            s.past_due_since := coalesce(s.past_due_since, CASE WHEN v_pay_status = 'failed' THEN v_pay_at END, p_now);
            s.halted_at := p_now;
            s.status := 'expired';
            s.expired_at := p_now;
            s.access_ends_at := p_now;
            s.archive_at := p_now + make_interval(days => v_lock);
            s.purge_at := p_now + make_interval(days => v_purge);
            v_t := 'T5';
        END IF;

    ELSIF v_status IN ('cancelled', 'completed') THEN
        IF v_from IN ('trialing', 'active', 'past_due') THEN
            v_already := s.cancel_at_period_end AND s.canceled_at IS NOT NULL AND s.mandate_revoked_at IS NOT NULL
                         AND s.provider_status IS NOT DISTINCT FROM v_raw;
            s.cancel_at_period_end := true;
            s.canceled_at := coalesce(s.canceled_at, p_now);
            s.cancel_source := coalesce(s.cancel_source, CASE WHEN v_status = 'completed' THEN 'provider' ELSE 'upi_app' END);
            s.mandate_revoked_at := coalesce(s.mandate_revoked_at, p_now);
            v_end := CASE WHEN v_from = 'trialing' THEN s.trial_end WHEN v_from = 'active' THEN s.current_period_end ELSE p_now END;
            IF v_from = 'past_due' OR (v_end IS NOT NULL AND p_now >= v_end) THEN
                v_end := CASE WHEN v_from = 'past_due' THEN p_now ELSE v_end END;
                s.status := 'expired';
                s.expired_at := v_end;
                s.access_ends_at := v_end;
                s.archive_at := v_end + make_interval(days => v_lock);
                s.purge_at := v_end + make_interval(days => v_purge);
                v_t := CASE v_from WHEN 'trialing' THEN 'T7' WHEN 'active' THEN 'T6' ELSE 'T5' END;
            ELSIF NOT v_already THEN
                v_t := 'CANCEL';
                v_recompute := true;
            END IF;
        END IF;
    END IF;

    IF v_t IS NULL THEN
        RETURN jsonb_build_object('state', p_state, 'transition', NULL, 'event_type', NULL);
    END IF;

    IF v_t <> 'CHARGE_AFTER_CANCEL' THEN
        s.provider_status := v_raw;
        s.provider_paid_count := greatest(s.provider_paid_count, v_paid);
    END IF;
    IF v_recompute THEN
        -- SUB §6.2 (+ §14.4: a coupon-deferred first debit is the charge the buffer waits for).
        s.access_ends_at := CASE s.status
            WHEN 'trialing' THEN CASE WHEN s.cancel_at_period_end THEN s.trial_end
                                      ELSE greatest(s.trial_end, coalesce(s.funded_until, s.trial_end)) + v_buffer END
            WHEN 'active' THEN CASE WHEN s.cancel_at_period_end THEN s.current_period_end ELSE s.current_period_end + v_buffer END
            WHEN 'past_due' THEN least(s.grace_until, s.halted_at)
            ELSE s.access_ends_at END;
    END IF;

    RETURN jsonb_build_object(
        'state', to_jsonb(s),
        'transition', v_t,
        'event_type', CASE v_t
            WHEN 'T1' THEN 'trial.started' WHEN 'T2' THEN 'subscription.activated' WHEN 'T3' THEN 'payment.failed'
            WHEN 'T4' THEN 'payment.recovered' WHEN 'T5' THEN 'subscription.halted' WHEN 'T6' THEN 'subscription.ended'
            WHEN 'T7' THEN 'trial.ended' WHEN 'T8' THEN 'subscription.reactivated' WHEN 'T10' THEN 'subscription.restored'
            WHEN 'CANCEL' THEN 'subscription.cancel_scheduled' WHEN 'RENEW' THEN 'subscription.renewed'
            WHEN 'RESCHEDULE' THEN 'trial.rescheduled' WHEN 'CHARGE_AFTER_CANCEL' THEN 'payment.after_cancel' END);
END;
$$;

-- apply_provider_state (000180 body) + funded_by in the stored columns + the coupon applied with T1/T2 in the same transaction.
CREATE OR REPLACE FUNCTION billing_internal.apply_provider_state(p_tenant uuid, p_snapshot jsonb, p_event_id text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    v_sub public.tenant_subscriptions;
    v_new public.tenant_subscriptions;
    v_fetched timestamptz;
    v_paid integer;
    v_price uuid;
    v_cfg jsonb;
    v_res jsonb;
    v_t text;
    v_version integer;
BEGIN
    IF p_now IS NULL OR p_tenant IS NULL OR (p_event_id IS NOT NULL AND p_event_id !~ '^[A-Za-z0-9_-]{1,64}$') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM billing_internal.snapshot_assert(p_snapshot);
    v_fetched := (p_snapshot ->> 'fetched_at')::timestamptz;
    v_paid := (p_snapshot ->> 'paid_count')::integer;

    SELECT * INTO v_sub FROM public.tenant_subscriptions WHERE tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF v_sub.provider_subscription_id IS NULL
       OR v_sub.provider_subscription_id IS DISTINCT FROM (p_snapshot ->> 'subscription_id')
       OR (p_snapshot ->> 'tenant_id' IS NOT NULL AND (p_snapshot ->> 'tenant_id') <> p_tenant::text) THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;

    IF (v_sub.provider_synced_at IS NOT NULL AND v_fetched < v_sub.provider_synced_at) OR v_paid < v_sub.provider_paid_count THEN
        PERFORM billing_internal.webhook_event_finish(p_event_id, NULL, p_now);
        RETURN jsonb_build_object('outcome', 'stale', 'status', v_sub.status, 'version', v_sub.version);
    END IF;

    v_price := coalesce(v_sub.plan_price_id,
        (SELECT pp.id FROM public.plan_prices pp
          WHERE pp.provider = 'razorpay' AND pp.provider_plan_id = (p_snapshot ->> 'plan_id')));
    SELECT jsonb_build_object(
               'buffer_hours', coalesce(ps.pending_charge_buffer_hours, 24),
               'lock_window_days', coalesce(ps.lock_window_days, 30),
               'purge_after_days', coalesce(ps.purge_after_days, 180),
               'first_charge_grace_days', coalesce(pl.first_charge_grace_days, 4),
               'renewal_grace_days', coalesce(pl.renewal_grace_days, 7),
               'trial_days', coalesce(nullif(pl.trial_days, 0), 14))
      INTO v_cfg
      FROM (SELECT 1) one
      LEFT JOIN public.platform_settings ps ON ps.id
      LEFT JOIN public.plan_prices pp ON pp.id = v_price
      LEFT JOIN public.plans pl ON pl.id = pp.plan_id;

    v_res := billing_internal.provider_next_state(to_jsonb(v_sub), p_snapshot, v_cfg, p_now);
    v_t := v_res ->> 'transition';
    IF v_t IS NULL THEN
        PERFORM billing_internal.webhook_event_finish(p_event_id, NULL, p_now);
        RETURN jsonb_build_object('outcome', 'noop', 'status', v_sub.status, 'version', v_sub.version);
    END IF;
    v_new := jsonb_populate_record(NULL::public.tenant_subscriptions, v_res -> 'state');

    UPDATE public.tenant_subscriptions s
       SET status = v_new.status,
           plan_price_id = coalesce(s.plan_price_id, v_price),
           trial_start = v_new.trial_start,
           trial_end = v_new.trial_end,
           current_period_start = v_new.current_period_start,
           current_period_end = v_new.current_period_end,
           access_ends_at = v_new.access_ends_at,
           cancel_at_period_end = v_new.cancel_at_period_end,
           canceled_at = v_new.canceled_at,
           cancel_source = v_new.cancel_source,
           past_due_since = v_new.past_due_since,
           grace_until = v_new.grace_until,
           halted_at = v_new.halted_at,
           expired_at = v_new.expired_at,
           archive_at = v_new.archive_at,
           archived_at = v_new.archived_at,
           purge_at = v_new.purge_at,
           trial_consumed = v_new.trial_consumed,
           mandate_authenticated_at = v_new.mandate_authenticated_at,
           mandate_revoked_at = v_new.mandate_revoked_at,
           mandate_method = coalesce(p_snapshot -> 'mandate' ->> 'method', s.mandate_method),
           mandate_display = coalesce(p_snapshot -> 'mandate' ->> 'display', s.mandate_display),
           provider_status = v_new.provider_status,
           provider_paid_count = v_new.provider_paid_count,
           provider_synced_at = greatest(coalesce(s.provider_synced_at, v_fetched), v_fetched),
           funded_by = v_new.funded_by,
           version = s.version + 1,
           updated_at = p_now
     WHERE s.tenant_id = p_tenant
    RETURNING s.version INTO v_version;

    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, provider_event_id,
                                            payload, occurred_at)
    VALUES (p_tenant, 'base', v_res ->> 'event_type', v_sub.status, v_new.status, 'provider', p_event_id,
            jsonb_build_object('transition', v_t, 'provider_status', p_snapshot ->> 'status', 'paid_count', v_paid),
            p_now);

    -- 13B-06 (SUB §14.5 step 4): the coupon reserved for this subscription is applied with the mandate (T1, or T2 without a trial).
    IF v_sub.status = 'incomplete' AND v_t IN ('T1', 'T2') THEN
        PERFORM billing_internal.coupon_apply(p_tenant, p_snapshot ->> 'subscription_id', p_now);
    END IF;

    PERFORM billing_internal.webhook_event_finish(p_event_id, NULL, p_now);
    RETURN jsonb_build_object('outcome', 'applied', 'transition', v_t, 'from_status', v_sub.status, 'status', v_new.status,
                              'version', v_version);
END;
$$;

-- begin_checkout (000185 body) + the clinic's live reservation linked to the created subscription; funded_until stored for T1.
CREATE OR REPLACE FUNCTION billing_internal.begin_checkout(
    p_tenant uuid,
    p_provider_subscription_id text,
    p_plan_price_id uuid,
    p_allow_unlinked_price boolean,
    p_now timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_price record;
    r billing_internal.coupon_redemptions;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL OR p_plan_price_id IS NULL
       OR p_provider_subscription_id IS NULL OR p_provider_subscription_id !~ '^[A-Za-z0-9_]{1,64}$' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF s.status <> 'incomplete' THEN
        RAISE EXCEPTION 'NOT_INCOMPLETE' USING ERRCODE = 'P0001';
    END IF;
    IF s.provider_subscription_id IS NOT NULL AND coalesce(s.provider_status, 'created') = 'created'
       AND s.checkout_started_at IS NOT NULL AND s.checkout_started_at > p_now - interval '60 minutes' THEN
        RAISE EXCEPTION 'CHECKOUT_IN_PROGRESS' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM public.tenant_subscriptions o
                WHERE o.provider_subscription_id = p_provider_subscription_id AND o.tenant_id <> p_tenant) THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT pp.id, pp.provider_plan_id, p.purchasable, p.kind, p.status, pp.active_from, pp.active_until
      INTO v_price
      FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id
     WHERE pp.id = p_plan_price_id;
    IF NOT FOUND OR NOT v_price.purchasable OR v_price.kind <> 'base' OR v_price.status <> 'active'
       OR v_price.active_from > p_now OR (v_price.active_until IS NOT NULL AND v_price.active_until <= p_now)
       OR (v_price.provider_plan_id IS NULL AND NOT coalesce(p_allow_unlinked_price, false)) THEN
        RAISE EXCEPTION 'PRICE_NOT_PURCHASABLE' USING ERRCODE = 'P0001';
    END IF;

    IF s.provider_subscription_id IS NOT NULL AND s.provider_subscription_id <> p_provider_subscription_id THEN
        PERFORM billing_internal.queue_cancel(s.provider_subscription_id, p_tenant, false, 'superseded_checkout');
    END IF;
    -- 13B-06: the clinic's live reservation (if any) belongs to this subscription; its free time defers the first debit.
    UPDATE billing_internal.coupon_redemptions x
       SET provider_subscription_id = p_provider_subscription_id,
           reserved_until = CASE WHEN x.channel = 'checkout' THEN p_now + interval '60 minutes' ELSE x.reserved_until END,
           version = x.version + 1
     WHERE x.tenant_id = p_tenant AND x.status = 'reserved'
    RETURNING x.* INTO r;
    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = p_provider_subscription_id, plan_price_id = p_plan_price_id, provider_status = 'created',
           checkout_started_at = p_now, funded_until = r.free_until, version = t.version + 1, updated_at = now()
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'checkout.started', 'incomplete', 'incomplete', 'owner',
            jsonb_build_object('provider_subscription_id', p_provider_subscription_id, 'plan_price_id', p_plan_price_id,
                               'trial_eligible', s.trial_eligible, 'redemption_id', r.id), p_now);
    RETURN jsonb_build_object('tenant_id', p_tenant, 'provider_subscription_id', p_provider_subscription_id,
                              'trial_eligible', s.trial_eligible, 'redemption_id', r.id);
END;
$$;

-- checkout_expired (000181 body) + the coupon reservation released and funded_until cleared with the expired checkout.
CREATE OR REPLACE FUNCTION billing_internal.checkout_expired(p_tenant uuid, p_provider_subscription_id text, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
BEGIN
    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = NULL, provider_status = NULL, checkout_started_at = NULL, funded_until = NULL,
           version = t.version + 1, updated_at = now()
     WHERE t.tenant_id = p_tenant AND t.status = 'incomplete'
       AND t.provider_subscription_id = p_provider_subscription_id
       AND coalesce(t.provider_status, 'created') = 'created'
       AND t.checkout_started_at <= p_now - interval '60 minutes';
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    UPDATE billing_internal.coupon_redemptions x
       SET status = 'released', ends_at = p_now, version = x.version + 1
     WHERE x.tenant_id = p_tenant AND x.status = 'reserved' AND x.channel = 'checkout'
       AND x.provider_subscription_id = p_provider_subscription_id;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'checkout.expired', 'incomplete', 'incomplete', 'system',
            jsonb_build_object('provider_subscription_id', p_provider_subscription_id), p_now);
    RETURN true;
END;
$$;

-- billing_housekeeping_system (000181 body) + release_reservations.
CREATE OR REPLACE FUNCTION public.billing_housekeeping_system(p_action text, p_tenant uuid, p_provider_subscription_id text, p_now timestamptz)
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
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'list_stale' THEN
        RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('tenant_id', x.tenant_id, 'subscription_id', x.provider_subscription_id))
                           FROM billing_internal.stale_checkouts(p_now) x), '[]'::jsonb);
    ELSIF p_action = 'expire' THEN
        RETURN to_jsonb(billing_internal.checkout_expired(p_tenant, p_provider_subscription_id, p_now));
    ELSIF p_action = 'release_reservations' THEN
        RETURN to_jsonb(billing_internal.release_stale_reservations(p_now));
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;

-- 6. Lifecycle tick (000182 bodies) + FUND -----------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.tick_next_state(p_state jsonb, p_cfg jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_buffer interval := make_interval(hours => coalesce((p_cfg ->> 'buffer_hours')::integer, 24));
    v_first integer := coalesce((p_cfg ->> 'first_charge_grace_days')::integer, 4);
    v_renewal integer := coalesce((p_cfg ->> 'renewal_grace_days')::integer, 7);
    v_lock integer := coalesce((p_cfg ->> 'lock_window_days')::integer, 30);
    v_purge integer := coalesce((p_cfg ->> 'purge_after_days')::integer, 180);
    v_end timestamptz;
    v_t text;
    v_archive timestamptz;
BEGIN
    s := jsonb_populate_record(NULL::public.tenant_subscriptions, p_state);
    s.cancel_at_period_end := coalesce(s.cancel_at_period_end, false);

    IF s.status IN ('trialing', 'active') THEN
        v_end := CASE WHEN s.status = 'trialing' THEN s.trial_end ELSE s.current_period_end END;
        IF v_end IS NULL THEN
            RETURN jsonb_build_object('state', to_jsonb(s), 'transition', NULL, 'event_type', NULL);
        END IF;
        IF s.cancel_at_period_end THEN
            IF p_now >= v_end THEN
                v_t := CASE WHEN s.status = 'trialing' THEN 'T7' ELSE 'T6' END;
                s.status := 'expired';
                s.expired_at := v_end;
                s.access_ends_at := v_end;
                s.archive_at := v_end + make_interval(days => v_lock);
                s.purge_at := v_end + make_interval(days => v_purge);
            END IF;
        ELSIF s.funded_until IS NOT NULL AND s.funded_until > v_end THEN
            -- 13B-06 FUND (SUB §14.4): the free coupon period runs from the end of the trial (or paid period) to the deferred debit.
            IF p_now >= v_end THEN
                v_t := 'FUND';
                s.status := 'active';
                s.current_period_start := v_end;
                s.current_period_end := s.funded_until;
                s.funded_by := 'coupon';
                s.access_ends_at := s.funded_until + v_buffer;
            END IF;
        ELSIF p_now >= v_end + v_buffer THEN
            v_t := 'T3';
            s.past_due_since := v_end;
            -- 13B-06: the first debit after a coupon-funded period is a first charge (the first-charge grace).
            s.grace_until := v_end + make_interval(days => CASE WHEN s.status = 'trialing'
                                                                  OR (s.funded_by = 'coupon' AND coalesce(s.provider_paid_count, 0) = 0)
                                                                THEN v_first ELSE v_renewal END);
            s.halted_at := NULL;
            s.status := 'past_due';
            s.access_ends_at := s.grace_until;
        END IF;
    ELSIF s.status = 'past_due' THEN
        v_end := CASE WHEN s.grace_until IS NULL THEN s.halted_at
                      WHEN s.halted_at IS NULL THEN s.grace_until
                      ELSE least(s.grace_until, s.halted_at) END;
        IF v_end IS NOT NULL AND p_now >= v_end THEN
            v_t := 'T5';
            s.status := 'expired';
            s.expired_at := v_end;
            s.access_ends_at := v_end;
            s.archive_at := v_end + make_interval(days => v_lock);
            s.purge_at := v_end + make_interval(days => v_purge);
        END IF;
    ELSIF s.status = 'expired' THEN
        v_archive := coalesce(s.archive_at, coalesce(s.expired_at, p_now) + make_interval(days => v_lock));
        IF p_now >= v_archive THEN
            v_t := 'T9';
            s.status := 'archived';
            s.archived_at := p_now;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'state', to_jsonb(s),
        'transition', v_t,
        'event_type', CASE v_t WHEN 'T3' THEN 'payment.failed' WHEN 'T5' THEN 'subscription.halted'
                               WHEN 'T6' THEN 'subscription.ended' WHEN 'T7' THEN 'trial.ended'
                               WHEN 'T9' THEN 'subscription.archived' WHEN 'FUND' THEN 'coupon.free_period_started' END);
END;
$$;

CREATE OR REPLACE FUNCTION billing_internal.lifecycle_tick(p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    r record;
    s public.tenant_subscriptions;
    v_res jsonb;
    v_new public.tenant_subscriptions;
    v_t text;
    v_out jsonb := '[]'::jsonb;
BEGIN
    IF p_now IS NULL THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    FOR r IN
        SELECT t.tenant_id
          FROM public.tenant_subscriptions t
         WHERE (t.status = 'trialing' AND t.trial_end IS NOT NULL AND t.trial_end <= p_now)
            OR (t.status = 'active' AND t.current_period_end IS NOT NULL AND t.current_period_end <= p_now)
            OR (t.status = 'past_due' AND coalesce(least(t.grace_until, t.halted_at), t.grace_until, t.halted_at) <= p_now)
         ORDER BY t.tenant_id
         LIMIT 500
    LOOP
        SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = r.tenant_id FOR UPDATE SKIP LOCKED;
        CONTINUE WHEN NOT FOUND;
        v_res := billing_internal.tick_next_state(to_jsonb(s), billing_internal.lifecycle_cfg(s.tenant_id), p_now);
        v_t := v_res ->> 'transition';
        CONTINUE WHEN v_t IS NULL OR v_t NOT IN ('T3', 'T5', 'T6', 'T7', 'FUND');
        v_new := jsonb_populate_record(NULL::public.tenant_subscriptions, v_res -> 'state');
        UPDATE public.tenant_subscriptions t
           SET status = v_new.status, past_due_since = v_new.past_due_since, grace_until = v_new.grace_until,
               halted_at = v_new.halted_at, expired_at = v_new.expired_at, access_ends_at = v_new.access_ends_at,
               archive_at = v_new.archive_at, purge_at = v_new.purge_at,
               current_period_start = v_new.current_period_start, current_period_end = v_new.current_period_end,
               funded_by = v_new.funded_by, version = t.version + 1, updated_at = p_now
         WHERE t.tenant_id = s.tenant_id AND t.status = s.status AND t.version = s.version;
        CONTINUE WHEN NOT FOUND;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (s.tenant_id, 'base', v_res ->> 'event_type', s.status, v_new.status, 'system',
                jsonb_build_object('transition', v_t, 'rule', 'time', 'comp', s.comp_until IS NOT NULL AND s.comp_until > p_now)
                || CASE WHEN v_t = 'FUND' THEN jsonb_build_object('funded_until', v_new.funded_until) ELSE '{}'::jsonb END, p_now);
        v_out := v_out || jsonb_build_object('tenant_id', s.tenant_id, 'transition', v_t, 'from', s.status, 'to', v_new.status);
    END LOOP;
    RETURN v_out;
END;
$$;

-- issue_invoice (000185 body) + the coupon line and cycle accounting (SUB §14.5 step 5, §14.10 item 3).
CREATE OR REPLACE FUNCTION billing_internal.issue_invoice(p_payment uuid, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    pay public.saas_payments;
    s public.tenant_subscriptions;
    v_existing uuid;
    v_base bigint;
    v_rate integer;
    v_gross bigint;
    v_discount bigint := 0;
    v_label text;
    v_taxable bigint;
    v_tax record;
    v_total bigint;
    v_supplier jsonb;
    v_buyer jsonb;
    v_pos text;
    v_intra boolean;
    v_fy text;
    v_seq integer;
    v_number text;
    v_id uuid := gen_random_uuid();
    v_hash text;
    v_sac text;
    r billing_internal.coupon_redemptions;
    v_coupon billing_internal.coupons;
    v_redemption uuid;
    v_mismatch boolean := false;
BEGIN
    SELECT * INTO pay FROM public.saas_payments p WHERE p.id = p_payment FOR UPDATE;
    IF NOT FOUND OR pay.status NOT IN ('captured', 'refunded') OR pay.captured_at IS NULL THEN
        RAISE 'PAYMENT_NOT_CAPTURED' USING ERRCODE = 'P0001';
    END IF;
    SELECT i.id INTO v_existing FROM public.saas_invoices i WHERE i.payment_id = p_payment AND i.doc_type = 'invoice';
    IF v_existing IS NOT NULL THEN
        RETURN v_existing;
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = pay.tenant_id;
    SELECT pp.base_amount_paise, pp.tax_rate_bp INTO v_base, v_rate
      FROM public.plan_prices pp WHERE pp.id = s.plan_price_id;
    v_rate := coalesce(v_rate, 1800);
    v_gross := coalesce(v_base, 149900);

    SELECT jsonb_build_object('legal_name', coalesce(ps.supplier_legal_name, 'ClinicOS'), 'gstin', ps.supplier_gstin, 'state_code', ps.supplier_state),
           coalesce(ps.sac, '998314')
      INTO v_supplier, v_sac
      FROM public.platform_settings ps LIMIT 1;
    SELECT jsonb_build_object('legal_name', b.legal_name, 'gstin', b.gstin, 'state_code', b.state_code, 'address', b.address,
                              'billing_email', b.billing_email),
           b.state_code
      INTO v_buyer, v_pos
      FROM public.billing_profiles b WHERE b.tenant_id = pay.tenant_id;
    v_buyer := coalesce(v_buyer, jsonb_build_object('legal_name', (SELECT t.name FROM public.tenants t WHERE t.id = pay.tenant_id)));
    v_pos := coalesce(v_pos, v_supplier ->> 'state_code', '97');
    v_intra := v_pos IS NOT DISTINCT FROM (v_supplier ->> 'state_code');

    -- 13B-06: the clinic's applied coupon. A percent/amount coupon with cycles left discounts this charge (the discount line; the
    -- code is never printed); a free-time coupon ends with the first charge.
    SELECT * INTO r FROM billing_internal.coupon_redemptions x
     WHERE x.tenant_id = pay.tenant_id AND x.status = 'applied' FOR UPDATE;
    IF r.id IS NOT NULL THEN
        SELECT * INTO v_coupon FROM billing_internal.coupons x WHERE x.id = r.coupon_id;
        IF v_coupon.kind IN ('percent', 'amount') AND (r.cycles_total IS NULL OR r.cycles_used < r.cycles_total) THEN
            v_discount := least(r.discount_base_paise, v_gross);
            v_label := left(v_coupon.name || CASE WHEN r.cycles_total IS NULL THEN ''
                                                  ELSE ', ' || (r.cycles_used + 1) || ' of ' || r.cycles_total END, 80);
            v_redemption := r.id;
        END IF;
    END IF;

    v_taxable := v_gross - v_discount;
    SELECT * INTO v_tax FROM billing_internal.tax_split(v_taxable, v_rate, v_intra);
    v_total := v_taxable + v_tax.cgst + v_tax.sgst + v_tax.igst;
    IF v_total <> pay.amount_paise THEN
        v_mismatch := true;
        INSERT INTO billing_internal.reconcile_findings (kind, tenant_id, found_at, details)
        VALUES ('invoice_mismatch', pay.tenant_id, p_now,
                jsonb_build_object('expected_paise', v_total, 'captured_paise', pay.amount_paise, 'payment', pay.provider_payment_id,
                                   'coupon', v_redemption IS NOT NULL));
        v_taxable := round(pay.amount_paise * 10000.0 / (10000 + v_rate))::bigint;
        SELECT c.t INTO v_gross
          FROM (VALUES (v_taxable - 1, 2), (v_taxable, 1), (v_taxable + 1, 3)) AS c(t, pref),
               LATERAL billing_internal.tax_split(c.t, v_rate, v_intra) x
         WHERE c.t >= 0 AND c.t + x.cgst + x.sgst + x.igst = pay.amount_paise
         ORDER BY c.pref LIMIT 1;
        v_taxable := coalesce(v_gross, v_taxable);
        SELECT * INTO v_tax FROM billing_internal.tax_split(v_taxable, v_rate, v_intra);
        v_taxable := pay.amount_paise - v_tax.cgst - v_tax.sgst - v_tax.igst;
        v_gross := v_taxable;
        v_discount := 0;
        v_label := NULL;
        v_redemption := NULL;
        v_total := pay.amount_paise;
    END IF;

    v_fy := private.indian_fy((pay.captured_at AT TIME ZONE 'Asia/Kolkata')::date);
    v_seq := billing_internal.next_invoice_number('INV', v_fy);
    v_number := 'CQ/' || v_fy || '/' || lpad(v_seq::text, 6, '0');
    v_hash := encode(pg_catalog.sha256(convert_to(jsonb_build_object(
        'number', v_number, 'issued_at', pay.captured_at, 'supplier', v_supplier, 'buyer', v_buyer, 'sac', v_sac,
        'place_of_supply', v_pos, 'gross', v_gross, 'discount', v_discount, 'discount_label', v_label, 'taxable', v_taxable,
        'cgst', v_tax.cgst, 'sgst', v_tax.sgst, 'igst', v_tax.igst, 'total', v_total)::text, 'UTF8')), 'hex');

    INSERT INTO public.saas_invoices (id, tenant_id, doc_type, series, fy, seq, number, payment_id, coupon_redemption_id, issued_at,
                                      period_start, period_end, sac, place_of_supply, supplier, buyer, gross_paise, discount_paise,
                                      discount_label, taxable_paise, tax_rate_bp, cgst_paise, sgst_paise, igst_paise, total_paise, pdf_sha256)
    VALUES (v_id, pay.tenant_id, 'invoice', 'INV', v_fy, v_seq, v_number, pay.id, v_redemption, pay.captured_at, s.current_period_start,
            s.current_period_end, v_sac, v_pos, v_supplier, v_buyer, v_gross, v_discount, v_label, v_taxable, v_rate,
            v_tax.cgst, v_tax.sgst, v_tax.igst, v_total, v_hash);
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (pay.tenant_id, 'base', 'invoice.issued', s.status, s.status, 'system',
            jsonb_build_object('invoice_id', v_id, 'number', v_number, 'total_paise', v_total), p_now);

    -- Cycle accounting: a discounted cycle counts when it was charged as promised; the last one ends the redemption. A free-time
    -- coupon (free cycles, trial extension, UAT) ends with the first charge after it.
    IF r.id IS NOT NULL THEN
        IF v_redemption IS NOT NULL THEN
            UPDATE billing_internal.coupon_redemptions x
               SET cycles_used = x.cycles_used + 1,
                   status = CASE WHEN x.cycles_total IS NOT NULL AND x.cycles_used + 1 >= x.cycles_total THEN 'ended' ELSE x.status END,
                   ends_at = CASE WHEN x.cycles_total IS NOT NULL AND x.cycles_used + 1 >= x.cycles_total THEN p_now ELSE x.ends_at END,
                   version = x.version + 1
             WHERE x.id = r.id;
            INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
            VALUES (pay.tenant_id, 'base', 'coupon.cycle_used', s.status, s.status, 'system',
                    jsonb_build_object('redemption_id', r.id, 'cycle', r.cycles_used + 1, 'invoice_id', v_id), p_now);
        ELSIF v_coupon.kind IN ('free_cycles', 'trial_extension', 'uat') AND NOT v_mismatch THEN
            UPDATE billing_internal.coupon_redemptions x
               SET status = 'ended', ends_at = p_now, cycles_used = coalesce(x.cycles_total, 1), version = x.version + 1
             WHERE x.id = r.id;
            INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
            VALUES (pay.tenant_id, 'base', 'coupon.ended', s.status, s.status, 'system',
                    jsonb_build_object('redemption_id', r.id, 'invoice_id', v_id), p_now);
        END IF;
    END IF;
    RETURN v_id;
END;
$$;

-- 7. platform.* RPCs -----------------------------------------------------------------------------------------------------------
CREATE FUNCTION platform.create_coupon(p_spec jsonb, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_kind text := p_spec ->> 'kind';
    v_duration text;
    v_cycles integer;
    v_status text;
    c billing_internal.coupons;
    a jsonb;
    g jsonb;
    v_pricing jsonb := '[]'::jsonb;
    pp record;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    IF p_spec IS NULL OR jsonb_typeof(p_spec) <> 'object' THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF v_kind IN ('percent', 'amount')
       AND NOT coalesce((SELECT ps.offer_coupons_enabled FROM public.platform_settings ps WHERE ps.id), false) THEN
        RAISE 'OFFER_COUPONS_DISABLED' USING ERRCODE = 'P0001';
    END IF;
    v_duration := CASE v_kind WHEN 'free_cycles' THEN 'repeating' WHEN 'trial_extension' THEN 'once' WHEN 'uat' THEN 'once'
                              ELSE p_spec ->> 'duration' END;
    v_cycles := CASE WHEN v_kind = 'free_cycles' THEN (p_spec ->> 'free_cycles')::integer
                     WHEN v_duration = 'repeating' THEN (p_spec ->> 'duration_cycles')::integer END;
    FOR g IN SELECT * FROM jsonb_array_elements(coalesce(p_spec -> 'grant_entitlements', '[]'::jsonb)) LOOP
        IF NOT EXISTS (SELECT 1 FROM public.entitlement_keys k WHERE k.key = g ->> 'key') THEN
            RAISE 'ENTITLEMENT_KEY_UNKNOWN' USING ERRCODE = 'P0001';
        END IF;
    END LOOP;
    v_status := CASE WHEN v_kind IN ('percent', 'amount') THEN 'paused' ELSE 'active' END;
    BEGIN
        INSERT INTO billing_internal.coupons AS x (name, purpose, kind, percent_bp, amount_off_paise, free_cycles, trial_extra_days,
                                                   free_until, duration, duration_cycles, valid_from, valid_to, max_redemptions,
                                                   max_per_owner, max_per_tenant, first_subscription_only, min_base_amount_paise,
                                                   grant_entitlements, status, created_by)
        VALUES (btrim(p_spec ->> 'name'), p_spec ->> 'purpose', v_kind, (p_spec ->> 'percent_bp')::integer,
                (p_spec ->> 'amount_off_paise')::bigint, (p_spec ->> 'free_cycles')::integer, (p_spec ->> 'trial_extra_days')::integer,
                (p_spec ->> 'free_until')::timestamptz, v_duration, v_cycles,
                coalesce((p_spec ->> 'valid_from')::timestamptz, now()), (p_spec ->> 'valid_to')::timestamptz,
                (p_spec ->> 'max_redemptions')::integer, coalesce((p_spec ->> 'max_per_owner')::integer, 1),
                coalesce((p_spec ->> 'max_per_tenant')::integer, 1), coalesce((p_spec ->> 'first_subscription_only')::boolean, true),
                (p_spec ->> 'min_base_amount_paise')::bigint, coalesce(p_spec -> 'grant_entitlements', '[]'::jsonb), v_status, v_actor)
        RETURNING x.* INTO c;
    EXCEPTION WHEN check_violation OR not_null_violation OR invalid_text_representation OR datetime_field_overflow
                   OR invalid_datetime_format OR numeric_value_out_of_range THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END;
    -- Applicability (§14.2): given rows, or the Standard plan by default; an explicit [] is "no plan" (fail closed).
    FOR a IN SELECT * FROM jsonb_array_elements(coalesce(p_spec -> 'applicability',
                 jsonb_build_array(jsonb_build_object('plan_id', (SELECT p.id FROM public.plans p WHERE p.code = 'standard'))))) LOOP
        BEGIN
            INSERT INTO billing_internal.coupon_applicability (coupon_id, plan_id, plan_price_id, billing_model)
            VALUES (c.id, (a ->> 'plan_id')::uuid, (a ->> 'plan_price_id')::uuid, a ->> 'billing_model');
        EXCEPTION WHEN check_violation OR foreign_key_violation OR invalid_text_representation THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END;
    END LOOP;
    -- Both supply-type totals and offer amounts for every live price it applies to (§14.4).
    IF c.kind IN ('percent', 'amount') THEN
        FOR pp IN
            SELECT x.id, x.base_amount_paise, x.tax_rate_bp, x.charge_amount_paise FROM public.plan_prices x
             WHERE x.billing_model = 'flat_recurring' AND (x.active_until IS NULL OR x.active_until > now())
               AND EXISTS (SELECT 1 FROM billing_internal.coupon_applicability ap
                            WHERE ap.coupon_id = c.id AND (ap.plan_price_id = x.id OR ap.plan_id = x.plan_id OR ap.billing_model = x.billing_model))
        LOOP
            v_pricing := v_pricing || jsonb_build_array(jsonb_build_object('plan_price_id', pp.id) ||
                billing_internal.coupon_pricing(c.kind, c.percent_bp, c.amount_off_paise, pp.base_amount_paise, pp.tax_rate_bp,
                                                pp.charge_amount_paise));
        END LOOP;
    END IF;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'coupon.created', NULL,
            jsonb_build_object('coupon_id', c.id, 'name', c.name, 'purpose', c.purpose, 'kind', c.kind, 'status', c.status));
    RETURN jsonb_build_object('coupon_id', c.id, 'status', c.status, 'kind', c.kind, 'pricing', v_pricing);
END;
$$;

CREATE FUNCTION platform.generate_codes(p_coupon uuid, p_count integer, p_prefix text DEFAULT NULL, p_single_use boolean DEFAULT true,
                                        p_assigned_emails text[] DEFAULT NULL, p_actor uuid DEFAULT NULL, p_code text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    c billing_internal.coupons;
    v_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    v_prefix text := NULLIF(billing_internal.normalise_code(p_prefix), '');
    v_batch uuid := gen_random_uuid();
    v_codes jsonb := '[]'::jsonb;
    v_code text;
    v_bytes bytea;
    v_n integer;
    v_email text;
    v_id uuid;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = p_coupon FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'COUPON_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    v_n := coalesce(array_length(p_assigned_emails, 1), p_count);
    IF v_n IS NULL OR v_n < 1 OR v_n > 1000 OR (p_assigned_emails IS NOT NULL AND p_count IS NOT NULL AND p_count <> v_n)
       OR (v_prefix IS NOT NULL AND v_prefix !~ '^[0-9A-Z]{1,8}$') OR c.status = 'archived' THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_code IS NOT NULL THEN
        -- Vanity codes (§14.3): marketing campaigns with a cap only, one at a time.
        v_code := billing_internal.normalise_code(p_code);
        IF c.purpose <> 'marketing' OR c.max_redemptions IS NULL OR v_n <> 1 OR p_assigned_emails IS NOT NULL
           OR v_code !~ '^[0-9A-Z]{4,32}$' THEN
            RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
        END IF;
        INSERT INTO billing_internal.coupon_codes (coupon_id, code, batch_id, single_use)
        VALUES (c.id, v_code, v_batch, coalesce(p_single_use, false))
        ON CONFLICT (code) DO NOTHING RETURNING id INTO v_id;
        IF v_id IS NULL THEN
            RAISE 'CODE_EXISTS' USING ERRCODE = 'P0001';
        END IF;
        v_codes := jsonb_build_array(v_code);
    ELSE
        FOR i IN 1..v_n LOOP
            v_email := CASE WHEN p_assigned_emails IS NOT NULL THEN lower(btrim(p_assigned_emails[i])) END;
            LOOP
                -- 12 Crockford base32 characters (no I L O U): 60 bits from the CSPRNG.
                v_bytes := extensions.gen_random_bytes(12);
                v_code := coalesce(v_prefix, '');
                FOR j IN 0..11 LOOP
                    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, j) % 32) + 1, 1);
                END LOOP;
                BEGIN
                    INSERT INTO billing_internal.coupon_codes (coupon_id, code, batch_id, single_use, assigned_email)
                    VALUES (c.id, v_code, v_batch, coalesce(p_single_use, true), v_email)
                    ON CONFLICT (code) DO NOTHING RETURNING id INTO v_id;
                EXCEPTION WHEN check_violation THEN
                    RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
                END;
                EXIT WHEN v_id IS NOT NULL;
            END LOOP;
            -- Shown with hyphens for reading (groups of four); stored and matched without them.
            v_codes := v_codes || to_jsonb(regexp_replace(v_code, '(.{4})(?=.)', '\1-', 'g'));
        END LOOP;
    END IF;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'coupon.codes_generated', NULL,
            jsonb_build_object('coupon_id', c.id, 'batch_id', v_batch, 'count', v_n, 'assigned', p_assigned_emails IS NOT NULL,
                               'vanity', p_code IS NOT NULL));
    RETURN jsonb_build_object('batch_id', v_batch, 'codes', v_codes);
END;
$$;

CREATE FUNCTION platform.register_provider_offer(p_coupon uuid, p_plan_price uuid, p_supply_type text, p_offer_id text, p_amount bigint,
                                                 p_redemption_type text, p_cycles integer, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    c billing_internal.coupons;
    pp public.plan_prices;
    v_expected bigint;
    v_id uuid;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = p_coupon FOR UPDATE;
    SELECT * INTO pp FROM public.plan_prices x WHERE x.id = p_plan_price;
    IF c.id IS NULL OR pp.id IS NULL THEN
        RAISE 'COUPON_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF c.kind NOT IN ('percent', 'amount') OR p_supply_type NOT IN ('intra', 'inter') OR p_offer_id IS NULL
       OR p_offer_id !~ '^[A-Za-z0-9_]{1,64}$' THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    v_expected := (billing_internal.coupon_pricing(c.kind, c.percent_bp, c.amount_off_paise, pp.base_amount_paise, pp.tax_rate_bp,
                                                   pp.charge_amount_paise) ->> ('offer_' || p_supply_type))::bigint;
    IF p_amount IS DISTINCT FROM v_expected THEN
        RAISE 'OFFER_AMOUNT_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    -- The Razorpay offer's redemption terms must say what the coupon says (§14.1: single use = the first cycle).
    IF NOT ((c.duration = 'once' AND p_redemption_type = 'single_use')
            OR (c.duration = 'repeating' AND p_redemption_type = 'limited_cycles' AND p_cycles = c.duration_cycles)
            OR (c.duration = 'forever' AND p_redemption_type = 'forever')) THEN
        RAISE 'OFFER_TERMS_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM billing_internal.coupon_provider_offers o
                WHERE o.provider_offer_id = p_offer_id AND (o.coupon_id <> c.id OR o.plan_price_id <> pp.id)) THEN
        RAISE 'OFFER_IN_USE' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO billing_internal.coupon_provider_offers (coupon_id, plan_price_id, supply_type, provider_offer_id, offer_amount_paise,
                                                         redemption_type, cycles, registered_by)
    VALUES (c.id, pp.id, p_supply_type, p_offer_id, p_amount, p_redemption_type,
            CASE WHEN p_redemption_type = 'limited_cycles' THEN p_cycles END, v_actor)
    ON CONFLICT (coupon_id, plan_price_id, supply_type) DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
        RAISE 'OFFER_EXISTS' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'coupon.offer_registered', NULL,
            jsonb_build_object('coupon_id', c.id, 'plan_price_id', pp.id, 'supply_type', p_supply_type, 'offer_id', p_offer_id,
                               'amount_paise', p_amount));
    RETURN jsonb_build_object('offer_row_id', v_id, 'amount_paise', p_amount);
END;
$$;

CREATE FUNCTION platform.set_coupon_status(p_coupon uuid, p_status text, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    c billing_internal.coupons;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    v_reason := private.platform_reason(p_reason);
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = p_coupon FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'COUPON_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_status NOT IN ('active', 'paused', 'archived') OR (c.status = 'archived' AND p_status <> 'archived') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_status = 'active' AND c.kind IN ('percent', 'amount') THEN
        IF NOT coalesce((SELECT ps.offer_coupons_enabled FROM public.platform_settings ps WHERE ps.id), false) THEN
            RAISE 'OFFER_COUPONS_DISABLED' USING ERRCODE = 'P0001';
        END IF;
        -- §14.4: one registered Razorpay offer per supply type for every live price the coupon applies to.
        IF EXISTS (SELECT 1 FROM public.plan_prices x
                    WHERE x.billing_model = 'flat_recurring' AND (x.active_until IS NULL OR x.active_until > now())
                      AND EXISTS (SELECT 1 FROM billing_internal.coupon_applicability ap
                                   WHERE ap.coupon_id = c.id AND (ap.plan_price_id = x.id OR ap.plan_id = x.plan_id OR ap.billing_model = x.billing_model))
                      AND (SELECT count(*) FROM billing_internal.coupon_provider_offers o WHERE o.coupon_id = c.id AND o.plan_price_id = x.id) < 2)
           OR NOT EXISTS (SELECT 1 FROM billing_internal.coupon_provider_offers o WHERE o.coupon_id = c.id) THEN
            RAISE 'OFFERS_MISSING' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    UPDATE billing_internal.coupons x SET status = p_status WHERE x.id = c.id;
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'coupon.status_set', NULL,
            jsonb_build_object('coupon_id', c.id, 'before', c.status, 'after', p_status, 'reason', v_reason));
    RETURN jsonb_build_object('coupon_id', c.id, 'status', p_status);
END;
$$;

CREATE FUNCTION platform.apply_coupon_to_tenant(p_tenant uuid, p_code text, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    s public.tenant_subscriptions;
    k billing_internal.coupon_codes;
    c billing_internal.coupons;
    v_owner uuid;
    v_price uuid;
    v_check text;
    v_reconfirm boolean;
    v_id uuid;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    v_reason := private.platform_reason(p_reason);
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF s.status = 'incomplete' THEN
        v_reconfirm := false;
    ELSIF s.status IN ('trialing', 'active') AND NOT s.cancel_at_period_end AND s.pending_provider_subscription_id IS NULL THEN
        -- §14.5 step 6: after the mandate the provider subscription cannot take a new start or (UPI) an offer: the owner re-confirms.
        v_reconfirm := true;
    ELSE
        RAISE 'SUBSCRIPTION_STATE_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM billing_internal.coupon_redemptions x WHERE x.tenant_id = p_tenant AND x.status IN ('reserved', 'applied')) THEN
        RAISE 'COUPON_STACKING' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO k FROM billing_internal.coupon_codes x WHERE x.code = billing_internal.normalise_code(p_code);
    IF k.id IS NULL THEN
        RAISE 'COUPON_INVALID' USING ERRCODE = 'P0001';
    END IF;
    PERFORM 1 FROM billing_internal.coupons x WHERE x.id = k.coupon_id FOR UPDATE;
    PERFORM 1 FROM billing_internal.coupon_codes x WHERE x.id = k.id FOR UPDATE;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = k.coupon_id;
    SELECT m.user_id INTO v_owner FROM public.memberships m
     WHERE m.tenant_id = p_tenant AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1;
    v_price := coalesce(s.plan_price_id, billing_internal.standard_price(now()));
    v_check := billing_internal.coupon_eligibility(c.id, k.id, p_tenant, v_owner, v_price, now());
    IF v_check IS NOT NULL
       OR (c.kind = 'trial_extension' AND s.status <> 'trialing' AND NOT (s.status = 'incomplete' AND s.trial_eligible))
       OR (s.status = 'incomplete' AND c.kind IN ('free_cycles', 'uat') AND NOT s.trial_eligible) THEN
        RAISE 'COUPON_%', upper(coalesce(v_check, 'invalid')) USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO billing_internal.coupon_redemptions AS x (coupon_id, coupon_code_id, tenant_id, owner_user_id, plan_price_id, channel,
                                                        applied_by, status, reserved_until, reconfirm, reason)
    VALUES (c.id, k.id, p_tenant, v_owner, v_price, 'admin', v_actor, 'reserved', NULL, v_reconfirm, v_reason)
    RETURNING x.id INTO v_id;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, reason, payload)
    VALUES (p_tenant, 'base', 'coupon.reserved', s.status, s.status, 'platform_admin', v_actor, v_reason,
            jsonb_build_object('redemption_id', v_id, 'kind', c.kind, 'channel', 'admin', 'reconfirm', v_reconfirm));
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'coupon.applied_to_tenant', p_tenant,
            jsonb_build_object('redemption_id', v_id, 'coupon_id', c.id, 'reconfirm', v_reconfirm, 'reason', v_reason));
    RETURN jsonb_build_object('redemption_id', v_id, 'reconfirm', v_reconfirm);
END;
$$;

CREATE FUNCTION platform.revoke_redemption(p_redemption uuid, p_reason text, p_actor uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
    v_actor uuid;
    v_channel text;
    v_reason text;
    r billing_internal.coupon_redemptions;
    v_status text;
BEGIN
    SELECT x.actor, x.channel INTO v_actor, v_channel FROM private.platform_actor(p_actor) x;
    v_reason := private.platform_reason(p_reason);
    SELECT * INTO r FROM billing_internal.coupon_redemptions x WHERE x.id = p_redemption FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'REDEMPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF r.status NOT IN ('reserved', 'applied') THEN
        RAISE 'REDEMPTION_NOT_LIVE' USING ERRCODE = 'P0001';
    END IF;
    -- §14.6: discounts stop on our invoices at once (a registered offer is removed in the Razorpay Dashboard, runbook; reconcile
    -- alerts a discounted capture); free time already scheduled runs on unless the admin force-expires the clinic.
    UPDATE billing_internal.coupon_redemptions x
       SET status = 'revoked', ends_at = now(), reason = v_reason, version = x.version + 1
     WHERE x.id = r.id;
    SELECT s.status INTO v_status FROM public.tenant_subscriptions s WHERE s.tenant_id = r.tenant_id;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, actor_id, reason, payload)
    VALUES (r.tenant_id, 'base', 'coupon.revoked', v_status, v_status, 'platform_admin', v_actor, v_reason,
            jsonb_build_object('redemption_id', r.id, 'before', r.status));
    INSERT INTO public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
    VALUES (v_actor, v_channel, 'coupon.redemption_revoked', r.tenant_id,
            jsonb_build_object('redemption_id', r.id, 'before', r.status, 'reason', v_reason));
    RETURN jsonb_build_object('redemption_id', r.id, 'status', 'revoked');
END;
$$;

REVOKE ALL ON FUNCTION platform.create_coupon(jsonb, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION platform.generate_codes(uuid, integer, text, boolean, text[], uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION platform.register_provider_offer(uuid, uuid, text, text, bigint, text, integer, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION platform.set_coupon_status(uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION platform.apply_coupon_to_tenant(uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION platform.revoke_redemption(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
-- The platform portal (aal2 platform admins, V2-13c) and the SQL editor / service role (p_actor) per the §8.1 actor rule.
GRANT EXECUTE ON FUNCTION platform.create_coupon(jsonb, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.generate_codes(uuid, integer, text, boolean, text[], uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.register_provider_offer(uuid, uuid, text, text, bigint, text, integer, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.set_coupon_status(uuid, text, text, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.apply_coupon_to_tenant(uuid, text, text, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION platform.revoke_redemption(uuid, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION platform.create_coupon(jsonb, uuid) IS
    '13B-06 (SUB §14.3): creates a campaign from a jsonb spec (kind CHECKs; percent/amount refused while offer_coupons_enabled is false and created paused; applicability defaults to the Standard plan). Returns both supply-type totals and offer amounts per live price. Actor rule; audit coupon.created.';
COMMENT ON FUNCTION platform.generate_codes(uuid, integer, text, boolean, text[], uuid, text) IS
    '13B-06 (SUB §14.3): generates single-use codes (12 Crockford base32 characters, optional prefix, optional assigned emails) or one vanity code for a capped marketing campaign; returns the codes ONCE (never stored in the audit log).';
COMMENT ON FUNCTION platform.register_provider_offer(uuid, uuid, text, text, bigint, text, integer, uuid) IS
    '13B-06 (SUB §14.4): registers the Razorpay flat offer of a percent/amount coupon for one price and supply type; refuses an amount other than the computed one (OFFER_AMOUNT_MISMATCH) and terms other than the coupon''s duration.';
COMMENT ON FUNCTION platform.set_coupon_status(uuid, text, text, uuid) IS
    '13B-06: active | paused | archived; enabling a percent/amount coupon needs the switch and both supply-type offers for every live price (OFFERS_MISSING).';
COMMENT ON FUNCTION platform.apply_coupon_to_tenant(uuid, text, text, uuid) IS
    '13B-06 (SUB §14.5 step 6): attaches a code to a clinic: before checkout a reservation used at checkout; after the mandate a re-confirm task (the owner re-confirms AutoPay with the coupon). Same constraints as checkout; COUPON_STACKING, COUPON_INVALID, COUPON_ALREADY_USED.';
COMMENT ON FUNCTION platform.revoke_redemption(uuid, text, uuid) IS
    '13B-06 (SUB §14.6): revokes a live redemption (abuse): no further discount lines; free time already scheduled runs on.';

-- 8. Owner view and the service-role entry ----------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.my_billing_overview()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tenant uuid := (SELECT authz.billing_tenant_ids() LIMIT 1);
    s public.tenant_subscriptions;
    v_profile jsonb;
    v_price jsonb;
    v_open boolean;
    v_coupon jsonb;
BEGIN
    IF auth.uid() IS NULL OR v_tenant IS NULL THEN
        RETURN NULL;
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = v_tenant;
    SELECT jsonb_build_object('legal_name', b.legal_name, 'gstin', b.gstin, 'state_code', b.state_code, 'address', b.address,
                              'billing_email', b.billing_email, 'whatsapp_billing_opt_in', b.whatsapp_billing_opt_in,
                              'plans_branches', b.plans_branches, 'version', b.version)
      INTO v_profile FROM public.billing_profiles b WHERE b.tenant_id = v_tenant;
    SELECT jsonb_build_object('id', pp.id, 'base_paise', pp.base_amount_paise, 'charge_paise', pp.charge_amount_paise,
                              'trial_days', coalesce(p.trial_days, 14))
      INTO v_price
      FROM public.plan_prices pp JOIN public.plans p ON p.id = pp.plan_id
     WHERE p.code = 'standard' AND p.kind = 'base' AND p.purchasable AND p.status = 'active'
       AND pp.active_from <= now() AND (pp.active_until IS NULL OR pp.active_until > now())
     ORDER BY pp.active_from DESC LIMIT 1;
    SELECT (ps.public_signup_open AND ps.supplier_gstin IS NOT NULL) INTO v_open FROM public.platform_settings ps LIMIT 1;
    -- 13B-06 (SUB §14.3 RLS): the clinic's live (or last ended) coupon without the code or any id.
    SELECT jsonb_build_object('name', c.name, 'kind', c.kind, 'duration', c.duration, 'status', r.status, 'free_until', r.free_until,
                              'start_at', r.start_at, 'cycles_total', r.cycles_total, 'cycles_used', r.cycles_used,
                              'discount_base_paise', r.discount_base_paise, 'reconfirm', r.reconfirm AND r.status = 'reserved',
                              'trial_extra_days', c.trial_extra_days, 'free_cycles', c.free_cycles)
      INTO v_coupon
      FROM billing_internal.coupon_redemptions r JOIN billing_internal.coupons c ON c.id = r.coupon_id
     WHERE r.tenant_id = v_tenant AND r.status IN ('reserved', 'applied')
       AND (r.status = 'applied' OR r.reconfirm)
     ORDER BY r.reserved_at DESC LIMIT 1;
    RETURN jsonb_build_object(
        'tenant_id', v_tenant,
        'status', s.status,
        'access_level', billing_internal.tenant_access_level(v_tenant, now()),
        'trial_start', s.trial_start, 'trial_end', s.trial_end,
        'current_period_end', s.current_period_end, 'access_ends_at', s.access_ends_at,
        'cancel_at_period_end', s.cancel_at_period_end, 'canceled_at', s.canceled_at, 'grace_until', s.grace_until,
        'comp_until', s.comp_until, 'mandate_method', s.mandate_method, 'mandate_display', s.mandate_display,
        'trial_eligible', s.trial_eligible,
        'checkout_pending', s.status = 'incomplete' AND s.provider_subscription_id IS NOT NULL
                            AND coalesce(s.provider_status, 'created') = 'created',
        'checkout_started_at', s.checkout_started_at,
        'funded_until', s.funded_until, 'funded_by', s.funded_by,
        'coupon', v_coupon,
        'version', s.version,
        'profile', v_profile,
        'price', v_price,
        'signup_open', coalesce(v_open, false));
END;
$$;

-- Owner replacement terms (resume / change method carry the coupon, re-confirm applies the attached one): the first-charge instant
-- and the offer id, decided here so the action never computes a coupon in TypeScript.
CREATE FUNCTION billing_internal.replacement_terms(p_tenant uuid, p_mode text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    s public.tenant_subscriptions;
    r billing_internal.coupon_redemptions;
    c billing_internal.coupons;
    v_anchor timestamptz;
    v_terms jsonb;
BEGIN
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    SELECT * INTO r FROM billing_internal.coupon_redemptions x WHERE x.tenant_id = p_tenant AND x.status IN ('reserved', 'applied');
    v_anchor := CASE WHEN p_mode = 'repurchase' OR s.status = 'past_due' THEN NULL
                     WHEN s.status = 'trialing' THEN greatest(s.trial_end, coalesce(s.funded_until, s.trial_end))
                     ELSE s.current_period_end END;
    IF p_mode = 'reconfirm' THEN
        IF r.id IS NULL OR r.status <> 'reserved' OR NOT r.reconfirm OR s.status NOT IN ('trialing', 'active') THEN
            RETURN jsonb_build_object('allowed', false);
        END IF;
        v_anchor := CASE WHEN s.status = 'trialing' THEN s.trial_end ELSE s.current_period_end END;
        v_terms := billing_internal.coupon_terms(r.coupon_id, coalesce(r.plan_price_id, s.plan_price_id), billing_internal.supply_type(p_tenant),
                                                 v_anchor);
        IF (v_terms ->> 'kind') IN ('percent', 'amount') AND (v_terms ->> 'offer_id') IS NULL THEN
            RETURN jsonb_build_object('allowed', false);
        END IF;
        RETURN jsonb_build_object('allowed', true, 'start_at', v_terms ->> 'start_at', 'offer_id', v_terms ->> 'offer_id');
    END IF;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = r.coupon_id;
    RETURN jsonb_build_object(
        'allowed', true,
        'start_at', CASE WHEN v_anchor > p_now THEN v_anchor END,
        -- §14.6: resume carries the offer; a method change carries only a `forever` offer (else the remaining cycles are forfeited).
        'offer_id', CASE WHEN r.status = 'applied' AND c.kind IN ('percent', 'amount')
                              AND (r.cycles_total IS NULL OR r.cycles_used < r.cycles_total)
                              AND (p_mode = 'resume' OR (p_mode = 'change_method' AND c.duration = 'forever')) THEN r.offer_id END);
END;
$$;
REVOKE ALL ON FUNCTION billing_internal.replacement_terms(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION billing_internal.replacement_terms(uuid, text, timestamptz) TO service_role;

-- begin_replacement (000185 body) + reconfirm (a re-confirm task is reserved and the clinic is trialing or active, not cancelling).
CREATE OR REPLACE FUNCTION billing_internal.begin_replacement(p_tenant uuid, p_sub text, p_mode text, p_now timestamptz, p_expected_version integer DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
BEGIN
    IF p_tenant IS NULL OR p_now IS NULL OR p_sub IS NULL OR p_sub !~ '^[A-Za-z0-9_]{1,64}$'
       OR p_mode NOT IN ('resume', 'change_method', 'repurchase', 'reconfirm') THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF p_expected_version IS NOT NULL AND s.version <> p_expected_version THEN
        RAISE 'ROW_CHANGED' USING ERRCODE = 'P0001';
    END IF;
    IF (p_mode = 'resume' AND NOT (s.status IN ('trialing', 'active') AND s.cancel_at_period_end))
       OR (p_mode = 'change_method' AND NOT (s.status IN ('trialing', 'active', 'past_due') AND NOT s.cancel_at_period_end))
       OR (p_mode = 'repurchase' AND s.status NOT IN ('expired', 'archived'))
       OR (p_mode = 'reconfirm' AND NOT (s.status IN ('trialing', 'active') AND NOT s.cancel_at_period_end
                                         AND EXISTS (SELECT 1 FROM billing_internal.coupon_redemptions x
                                                      WHERE x.tenant_id = p_tenant AND x.status = 'reserved' AND x.reconfirm))) THEN
        RAISE 'MODE_NOT_ALLOWED' USING ERRCODE = 'P0001';
    END IF;
    IF s.pending_provider_subscription_id IS NOT NULL AND s.pending_started_at > p_now - interval '60 minutes' THEN
        RAISE 'CHECKOUT_IN_PROGRESS' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM public.tenant_subscriptions o
                WHERE (o.provider_subscription_id = p_sub OR o.pending_provider_subscription_id = p_sub) AND o.tenant_id <> p_tenant) THEN
        RAISE 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF s.pending_provider_subscription_id IS NOT NULL AND s.pending_provider_subscription_id <> p_sub THEN
        PERFORM billing_internal.queue_cancel(s.pending_provider_subscription_id, p_tenant, false, 'superseded_replacement');
    END IF;
    UPDATE public.tenant_subscriptions t
       SET pending_provider_subscription_id = p_sub, pending_mode = p_mode, pending_started_at = p_now, version = t.version + 1,
           updated_at = p_now
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', 'checkout.started', s.status, s.status, 'owner',
            jsonb_build_object('provider_subscription_id', p_sub, 'mode', p_mode), p_now);
    RETURN jsonb_build_object('status', s.status, 'mode', p_mode, 'trial_end', s.trial_end, 'current_period_end', s.current_period_end,
                              'version', s.version + 1);
END;
$$;

-- complete_replacement (000185 body) + funded-aware access, and reconfirm: the attached coupon applies to the new subscription
-- (free time → funded_until; a trial extension moves trial_end); a method change without a carried offer forfeits remaining cycles.
CREATE OR REPLACE FUNCTION billing_internal.complete_replacement(p_tenant uuid, p_snapshot jsonb, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
    s public.tenant_subscriptions;
    v_old text;
    v_mode text;
    v_status text := p_snapshot ->> 'status';
    v_cfg jsonb;
    v_buffer interval;
    v_res jsonb;
    v_start timestamptz := (p_snapshot ->> 'start_at')::timestamptz;
    r billing_internal.coupon_redemptions;
    c billing_internal.coupons;
    v_funded timestamptz;
    v_trial_end timestamptz;
BEGIN
    PERFORM billing_internal.snapshot_assert(p_snapshot);
    SELECT * INTO s FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
        RAISE 'SUBSCRIPTION_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    IF s.pending_provider_subscription_id IS NULL OR s.pending_provider_subscription_id IS DISTINCT FROM (p_snapshot ->> 'subscription_id')
       OR (p_snapshot ->> 'tenant_id' IS NOT NULL AND (p_snapshot ->> 'tenant_id') <> p_tenant::text) THEN
        RAISE 'PROVIDER_SUBSCRIPTION_MISMATCH' USING ERRCODE = 'P0001';
    END IF;
    IF v_status NOT IN ('authenticated', 'active') THEN
        RETURN jsonb_build_object('outcome', 'pending', 'status', s.status);
    END IF;
    v_old := s.provider_subscription_id;
    v_mode := s.pending_mode;
    v_cfg := billing_internal.lifecycle_cfg(p_tenant);
    v_buffer := make_interval(hours => coalesce((v_cfg ->> 'buffer_hours')::integer, 24));
    v_funded := s.funded_until;
    v_trial_end := s.trial_end;
    SELECT * INTO r FROM billing_internal.coupon_redemptions x WHERE x.tenant_id = p_tenant AND x.status IN ('reserved', 'applied') FOR UPDATE;
    SELECT * INTO c FROM billing_internal.coupons x WHERE x.id = r.coupon_id;

    IF v_mode = 'reconfirm' AND r.id IS NOT NULL AND r.status = 'reserved' AND r.reconfirm THEN
        -- §14.5 step 6: the attached coupon now belongs to the new subscription; its first debit is the snapshot's start_at.
        IF c.kind IN ('free_cycles', 'uat') AND v_start IS NOT NULL
           AND v_start > (CASE WHEN s.status = 'trialing' THEN s.trial_end ELSE s.current_period_end END) THEN
            v_funded := v_start;
        ELSIF c.kind = 'trial_extension' AND s.status = 'trialing' AND v_start IS NOT NULL AND v_start > s.trial_end THEN
            v_trial_end := v_start;
        END IF;
        UPDATE billing_internal.coupon_redemptions x
           SET status = 'applied', applied_at = p_now, reconfirm = false, provider_subscription_id = p_snapshot ->> 'subscription_id',
               start_at = v_start, free_until = CASE WHEN c.kind IN ('free_cycles', 'uat') THEN v_funded END,
               supply_type = coalesce(x.supply_type, billing_internal.supply_type(p_tenant)),
               offer_id = CASE WHEN c.kind IN ('percent', 'amount') THEN
                   (SELECT o.provider_offer_id FROM billing_internal.coupon_provider_offers o
                     WHERE o.coupon_id = c.id AND o.plan_price_id = coalesce(x.plan_price_id, s.plan_price_id)
                       AND o.supply_type = billing_internal.supply_type(p_tenant)) END,
               discount_base_paise = CASE WHEN c.kind IN ('percent', 'amount') THEN
                   (SELECT (billing_internal.coupon_pricing(c.kind, c.percent_bp, c.amount_off_paise, pp.base_amount_paise, pp.tax_rate_bp,
                                                            pp.charge_amount_paise) ->> 'discount_base')::bigint
                      FROM public.plan_prices pp WHERE pp.id = coalesce(x.plan_price_id, s.plan_price_id)) ELSE 0 END,
               cycles_total = CASE WHEN c.kind IN ('percent', 'amount') THEN
                   CASE c.duration WHEN 'once' THEN 1 WHEN 'repeating' THEN c.duration_cycles END
                   WHEN c.kind = 'free_cycles' THEN c.free_cycles ELSE 1 END,
               version = x.version + 1
         WHERE x.id = r.id;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (p_tenant, 'base', 'coupon.applied', s.status, s.status, 'owner',
                jsonb_build_object('redemption_id', r.id, 'kind', c.kind, 'channel', 'admin', 'free_until', v_funded), p_now);
    ELSIF v_mode = 'change_method' AND r.id IS NOT NULL AND r.status = 'applied' AND c.kind IN ('percent', 'amount')
          AND c.duration <> 'forever' AND (r.cycles_total IS NULL OR r.cycles_used < r.cycles_total) THEN
        -- §14.6: a repeating/once offer does not carry to a new mandate; the remaining discounted cycles are forfeited.
        UPDATE billing_internal.coupon_redemptions x SET status = 'forfeited', ends_at = p_now, version = x.version + 1 WHERE x.id = r.id;
        INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
        VALUES (p_tenant, 'base', 'coupon.forfeited', s.status, s.status, 'owner',
                jsonb_build_object('redemption_id', r.id, 'reason', 'change_method'), p_now);
    ELSIF r.id IS NOT NULL AND r.status = 'applied' THEN
        UPDATE billing_internal.coupon_redemptions x SET provider_subscription_id = p_snapshot ->> 'subscription_id', version = x.version + 1
         WHERE x.id = r.id;
    END IF;

    UPDATE public.tenant_subscriptions t
       SET provider_subscription_id = s.pending_provider_subscription_id, pending_provider_subscription_id = NULL, pending_mode = NULL,
           pending_started_at = NULL, provider_status = v_status, provider_paid_count = 0, provider_synced_at = NULL,
           cancel_at_period_end = false, canceled_at = NULL, cancel_source = NULL, mandate_revoked_at = NULL,
           mandate_authenticated_at = coalesce((p_snapshot ->> 'authenticated_at')::timestamptz, p_now),
           mandate_method = coalesce(p_snapshot -> 'mandate' ->> 'method', t.mandate_method),
           mandate_display = coalesce(p_snapshot -> 'mandate' ->> 'display', t.mandate_display),
           trial_end = CASE WHEN t.status = 'trialing' THEN v_trial_end ELSE t.trial_end END,
           funded_until = CASE WHEN v_mode = 'repurchase' THEN NULL ELSE v_funded END,
           access_ends_at = CASE
               WHEN v_mode IN ('resume', 'change_method', 'reconfirm') AND t.status = 'trialing'
                   THEN greatest(v_trial_end, coalesce(v_funded, v_trial_end)) + v_buffer
               WHEN v_mode IN ('resume', 'change_method', 'reconfirm') AND t.status = 'active'
                   THEN greatest(t.current_period_end, coalesce(v_funded, t.current_period_end)) + v_buffer
               ELSE t.access_ends_at END,
           version = t.version + 1, updated_at = p_now
     WHERE t.tenant_id = p_tenant;
    INSERT INTO public.subscription_events (tenant_id, subject, type, from_status, to_status, actor_type, payload, occurred_at)
    VALUES (p_tenant, 'base', CASE v_mode WHEN 'resume' THEN 'subscription.resumed' WHEN 'change_method' THEN 'mandate.replaced'
                                          WHEN 'reconfirm' THEN 'mandate.reconfirmed' ELSE 'subscription.repurchased' END,
            s.status, s.status, 'provider',
            jsonb_build_object('mode', v_mode, 'provider_subscription_id', p_snapshot ->> 'subscription_id'), p_now);

    -- The old subscription: at cycle end when its mandate covers a running paid cycle (method change, re-confirm), else now.
    PERFORM billing_internal.queue_cancel(v_old, p_tenant, v_mode IN ('change_method', 'reconfirm') AND s.status = 'active',
                                          'replaced_' || v_mode);
    v_res := jsonb_build_object('outcome', 'replaced', 'mode', v_mode, 'old_subscription_id', v_old,
                                'old_at_cycle_end', v_mode IN ('change_method', 'reconfirm') AND s.status = 'active');
    IF v_mode = 'repurchase' THEN
        v_res := v_res || jsonb_build_object('applied', billing_internal.apply_provider_state(p_tenant, p_snapshot, NULL, p_now));
    END IF;
    RETURN v_res;
END;
$$;

-- billing_owner_command_system (000184 body) + replacement_terms.
CREATE OR REPLACE FUNCTION public.billing_owner_command_system(p_action text, p_tenant uuid, p_actor uuid, p_args jsonb, p_now timestamptz)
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
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' OR p_tenant IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'cancel' THEN
        RETURN billing_internal.owner_cancel(p_tenant, p_actor, p_now, (p_args ->> 'expected_version')::integer);
    ELSIF p_action = 'begin_replacement' THEN
        RETURN billing_internal.begin_replacement(p_tenant, p_args ->> 'subscription_id', p_args ->> 'mode', p_now,
                                                  (p_args ->> 'expected_version')::integer);
    ELSIF p_action = 'complete_replacement' THEN
        RETURN billing_internal.complete_replacement(p_tenant, p_args -> 'snapshot', p_now);
    ELSIF p_action = 'replacement_terms' THEN
        RETURN billing_internal.replacement_terms(p_tenant, p_args ->> 'mode', p_now);
    ELSIF p_action = 'pending' THEN
        RETURN (SELECT jsonb_build_object('pending_subscription_id', t.pending_provider_subscription_id, 'mode', t.pending_mode,
                                          'subscription_id', t.provider_subscription_id, 'version', t.version)
                  FROM public.tenant_subscriptions t WHERE t.tenant_id = p_tenant);
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;

-- The coupon entry of the owner onboarding actions (features/subscriptions/system.ts, after the session, owner and clinic checks):
-- preview | reserve | release.
CREATE FUNCTION public.billing_coupon_system(p_action text, p_tenant uuid, p_owner uuid, p_args jsonb, p_now timestamptz)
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
    IF p_now IS NULL OR p_now < now() - interval '1 day' OR p_now > now() + interval '400 days' OR p_tenant IS NULL OR p_owner IS NULL THEN
        RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
    END IF;
    IF p_action = 'preview' THEN
        IF char_length(coalesce(p_args ->> 'code', '')) NOT BETWEEN 1 AND 64 THEN
            RETURN jsonb_build_object('status', 'invalid');
        END IF;
        RETURN billing_internal.coupon_preview(p_tenant, p_owner, p_args ->> 'code', p_now);
    ELSIF p_action = 'reserve' THEN
        IF p_args ->> 'code' IS NOT NULL AND char_length(p_args ->> 'code') NOT BETWEEN 1 AND 64 THEN
            RETURN jsonb_build_object('status', 'invalid');
        END IF;
        RETURN billing_internal.coupon_reserve(p_tenant, p_owner, p_args ->> 'code', p_now);
    ELSIF p_action = 'release' THEN
        RETURN to_jsonb(billing_internal.coupon_release(p_tenant, (p_args ->> 'redemption_id')::uuid, p_now));
    END IF;
    RAISE EXCEPTION 'INPUT_INVALID' USING ERRCODE = 'P0001';
END;
$$;
REVOKE ALL ON FUNCTION public.billing_coupon_system(text, uuid, uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.billing_coupon_system(text, uuid, uuid, jsonb, timestamptz) TO service_role;
COMMENT ON FUNCTION public.billing_coupon_system(text, uuid, uuid, jsonb, timestamptz) IS
    '13B-06: the owner coupon actions'' entry (service role; features/subscriptions/system.ts after the session, owner and clinic checks): preview (no reservation; coupon.tenant limit) | reserve (Start trial) | release (a checkout that failed to start).';

-- 9. Rate limits (private.rate_limit_policies from 000181 + three rows) -----------------------------------------------------------
CREATE OR REPLACE FUNCTION private.rate_limit_policies()
 RETURNS TABLE(bucket text, window_s integer, max_hits integer, scope text)
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO ''
AS $function$
    SELECT v.bucket, v.window_s, v.max_hits, v.scope
      FROM (VALUES
          -- API v1 (12A-05, D-14): per key and per clinic.
          ('api.key',            60,  120, 'internal'),
          ('api.tenant',         60,  600, 'internal'),
          -- AI (12B, D-14): per user and per clinic.
          ('ai.user',            60,   10, 'user'),
          ('ai.tenant',          60,   60, 'tenant'),
          -- Staff typeaheads (D-14: patient/medicine/terminology search per user 120); one bucket per surface.
          ('search.patients',    60,  120, 'user'),
          ('search.medicines',   60,  120, 'user'),
          ('search.terminology', 60,  120, 'user'),
          -- Public token routes /r, /reschedule, /reports (pages and their API routes share one bucket per address).
          ('public.token_ip',    60,   30, 'ip'),
          -- Invitation sends (invite and resend) per clinic: 20 per hour.
          ('invite.tenant',    3600,   20, 'tenant'),
          -- The installed app's session-status poll and the command palette, per user.
          ('session.status',     60,   60, 'user'),
          ('palette.user',       60,   60, 'user'),
          -- V2-11 11-07 (review MEDIUM-1): re-authentication and the email-change confirmation, per user and per session
          -- (GoTrue's own per-address limit sees the app server's address for these server-side calls).
          ('auth.reauth.user',  600,   20, 'user'),
          ('auth.reauth.session', 600, 10, 'session'),
          -- V2-11 11-07 (review MEDIUM-3): auth events per user (log_auth_event only).
          ('auth.event.user',    60,   10, 'internal'),
          -- V2-13b 13B-02 (AUTH §3.1): owner signup code checks per address (key = HMAC of the normalised address, as the ip scope).
          ('signup.verify',     900,    5, 'ip'),
          -- V2-13b 13B-06 (SUB §14.5 step 2): coupon code checks, 5 per 15 minutes per user and per address, 20 per day per
          -- clinic (internal: the onboarding clinic is not `full`, so the clinic budget is spent inside billing_internal.coupon_preview).
          ('coupon.user',       900,    5, 'user'),
          ('coupon.ip',         900,    5, 'ip'),
          ('coupon.tenant',   86400,   20, 'internal')
      ) AS v(bucket, window_s, max_hits, scope)
$function$;

-- 10. Notices and the GSTIN alert see the real next debit (000185 / 000182 bodies) -----------------------------------------------
CREATE OR REPLACE FUNCTION billing_internal.notices_due(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, notice text, due_on date, at timestamptz, amount_paise bigint, owner_email text, billing_email text, clinic_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH today AS (SELECT (p_now AT TIME ZONE 'Asia/Kolkata')::date AS d),
    cand AS (
        -- debit reminders: the next scheduled charge (trial end, the coupon-deferred first debit, or the period end).
        SELECT s.tenant_id, 'debit_' || k.n || 'd' AS notice,
               CASE WHEN s.status = 'trialing' THEN greatest(s.trial_end, coalesce(s.funded_until, s.trial_end))
                    ELSE s.current_period_end END AS at, k.n
          FROM public.tenant_subscriptions s CROSS JOIN (VALUES (3), (1)) k(n)
         WHERE s.status IN ('trialing', 'active') AND NOT s.cancel_at_period_end
        UNION ALL
        SELECT s.tenant_id, 'grace_' || k.n || 'd', s.grace_until, k.n
          FROM public.tenant_subscriptions s CROSS JOIN (VALUES (2), (1)) k(n)
         WHERE s.status = 'past_due' AND s.grace_until IS NOT NULL
        UNION ALL
        SELECT s.tenant_id, 'period_end_3d', s.access_ends_at, 3
          FROM public.tenant_subscriptions s
         WHERE s.status IN ('trialing', 'active') AND s.cancel_at_period_end
        UNION ALL
        SELECT s.tenant_id, 'archive_' || k.n || 'd', s.archive_at, k.n
          FROM public.tenant_subscriptions s CROSS JOIN (VALUES (7), (1)) k(n)
         WHERE s.status = 'expired' AND s.archive_at IS NOT NULL
        UNION ALL
        SELECT s.tenant_id, 'purge_' || k.n || 'd', s.purge_at, k.n
          FROM public.tenant_subscriptions s CROSS JOIN (VALUES (30), (7), (1)) k(n)
         WHERE s.status = 'archived' AND s.purge_at IS NOT NULL
    )
    SELECT c.tenant_id, c.notice, (SELECT d FROM today), c.at,
           -- A discounted cycle ahead (percent/amount coupon with cycles left): its total; otherwise the plan charge.
           coalesce(
               (SELECT (billing_internal.coupon_pricing(cp.kind, cp.percent_bp, cp.amount_off_paise, pp.base_amount_paise, pp.tax_rate_bp,
                                                         pp.charge_amount_paise)
                        ->> CASE WHEN r.supply_type = 'intra' THEN 'total_intra' ELSE 'total_inter' END)::bigint
                  FROM billing_internal.coupon_redemptions r
                  JOIN billing_internal.coupons cp ON cp.id = r.coupon_id
                  JOIN public.tenant_subscriptions s ON s.tenant_id = r.tenant_id
                  JOIN public.plan_prices pp ON pp.id = s.plan_price_id
                 WHERE r.tenant_id = c.tenant_id AND r.status = 'applied' AND cp.kind IN ('percent', 'amount')
                   AND (r.cycles_total IS NULL OR r.cycles_used < r.cycles_total) AND c.notice LIKE 'debit\_%'),
               (SELECT pp.charge_amount_paise FROM public.tenant_subscriptions s JOIN public.plan_prices pp ON pp.id = s.plan_price_id
                 WHERE s.tenant_id = c.tenant_id)),
           (SELECT u.email FROM public.memberships m JOIN auth.users u ON u.id = m.user_id
             WHERE m.tenant_id = c.tenant_id AND m.role = 'owner' AND m.status = 'active' ORDER BY m.created_at LIMIT 1),
           NULL::text,
           (SELECT t.name FROM public.tenants t WHERE t.id = c.tenant_id)
      FROM cand c
     WHERE c.at IS NOT NULL
       AND (c.at AT TIME ZONE 'Asia/Kolkata')::date - c.n = (SELECT d FROM today)
       AND NOT EXISTS (SELECT 1 FROM billing_internal.billing_notices n
                        WHERE n.tenant_id = c.tenant_id AND n.notice = c.notice AND n.due_on = (SELECT d FROM today)
                          AND (n.sent_at IS NOT NULL OR n.claimed_at > p_now - interval '30 minutes'))
     ORDER BY c.tenant_id, c.notice
     LIMIT 500
$$;

CREATE OR REPLACE FUNCTION ops.alert_rule_debit_without_gstin(p_params jsonb)
RETURNS TABLE (firing boolean, details jsonb)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH due AS (
        SELECT count(*) AS n FROM public.tenant_subscriptions s
         WHERE NOT s.cancel_at_period_end AND s.provider_subscription_id IS NOT NULL
           -- 13B-06: a UAT/free-cycles clinic's first debit is funded_until, not its trial end (§14.8: no debit without a GSTIN).
           AND ((s.status = 'trialing' AND greatest(s.trial_end, coalesce(s.funded_until, s.trial_end))
                                           <= now() + make_interval(days => coalesce((p_params ->> 'days')::int, 5)))
             OR (s.status = 'active' AND s.current_period_end <= now() + make_interval(days => coalesce((p_params ->> 'days')::int, 5))))
           AND NOT (s.comp_until IS NOT NULL AND s.comp_until > now() + make_interval(days => coalesce((p_params ->> 'days')::int, 5))))
    SELECT due.n > 0 AND (SELECT ps.supplier_gstin FROM public.platform_settings ps LIMIT 1) IS NULL,
           jsonb_build_object('debits_due', due.n, 'days', coalesce((p_params ->> 'days')::int, 5),
                              'runbook', 'docs/runbooks/subscriptions-sql.md#gstin-slip')
      FROM due
$$;
