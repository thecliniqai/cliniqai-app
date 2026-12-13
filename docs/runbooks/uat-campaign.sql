-- docs/runbooks/uat-campaign.sql — create the `uat` campaign and its single-use codes (V2-15 15-06; SUB §14.8, SUB-COUPON-08).
--
-- WHO RUNS IT: the PO only, from their own machine, with psql against the PRODUCTION database (connection string from the
-- password manager), as the bootstrap admin. Agents never run it against any hosted project. It is proved on a local stack only.
-- It calls the merged platform RPCs only: platform.create_coupon and platform.generate_codes (000192; docs/runbooks/subscriptions-sql.md).
--
-- CODES ARE BEARER SECRETS. This script never prints a code to the terminal: the codes go only to the CSV file named by `csv_path`
-- (an absolute path on the PO's machine, outside any git checkout, that does not exist yet). The terminal shows counts only.
-- Delete the CSV once every invite is sent (docs/runbooks/uat.md section 3). Never paste the CSV into chat, a ticket or the repo.
--
-- Run (every value is required; the script refuses to run while any is unchanged, malformed or unsafe):
--
--   psql "$PRODUCTION_DB_URL" -X -q \
--     -v admin_user_id=<the bootstrap platform admin's auth user id> \
--     -v free_until=<UAT exit, ISO 8601 with offset, e.g. 2027-03-01T10:00:00+05:30 (SUB-D11)> \
--     -v valid_to=<last day a code can be redeemed, ISO 8601 with offset, before free_until> \
--     -v ai_preview=<on|off: grant the AI scribe preview (1,500 drafts a month) to UAT clinics; D4, the kill switch still rules> \
--     -v emails_file=<absolute path: one tester owner e-mail per line, codes bound to them>   (or -v clinic_count=<1..50>) \
--     -v csv_path=<absolute path ending .csv, e.g. /home/<you>/Downloads/uat-codes.csv> \
--     -f docs/runbooks/uat-campaign.sql
--
-- Optional: -v campaign_name='<name>' (default "UAT pilot"). Paths must not contain spaces.
-- Exit code 0 = committed (campaign and codes exist, CSV written). Any refusal or error = non-zero and nothing is committed.

\set ON_ERROR_STOP on
\set QUIET on
\pset pager off

-- 1. Defaults: every required value starts as a placeholder that the checks below refuse. -------------------------------------
\if :{?admin_user_id}
\else
  \set admin_user_id REPLACE-ME
\endif
\if :{?free_until}
\else
  \set free_until REPLACE-ME
\endif
\if :{?valid_to}
\else
  \set valid_to REPLACE-ME
\endif
\if :{?ai_preview}
\else
  \set ai_preview REPLACE-ME
\endif
\if :{?csv_path}
\else
  \set csv_path REPLACE-ME
\endif
\if :{?campaign_name}
\else
  \set campaign_name 'UAT pilot'
\endif
\if :{?clinic_count}
\else
  \set clinic_count ''
\endif
\if :{?emails_file}
  \set emails `cat :'emails_file' 2>/dev/null`
\else
  \set emails_file ''
  \set emails ''
\endif

-- File checks on the PO's machine (psql runs them locally): the CSV must not exist yet, and must not be inside a git checkout.
\set csv_exists `test -e :'csv_path' && echo yes || echo no`
\set csv_in_git `d=$(dirname :'csv_path' 2>/dev/null); git -C "$d" rev-parse --is-inside-work-tree 2>/dev/null || echo false`

-- 2. Validation (refuses with a named reason; nothing has been written yet). ---------------------------------------------------
SELECT set_config('uat_campaign.admin_user_id', :'admin_user_id', false),
       set_config('uat_campaign.free_until', :'free_until', false),
       set_config('uat_campaign.valid_to', :'valid_to', false),
       set_config('uat_campaign.ai_preview', :'ai_preview', false),
       set_config('uat_campaign.csv_path', :'csv_path', false),
       set_config('uat_campaign.csv_exists', :'csv_exists', false),
       set_config('uat_campaign.csv_in_git', :'csv_in_git', false),
       set_config('uat_campaign.campaign_name', :'campaign_name', false),
       set_config('uat_campaign.clinic_count', :'clinic_count', false),
       set_config('uat_campaign.emails_file', :'emails_file', false),
       set_config('uat_campaign.emails', :'emails', false) \gset uat_ignored_

DO $check$
DECLARE
    v_admin text := current_setting('uat_campaign.admin_user_id');
    v_free text := current_setting('uat_campaign.free_until');
    v_valid text := current_setting('uat_campaign.valid_to');
    v_ai text := current_setting('uat_campaign.ai_preview');
    v_csv text := current_setting('uat_campaign.csv_path');
    v_name text := btrim(current_setting('uat_campaign.campaign_name'));
    v_count text := current_setting('uat_campaign.clinic_count');
    v_emails_file text := current_setting('uat_campaign.emails_file');
    v_emails text[];
    v_free_ts timestamptz;
    v_valid_ts timestamptz;
BEGIN
    IF 'REPLACE-ME' IN (v_admin, v_free, v_valid, v_ai, v_csv) OR v_admin ~ '[<>]' OR v_free ~ '[<>]' OR v_valid ~ '[<>]' OR v_csv ~ '[<>]' THEN
        RAISE EXCEPTION 'uat-campaign refused: placeholder_unchanged (set admin_user_id, free_until, valid_to, ai_preview and csv_path)';
    END IF;
    IF v_admin !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR NOT EXISTS (SELECT 1 FROM public.platform_admins a WHERE a.user_id = v_admin::uuid AND a.revoked_at IS NULL) THEN
        RAISE EXCEPTION 'uat-campaign refused: admin_user_id_not_an_active_platform_admin';
    END IF;
    IF v_free !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$' OR v_valid !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$' THEN
        RAISE EXCEPTION 'uat-campaign refused: dates_need_iso8601_with_offset';
    END IF;
    v_free_ts := v_free::timestamptz;
    v_valid_ts := v_valid::timestamptz;
    IF v_free_ts <= now() + interval '14 days' OR v_free_ts > now() + interval '366 days' THEN
        RAISE EXCEPTION 'uat-campaign refused: free_until_must_be_15_to_366_days_ahead';
    END IF;
    IF v_valid_ts <= now() OR v_valid_ts >= v_free_ts THEN
        RAISE EXCEPTION 'uat-campaign refused: valid_to_must_be_in_the_future_and_before_free_until';
    END IF;
    IF v_ai NOT IN ('on', 'off') THEN
        RAISE EXCEPTION 'uat-campaign refused: ai_preview_must_be_on_or_off';
    END IF;
    IF v_csv !~ '^/[A-Za-z0-9._/-]+\.csv$' OR v_csv ~ '(^|/)\.\.(/|$)' THEN
        RAISE EXCEPTION 'uat-campaign refused: csv_path_must_be_an_absolute_path_ending_in_csv_without_spaces';
    END IF;
    IF current_setting('uat_campaign.csv_exists') <> 'no' THEN
        RAISE EXCEPTION 'uat-campaign refused: csv_path_exists (never overwrite an earlier code file)';
    END IF;
    IF current_setting('uat_campaign.csv_in_git') = 'true' THEN
        RAISE EXCEPTION 'uat-campaign refused: csv_path_is_inside_a_git_checkout (codes never go into a repository)';
    END IF;
    IF v_name = '' OR length(v_name) > 80 OR v_name ~ '[<>@]' THEN
        RAISE EXCEPTION 'uat-campaign refused: campaign_name_invalid';
    END IF;
    IF EXISTS (SELECT 1 FROM billing_internal.coupons c WHERE c.kind = 'uat' AND c.name = v_name AND c.status <> 'archived') THEN
        RAISE EXCEPTION 'uat-campaign refused: campaign_exists (a live uat campaign with this name is already there; generate more codes with subscriptions-sql.md)';
    END IF;
    IF (v_emails_file = '') = (v_count = '') THEN
        RAISE EXCEPTION 'uat-campaign refused: give exactly one of emails_file or clinic_count';
    END IF;
    IF v_emails_file <> '' THEN
        SELECT array_agg(lower(btrim(e))) INTO v_emails
          FROM unnest(string_to_array(current_setting('uat_campaign.emails'), E'\n')) e WHERE btrim(e) <> '';
        IF v_emails IS NULL THEN
            RAISE EXCEPTION 'uat-campaign refused: emails_file_empty_or_unreadable';
        END IF;
        IF EXISTS (SELECT 1 FROM unnest(v_emails) e WHERE e !~ '^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$')
           OR cardinality(v_emails) <> (SELECT count(DISTINCT e) FROM unnest(v_emails) e) OR cardinality(v_emails) > 50 THEN
            RAISE EXCEPTION 'uat-campaign refused: emails_file_has_a_malformed_or_duplicate_line_or_more_than_50';
        END IF;
    ELSIF v_count !~ '^[1-9][0-9]?$' OR v_count::int > 50 THEN
        RAISE EXCEPTION 'uat-campaign refused: clinic_count_must_be_1_to_50';
    END IF;
END
$check$;

-- 3. Create the campaign and its codes in one transaction; the codes stay in a session temp table until written to the CSV. -------
BEGIN;

CREATE TEMP TABLE uat_campaign_out ON COMMIT DROP AS
SELECT platform.create_coupon(
         jsonb_build_object(
           'name', btrim(current_setting('uat_campaign.campaign_name')),
           'purpose', 'uat',
           'kind', 'uat',
           'free_until', current_setting('uat_campaign.free_until')::timestamptz,
           'valid_to', current_setting('uat_campaign.valid_to')::timestamptz,
           'grant_entitlements', CASE current_setting('uat_campaign.ai_preview')
             WHEN 'on' THEN '[{"key": "ai.scribe", "enabled": true},
                              {"key": "ai.scribe.monthly_drafts", "enabled": true, "limit_value": 1500}]'::jsonb
             ELSE '[]'::jsonb END),
         p_actor => current_setting('uat_campaign.admin_user_id')::uuid) AS created;

CREATE TEMP TABLE uat_campaign_codes ON COMMIT DROP AS
WITH emails AS (
    SELECT CASE WHEN current_setting('uat_campaign.emails_file') = '' THEN NULL
                ELSE (SELECT array_agg(lower(btrim(e)) ORDER BY ord)
                        FROM unnest(string_to_array(current_setting('uat_campaign.emails'), E'\n')) WITH ORDINALITY AS x(e, ord)
                       WHERE btrim(e) <> '') END AS list
), gen AS (
    SELECT platform.generate_codes(
             (SELECT (created ->> 'coupon_id')::uuid FROM uat_campaign_out),
             CASE WHEN (SELECT list FROM emails) IS NULL THEN current_setting('uat_campaign.clinic_count')::int END,
             'UAT', true, (SELECT list FROM emails),
             p_actor => current_setting('uat_campaign.admin_user_id')::uuid) AS g
)
SELECT c.ord, c.code, (SELECT list FROM emails)[c.ord] AS assigned_email
  FROM gen, jsonb_array_elements_text(gen.g -> 'codes') WITH ORDINALITY AS c(code, ord);

-- The CSV: written by psql on the PO's machine, never to the terminal. A failure here stops the script before COMMIT.
-- Review R-7: the file is created first with mode 600 (umask 077, noclobber, so an existing file is never reused), and psql's \o
-- then writes into it; the codes are bearer secrets and must not be readable by other accounts on the machine.
\set csv_secure `umask 077 && ( set -C; : > :'csv_path' ) 2>/dev/null && chmod 600 :'csv_path' && test "$(stat -c %a :'csv_path' 2>/dev/null || stat -f %Lp :'csv_path')" = 600 && echo true || echo false`
\if :csv_secure
\else
  DO $refuse$ BEGIN RAISE EXCEPTION 'uat-campaign refused: csv_path_could_not_be_created_with_mode_600 (nothing committed)'; END $refuse$;
\endif
\pset format csv
\pset tuples_only off
\o :csv_path
SELECT code, coalesce(assigned_email, '') AS assigned_email FROM uat_campaign_codes ORDER BY ord;
\o
\pset format aligned

-- Counts only (no code, no e-mail).
SELECT (SELECT created ->> 'coupon_id' FROM uat_campaign_out) AS coupon_id,
       (SELECT created ->> 'status' FROM uat_campaign_out) AS status,
       (SELECT count(*) FROM uat_campaign_codes) AS codes_written_to_csv,
       (SELECT count(*) FROM billing_internal.coupon_codes k
         WHERE k.coupon_id = (SELECT (created ->> 'coupon_id')::uuid FROM uat_campaign_out)) AS codes_in_database,
       (SELECT count(*) FILTER (WHERE assigned_email IS NOT NULL) FROM uat_campaign_codes) AS bound_to_an_email,
       (SELECT c.free_until FROM billing_internal.coupons c
         WHERE c.id = (SELECT (created ->> 'coupon_id')::uuid FROM uat_campaign_out)) AS free_until;

COMMIT;
\echo 'uat-campaign: committed. Codes are only in the CSV file you named. Send the invites, then delete the file (docs/runbooks/uat.md section 3).'
