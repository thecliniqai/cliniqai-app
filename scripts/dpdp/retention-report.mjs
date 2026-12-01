#!/usr/bin/env node
/**
 * V2-13 13-01/13-03 retention dry-run report and approval record (LOCAL STACK ONLY).
 *
 *   node scripts/dpdp/retention-report.mjs              seed the synthetic retention fixture, run every rule in dry run through
 *                                                       platform.retention_dry_run_all (a synthetic platform admin), write
 *                                                       .planning/phases/13-dpdp-lifecycle/evidence/retention-dry-run.json (each
 *                                                       rule's counts next to the fixture's expected counts), then remove the fixture
 *   node scripts/dpdp/retention-report.mjs --approve    approve the housekeeping rules (D-3) from the runs named in that report
 *                                                       (platform.approve_retention_rule; the runs must be < 7 days old)
 *   node scripts/dpdp/retention-report.mjs --approval   render 13-APPROVAL.md from the database rows (registry, runs, platform audit)
 *
 * Talks only to the local Postgres container named after supabase/config.toml's project_id (docker exec psql as postgres); refuses
 * any argument it does not know. Synthetic data only: the fixture clinic, its patients and users are invented and removed after the
 * dry run. Never point this at a hosted project (it has no way to): production runs ops/platform SQL by the PO (runbook).
 *
 * The fixture is time-travelled by backdating rows (visits 9 years ago, messages 13 months ago, ...), so the dry run at now() sees
 * exactly the expected candidates on a freshly reset stack (other data on the stack would add to the counts; the report says so).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EVIDENCE = path.join(ROOT, ".planning/phases/13-dpdp-lifecycle/evidence");
const REPORT = path.join(EVIDENCE, "retention-dry-run.json");
const APPROVAL = path.join(ROOT, ".planning/phases/13-dpdp-lifecycle/13-APPROVAL.md");

const T = "d9d00000-0000-4000-8000-00000000000a";
const ADMIN = "d9d00000-0000-4000-8000-000000000901";
const OWNER = "d9d00000-0000-4000-8000-000000000101";
const REMOVED = "d9d00000-0000-4000-8000-000000000104";
const P1 = "d9d00000-0000-4000-8000-000000001001";
const P6 = "d9d00000-0000-4000-8000-000000001006";
const KEY = "d9d00000-0000-4000-8000-000000000a01";

/** The fixture's candidates per rule (what the dry run must report on a clean stack). */
export const EXPECTED = {
  clinical_files_horizon: { rows: 1, objects: 1 },
  patient_identity_horizon: { rows: 1, objects: 0 },
  billing_8y: { rows: 1, objects: 0 },
  communications_12m: { rows: 2, objects: 0 },
  // The 40-day WhatsApp row (phone) and the two 13-14 month in-app rows (finished; metadata defaults to {} and is cleared too) are past 30 days.
  communications_phi_30d: { rows: 3, objects: 0 },
  notifications_12m: { rows: 1, objects: 0 },
  consent_records_1y: { rows: 1, objects: 0 },
  share_tokens_30d: { rows: 1, objects: 0 },
  ai_calls_90d: { rows: 1, objects: 0 },
  ai_usage_monthly_13m: { rows: 1, objects: 0 },
  ai_reservations_expired: { rows: 1, objects: 0 },
  command_results_30d: { rows: 3, objects: 0 },
  rate_limit_buckets_1d: { rows: 1, objects: 0 },
  idempotency_keys_24h: { rows: 1, objects: 0 },
  api_key_usage_13m: { rows: 1, objects: 0 },
  error_events_30d: { rows: 1, objects: 0 },
  audit_logs_3y: { rows: 1, objects: 0 },
  platform_audit_1y: { rows: 1, objects: 0 },
  removed_staff_1y: { rows: 1, objects: 0 },
  backups_30d: { rows: 0, objects: 0 },
};

/** The D-3 housekeeping rules approved at the V2-13 gate (the registry's `housekeeping` flag lists the same set). */
export const HOUSEKEEPING = [
  "communications_12m",
  "communications_phi_30d",
  "notifications_12m",
  "share_tokens_30d",
  "ai_calls_90d",
  "ai_usage_monthly_13m",
  "ai_reservations_expired",
  "command_results_30d",
  "rate_limit_buckets_1d",
  "idempotency_keys_24h",
  "api_key_usage_13m",
  "error_events_30d",
];

function container() {
  const toml = fs.readFileSync(path.join(ROOT, "supabase/config.toml"), "utf8");
  const id = /^project_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  if (!id || !/^[a-z0-9_-]+$/i.test(id)) throw new Error("project_id not found in supabase/config.toml");
  return `supabase_db_${id}`;
}

function psql(sql) {
  return execFileSync("docker", ["exec", "-i", container(), "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"], {
    input: sql,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

const FIXTURE = `
begin;
insert into auth.users (id, email) values ('${ADMIN}', 'retention-report-admin@example.test'), ('${OWNER}', 'retention-report-owner@example.test'),
  ('${REMOVED}', 'retention-report-removed@example.test') on conflict (id) do nothing;
insert into public.platform_admins (user_id) values ('${ADMIN}') on conflict do nothing;
insert into public.tenants (id, name, timezone) values ('${T}', 'Synthetic Retention Report Clinic', 'Asia/Kolkata');
insert into public.memberships (user_id, tenant_id, role, full_name, status, removed_at) values
  ('${OWNER}', '${T}', 'owner', 'Synthetic Owner', 'active', null),
  ('${REMOVED}', '${T}', 'nurse', 'Synthetic Removed Nurse', 'removed', now() - interval '2 years');
insert into public.patients (id, tenant_id, full_name, phone, created_by, created_at, date_of_birth, anonymised_at) values
  ('${P1}', '${T}', 'Synthetic Old Patient', '+919000017901', '${OWNER}', now() - interval '10 years', '1970-01-01', null),
  ('d9d00000-0000-4000-8000-000000001002', '${T}', 'Synthetic Recent Patient', '+919000017902', '${OWNER}', now() - interval '10 years', '1975-01-01', null),
  ('${P6}', '${T}', 'Erased patient', '', '${OWNER}', now() - interval '12 years', null, now() - interval '2 years');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, created_by, status, scheduled_at, created_at) values
  ('d9d00000-0000-4000-8000-000000003001', '${T}', '${P1}', '${OWNER}', 'scheduled', '${OWNER}', 'cancelled', now() - interval '9 years', now() - interval '9 years'),
  ('d9d00000-0000-4000-8000-000000003002', '${T}', 'd9d00000-0000-4000-8000-000000001002', '${OWNER}', 'scheduled', '${OWNER}', 'cancelled', now() - interval '1 month', now() - interval '1 month'),
  ('d9d00000-0000-4000-8000-000000003006', '${T}', '${P6}', '${OWNER}', 'scheduled', '${OWNER}', 'cancelled', now() - interval '1 month', now() - interval '1 month');
insert into public.invoices (tenant_id, visit_id, patient_id, invoice_number, created_at) values
  ('${T}', 'd9d00000-0000-4000-8000-000000003001', '${P1}', 'RR-0001', now() - interval '9 years');
insert into public.patient_documents (id, tenant_id, patient_id, title, original_filename, storage_path, file_size_bytes, mime_type, uploaded_by) values
  ('d9d00000-0000-4000-8000-000000005001', '${T}', '${P1}', 'Synthetic report', 'r.pdf', 'tenants/${T}/patients/${P1}/labs/r.pdf', 10, 'application/pdf', '${OWNER}');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by) values ('${T}', '${P6}', 'treatment', 'granted', '${OWNER}');
insert into public.communication_queue (tenant_id, channel, message_type, template_id, status, created_at, updated_at) values
  ('${T}', 'in_app', 'synthetic', 'synthetic', 'cancelled', now() - interval '13 months', now() - interval '13 months'),
  ('${T}', 'in_app', 'synthetic', 'synthetic', 'cancelled', now() - interval '14 months', now() - interval '14 months'),
  ('${T}', 'in_app', 'synthetic', 'synthetic', 'pending', now(), now());
insert into public.communication_queue (tenant_id, channel, message_type, template_id, status, recipient_phone, created_at, updated_at) values
  ('${T}', 'whatsapp', 'synthetic', 'synthetic', 'cancelled', '+919000017999', now() - interval '40 days', now() - interval '40 days');
insert into public.in_app_notifications (tenant_id, recipient_role, category, event_type, title, message, created_at) values
  ('${T}', 'owner', 'system', 'synthetic', 'Synthetic', 'Synthetic', now() - interval '13 months'),
  ('${T}', 'owner', 'system', 'synthetic', 'Synthetic', 'Synthetic', now());
insert into public.document_share_tokens (tenant_id, document_id, resource_type, resource_id, token_hash, expires_at, created_by) values
  ('${T}', 'd9d00000-0000-4000-8000-000000005001', 'patient_document', 'd9d00000-0000-4000-8000-000000005001', repeat('9', 64), now() - interval '40 days', '${OWNER}'),
  ('${T}', 'd9d00000-0000-4000-8000-000000005001', 'patient_document', 'd9d00000-0000-4000-8000-000000005001', repeat('8', 64), now() + interval '1 day', '${OWNER}');
insert into public.ai_calls (tenant_id, user_id, feature, provider, model, region, prompt_version, status, created_at) values
  ('${T}', '${OWNER}', 'ai.scribe', 'vertex', 'synthetic-report-model', 'asia-south1', 'scribe-v1', 'ok', now() - interval '100 days');
insert into public.ai_usage_monthly (tenant_id, period, feature, units) values
  ('${T}', to_char(now() - interval '15 months', 'YYYY-MM'), 'ai.scribe', 3), ('${T}', to_char(now(), 'YYYY-MM'), 'ai.scribe', 1);
insert into public.ai_quota_reservations (tenant_id, feature, period, created_at, expires_at, created_by) values
  ('${T}', 'ai.scribe', to_char(now(), 'YYYY-MM'), now() - interval '20 minutes', now() - interval '10 minutes', '${OWNER}');
insert into private.command_results (tenant_id, client_request_id, command, actor_id, request_hash, result, created_at) values
  ('${T}', gen_random_uuid(), 'public.synthetic', '${OWNER}', 'h', '{}', now() - interval '31 days'),
  ('${T}', gen_random_uuid(), 'public.synthetic', '${OWNER}', 'h', '{}', now() - interval '40 days'),
  ('${T}', gen_random_uuid(), 'public.synthetic', '${OWNER}', 'h', '{}', now() - interval '60 days'),
  ('${T}', gen_random_uuid(), 'public.synthetic', '${OWNER}', 'h', '{}', now());
insert into private.rate_limit_buckets (bucket, key_hash, window_start, count) values
  ('retention.report', decode(repeat('ab', 32), 'hex'), now() - interval '2 days', 1);
insert into private.idempotency_keys (principal, key, request_hash, response, status, created_at) values
  ('key:${KEY}', 'retention-report', 'h', '{}', 200, now() - interval '2 days');
insert into public.api_keys (id, tenant_id, name, key_prefix, key_hash, created_by) values
  ('${KEY}', '${T}', 'Synthetic report key', 'ck_rr', repeat('c', 64), '${OWNER}');
insert into public.api_key_usage_daily (tenant_id, api_key_id, date, request_count) values ('${T}', '${KEY}', (now() - interval '14 months')::date, 1);
insert into ops.error_events (fingerprint, occurred_on, last_seen, environment, error_name, message) values
  (repeat('9', 64), current_date - 40, now() - interval '40 days', 'test', 'SyntheticError', 'synthetic retention report');
insert into public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, occurred_at) values
  ('${T}', '${OWNER}', 'owner', 'retention.report_fixture', 'clinic', now() - interval '4 years');
insert into public.platform_audit_log (actor_id, channel, action, occurred_at) values ('${ADMIN}', 'sql', 'retention.report_fixture', now() - interval '2 years');
select ops.seal_audit_day(private.ist_day(now() - interval '4 years'));
select ops.seal_audit_day(private.ist_day(now() - interval '2 years'));
commit;
`;

// Removes the fixture (the clinic cascades, its audit rows and seals with it); the tenant-less rows by their synthetic keys; the
// fixture's platform audit row and its seal through the retention token path (postgres, this local stack only).
const CLEANUP = `
begin;
delete from public.tenants where id = '${T}';
delete from private.rate_limit_buckets where bucket = 'retention.report';
delete from private.idempotency_keys where principal = 'key:${KEY}';
delete from ops.error_events where message = 'synthetic retention report';
delete from ops.ai_usage_platform_monthly where model = 'synthetic-report-model';
insert into private.retention_tx (xid, token) values (pg_current_xact_id(), 'retention-report');
select set_config('clinicos.retention', 'retention-report', true);
delete from ops.audit_seals where scope = 'platform' and day = private.ist_day(now() - interval '2 years')
  and not exists (select 1 from public.platform_audit_log p where p.action <> 'retention.report_fixture'
                    and private.ist_day(p.occurred_at) = private.ist_day(now() - interval '2 years'));
delete from public.platform_audit_log where action = 'retention.report_fixture';
delete from private.retention_tx where xid = pg_current_xact_id();
commit;
`;

function dryRun() {
  const migration = psql("select max(version) from supabase_migrations.schema_migrations");
  psql(CLEANUP);
  psql(FIXTURE);
  let runs;
  try {
    runs = JSON.parse(psql(`select platform.retention_dry_run_all('${ADMIN}')::text`));
  } finally {
    psql(CLEANUP);
  }
  const rules = JSON.parse(
    psql(
      `select json_agg(json_build_object('rule', key, 'category', category, 'horizon', horizon::text, 'horizon_note', horizon_note, 'basis', basis, ` +
        `'action', action, 'mode', mode, 'housekeeping', housekeeping) order by sort)::text from private.retention_rules`,
    ),
  );
  const rows = rules.map((r) => {
    const run = runs.find((x) => x.rule === r.rule);
    const exp = EXPECTED[r.rule];
    return {
      ...r,
      run_id: run.run_id,
      rows: run.rows,
      tenants: run.tenants,
      objects: run.objects,
      expected_rows: exp?.rows ?? null,
      expected_objects: exp?.objects ?? null,
      matches_expected: exp !== undefined && exp.rows === run.rows && exp.objects === run.objects,
    };
  });
  const report = {
    generated_by: "scripts/dpdp/retention-report.mjs",
    generated_at: new Date().toISOString(),
    stack: "local (synthetic fixture; counts include any other rows on the stack)",
    migration,
    rules: rows,
    all_match: rows.every((r) => r.matches_expected),
  };
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`[retention-report] ${rows.length} rules, all_match=${report.all_match} -> ${path.relative(ROOT, REPORT)}`);
  for (const r of rows.filter((x) => !x.matches_expected)) {
    console.log(`  mismatch ${r.rule}: rows ${r.rows} (expected ${r.expected_rows}), objects ${r.objects} (expected ${r.expected_objects})`);
  }
  return report.all_match ? 0 : 1;
}

function approve() {
  const report = JSON.parse(fs.readFileSync(REPORT, "utf8"));
  psql(
    `insert into auth.users (id, email) values ('${ADMIN}', 'retention-report-admin@example.test') on conflict (id) do nothing; ` +
      `insert into public.platform_admins (user_id) values ('${ADMIN}') on conflict do nothing;`,
  );
  for (const rule of HOUSEKEEPING) {
    const row = report.rules.find((r) => r.rule === rule);
    if (!row || !/^[0-9a-f-]{36}$/.test(row.run_id)) throw new Error(`no run for ${rule}`);
    const out = psql(
      `select platform.approve_retention_rule('${rule}', '${row.run_id}', ` +
        `'D-3 housekeeping; dry-run report checked by the isolated reviewer (13-NOTES)', '${ADMIN}')::text`,
    );
    console.log(`[retention-report] approved ${rule}: ${out}`);
  }
  return 0;
}

function approvalRecord() {
  const rules = JSON.parse(
    psql(
      `select json_agg(json_build_object('rule', r.key, 'category', r.category, 'horizon_note', r.horizon_note, 'action', r.action, 'mode', r.mode, ` +
        `'proposed_by', r.proposed_by, 'approved_by', r.approved_by, 'approved_at', ops.utc_text(r.approved_at), 'approved_run_id', r.approved_run_id, ` +
        `'note', r.approval_note, 'run_finished_at', ops.utc_text(x.finished_at), 'rows', x.row_count, 'tenants', x.tenant_count, 'objects', x.object_count) ` +
        `order by r.sort)::text from private.retention_rules r left join ops.retention_runs x on x.id = r.approved_run_id`,
    ),
  );
  const audits = psql(
    `select count(*) from public.platform_audit_log where action = 'retention.rule_approved'`,
  );
  const lines = [
    "# V2-13 retention approval record",
    "",
    `Generated by \`scripts/dpdp/retention-report.mjs --approval\` at ${new Date().toISOString()} from the local stack's rows`,
    "(`private.retention_rules`, `ops.retention_runs`, `public.platform_audit_log`). Not typed by hand.",
    "",
    `Platform audit rows \`retention.rule_approved\`: ${audits}.`,
    "",
    "| Rule | Category | Horizon | Action | Mode | Proposed by | Approved by | Approved at (UTC) | Dry run | Run finished | Rows | Objects |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...rules.map(
      (r) =>
        `| ${r.rule} | ${r.category} | ${r.horizon_note} | ${r.action} | ${r.mode} | ${r.proposed_by} | ${r.approved_by ?? "-"} | ${r.approved_at ?? "-"} | ` +
        `${r.approved_run_id ?? "-"} | ${r.run_finished_at ?? "-"} | ${r.rows ?? "-"} | ${r.objects ?? "-"} |`,
    ),
    "",
    "Rules in `dry_run` (clinical, identity, billing, consent, audit, platform logs, removed staff, backups) stay unapproved until the",
    "first horizon approaches (D-3); production approval is the same RPC run by the PO after deploy (PO action).",
    "",
  ];
  fs.writeFileSync(APPROVAL, lines.join("\n"));
  console.log(`[retention-report] wrote ${path.relative(ROOT, APPROVAL)}`);
  return 0;
}

const args = process.argv.slice(2);
if (args.some((a) => !["--approve", "--approval"].includes(a)) || args.length > 1) {
  console.error("usage: node scripts/dpdp/retention-report.mjs [--approve | --approval]");
  process.exit(2);
}
process.exit(args[0] === "--approve" ? approve() : args[0] === "--approval" ? approvalRecord() : dryRun());
