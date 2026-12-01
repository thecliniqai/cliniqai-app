/**
 * V2-13c 13C-04 (SUB-07, SUB §6.6; D-4, D-5, D-9; T-13C-04, T-13C-05) on the local stack, end to end through the real job:
 *   - a clinic with signed clinical data (a signed visit with its note, diagnosis and prescription, a discounted bill), patients,
 *     memberships, audit rows and stored files (`<tenant>/...` and the lab layout `tenants/<tenant>/...`) is archived past its purge horizon, with its notices sent and an export made;
 *   - a platform admin dry-runs and approves the batch (as postgres with p_actor, the SQL channel);
 *   - the tenant.lifecycle job (real runner, fake backup reporter, fake email) purges it: every purge table is empty for the clinic
 *     (the sealed-row guards let the retention token through), the bystander clinic is untouched, the tombstone, the subscription
 *     events and the certificate stay, the stored file is queued for deletion, the owner gets "permanently deleted" once;
 *   - a second job run changes nothing.
 * Synthetic data only. The two lifecycle rules are made live for the spec and put back to dry_run after it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runJobs } from "@/lib/jobs/internal/runner";
import { createTenantLifecycleHandler, TENANT_LIFECYCLE_KIND } from "@/lib/jobs/internal/handlers/tenant-lifecycle";
import type { EmailSender } from "@/lib/email";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, createUnlinkedUser, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { callSign, seedClinicalVisit, signArgs } from "../helpers/clinical-commands";
import { psql } from "../helpers/sql";

const WORKER = `purge-spec-${process.pid}`;
let a: SeededTenant;
let b: SeededTenant;
let adminId: string;
let batchId: string;
const sent: Array<{ to: string; subject: string }> = [];
const fakeEmail: EmailSender = {
  async send(message: unknown) {
    sent.push({ to: (message as { to: string }).to, subject: (message as { subject: string }).subject });
    return { id: `fake-${sent.length}` } as never;
  },
} as unknown as EmailSender;

const counts = (tenant: string): string =>
  psql(`select coalesce(string_agg(x, ','), '') from (
          select t.schema_name || '.' || t.table_name || '=' ||
                 (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I where tenant_id = %L', t.schema_name, t.table_name, '${tenant}'), false, true, '')))[1]::text as x
            from private.purge_tables() t) s where x !~ '=0$'`)[0] ?? "";

async function runLifecycle(): Promise<void> {
  await runJobs({
    db: getAdminClient(),
    budgetMs: 60_000,
    batch: 5,
    leaseSeconds: 120,
    perTenant: 5,
    worker: WORKER,
    source: "test",
    kinds: [TENANT_LIFECYCLE_KIND],
    handlers: { [TENANT_LIFECYCLE_KIND]: createTenantLifecycleHandler({ email: () => fakeEmail, fakeBackups: true }) as never },
  });
}

function enqueueLifecycle(): void {
  psql(`select ops.enqueue_job('tenant.lifecycle', null, '{}'::jsonb, 'tenant.lifecycle:spec:' || gen_random_uuid(), now(), 3)`);
}

beforeAll(async () => {
  a = await seedTenantWithOwner(`Synthetic Purge Clinic ${Date.now()}`);
  b = await seedTenantWithOwner(`Synthetic Purge Bystander ${Date.now()}`);
  const doctor = await addMemberToTenant(a.tenantId, "doctor");
  const visit = await seedClinicalVisit(a, { doctorId: doctor.userId, diagnosis: true, prescriptions: 1 });
  // 13C-06a (adv H2): a discounted bill on the visit (deleting its items re-totalled the invoice and broke the discount CHECK).
  psql(`insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, subtotal, discount, total_amount, status)
        values (gen_random_uuid(), '${a.tenantId}', '${visit.visitId}', '${visit.patientId}', 'SYN-PURGE-1', 500, 400, 100, 'draft')`);
  psql(`insert into public.invoice_items (tenant_id, invoice_id, item_type, description, unit_price, quantity, total_price)
        select '${a.tenantId}', i.id, 'consultation', 'Synthetic consultation', 500, 1, 500 from public.invoices i where i.visit_id = '${visit.visitId}'`);
  const { error } = await callSign(doctor.client, signArgs(a, visit.visitId));
  if (error) throw new Error(`sign: ${error.message}`);
  await seedClinicalVisit(b, { diagnosis: true });
  const upload = await getAdminClient().storage.from("clinic-records").upload(`${a.tenantId}/labs/purge-spec.pdf`, Buffer.from("%PDF-1.4\n% synthetic\n"), { contentType: "application/pdf" });
  if (upload.error) throw new Error(upload.error.message);
  const lab = await getAdminClient().storage.from("clinic-records").upload(`tenants/${a.tenantId}/patients/${visit.patientId}/labs/purge-spec-lab.pdf`, Buffer.from("%PDF-1.4\n% synthetic lab\n"), { contentType: "application/pdf" });
  if (lab.error) throw new Error(lab.error.message);
  // A: archived 181 days after expiry, notices sent, export made.
  psql(`update public.tenant_subscriptions set status = 'archived', expired_at = now() - interval '181 days', archived_at = now() - interval '150 days',
        access_ends_at = now() - interval '181 days', archive_at = now() - interval '151 days', purge_at = now() - interval '1 day' where tenant_id = '${a.tenantId}'`);
  psql(`insert into billing_internal.billing_notices (tenant_id, notice, due_on, channel, claimed_at, sent_at)
        select '${a.tenantId}', n, current_date - d, 'email', now(), now() from (values ('purge_30d', 30), ('purge_7d', 7), ('purge_1d', 1)) v(n, d)`);
  psql(`insert into public.tenant_exports (tenant_id, trigger, status, completed_at, expires_at) values ('${a.tenantId}', 'archive', 'ready', now(), now() + interval '30 days')`);
  const admin = await createUnlinkedUser();
  adminId = admin.userId;
  psql(`insert into public.platform_admins (user_id) values ('${adminId}')`);
  psql(`update private.retention_rules set mode = 'live', approved_run_id = gen_random_uuid(), approved_by = '${adminId}', approved_at = now(),
        approval_note = 'purge spec' where key in ('tenant_archive', 'tenant_purge')`);
}, 180_000);

afterAll(() => {
  psql(`update private.retention_rules set mode = 'dry_run', approved_run_id = null, approved_by = null, approved_at = null, approval_note = null
        where key in ('tenant_archive', 'tenant_purge')`);
  psql(`delete from public.deletion_certificates where tenant_id in ('${a.tenantId}', '${b.tenantId}')`);
  psql(`delete from ops.backup_requests where batch_id in (select id from public.purge_batches where '${a.tenantId}' = any (tenants))`);
  psql(`delete from public.purge_batches where '${a.tenantId}' = any (tenants)`);
  psql(`delete from ops.storage_deletions where tenant_id = '${a.tenantId}'`);
  psql(`delete from ops.jobs where kind = 'tenant.lifecycle' and dedupe_key like 'tenant.lifecycle:spec:%'`);
  psql(`delete from ops.job_runner_runs where worker = '${WORKER}'`);
});

describe("tenant purge through the lifecycle job (13C-04)", () => {
  let bBefore: string;

  it("dry run and approval (SQL channel)", () => {
    expect(counts(a.tenantId)).toMatch(/public\.visits=1/);
    bBefore = counts(b.tenantId);
    const dry = JSON.parse(psql(`select platform.purge_dry_run(array['${a.tenantId}']::uuid[], '${adminId}')::text`)[0]!) as { batch_id: string; tenants: number };
    expect(dry.tenants).toBe(1);
    batchId = dry.batch_id;
    expect(psql(`select (platform.approve_purge('${batchId}', 'PURGE 1 CLINICS', 'purge spec reviewed', null, '${adminId}') ->> 'status')`)).toEqual(["approved"]);
  });

  it("the job purges every clinic row, keeps the survivors and the bystander, queues the file, notifies once", async () => {
    for (let i = 0; i < 5; i += 1) {
      enqueueLifecycle();
      await runLifecycle();
      if (psql(`select status from public.purge_batches where id = '${batchId}'`)[0] === "done") break;
    }
    expect(psql(`select status from public.purge_batches where id = '${batchId}'`)).toEqual(["done"]);
    expect(counts(a.tenantId)).toBe("");
    expect(counts(b.tenantId)).toBe(bBefore);
    expect(psql(`select (purged_at is not null)::text || ':' || name from public.tenants where id = '${a.tenantId}'`)[0]).toMatch(/^true:Synthetic Purge Clinic/);
    expect(psql(`select status from public.tenant_subscriptions where tenant_id = '${a.tenantId}'`)).toEqual(["purged"]);
    expect(psql(`select count(*) > 0 from public.subscription_events where tenant_id = '${a.tenantId}'`)).toEqual(["t"]);
    expect(psql(`select (counts ->> 'public.visits') || ':' || storage_objects || ':' || (notified_at is not null)::text || ':' || coalesce(notify_email, 'cleared')
                   from public.deletion_certificates where tenant_id = '${a.tenantId}'`)).toEqual(["1:2:true:cleared"]);
    expect(psql(`select count(*) from ops.storage_deletions where tenant_id = '${a.tenantId}' and reason = 'tenant_purge'`)).toEqual(["2"]);
    expect(sent.filter((m) => m.to === a.userEmail && /permanently deleted/.test(m.subject))).toHaveLength(1);
  }, 300_000);

  it("a second run changes nothing", async () => {
    const before = psql(`select count(*) from public.deletion_certificates where tenant_id = '${a.tenantId}'`);
    enqueueLifecycle();
    await runLifecycle();
    expect(psql(`select count(*) from public.deletion_certificates where tenant_id = '${a.tenantId}'`)).toEqual(before);
    expect(counts(b.tenantId)).toBe(bBefore);
    expect(sent.filter((m) => /permanently deleted/.test(m.subject))).toHaveLength(1);
  }, 120_000);
});
