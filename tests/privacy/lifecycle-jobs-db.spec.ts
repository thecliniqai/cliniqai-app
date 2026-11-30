/**
 * V2-13 (13-01, 13-03, 13-04; migrations 000176-000179): the DPDP lifecycle jobs through their real handlers on the local stack.
 *
 * - audit.seal is idempotent: two runs leave one seal set and the second seals nothing.
 * - retention.sweep: an approved housekeeping rule (communications_12m) deletes the old rows once even with two runners at the same
 *   time; the day's run records exactly that many rows; a dry_run rule deletes nothing.
 * - storage.delete against the local Storage API: queued objects are deleted, a path that is already gone counts as done, a rerun is
 *   harmless.
 * - Concurrent claims (High: double execution): with the first claim's transaction open, a second claim takes the other rows only
 *   (FOR UPDATE SKIP LOCKED). Fails-without (13-NOTES): the same probe against a copy of the claim without the row lock claims the
 *   same rows twice (attempts = 2), shown here inside a rolled-back session.
 * - privacy.execute: an erasure decided by the owner on a receptionist's request runs once; a second run is a no-op.
 * Synthetic data only; every row belongs to the run's clinics (the teardown removes them).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuditSealHandler } from "@/lib/jobs/internal/handlers/audit-seal";
import { createPrivacyExecuteHandler } from "@/lib/jobs/internal/handlers/privacy-execute";
import { createRetentionSweepHandler } from "@/lib/jobs/internal/handlers/retention-sweep";
import { createStorageDeleteHandler } from "@/lib/jobs/internal/handlers/storage-delete";
import type { ClaimedJob, JobContext, JobsDb } from "@/lib/jobs/internal/types";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { psql, psqlAsync } from "../helpers/sql";
import { letters } from "../jobs/helpers";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v: string) => {
  if (!UUID.test(v)) throw new Error("unexpected id");
  return v;
};

function ctx(now = new Date()): JobContext {
  return { db: getAdminClient() as unknown as JobsDb, signal: new AbortController().signal, now: () => now };
}
const job = (payload: unknown = {}): ClaimedJob => ({
  id: "00000000-0000-4000-8000-000000000000",
  kind: "spec",
  tenantId: null,
  payload,
  attempts: 1,
  maxAttempts: 3,
  leaseToken: "00000000-0000-4000-8000-000000000001",
  runAt: new Date().toISOString(),
});

let clinic: SeededTenant;
const approvedRules: string[] = [];

/** Approves a rule from a fresh manual dry run, as postgres (the RPC itself is proven in purge_execution.test.sql). */
function approve(rule: string): void {
  psql(
    `with r as (insert into ops.retention_runs (rule_key, mode, source, run_day, as_of, status, finished_at) ` +
      `values ('${rule}', 'dry_run', 'manual', current_date, now(), 'done', now()) returning id) ` +
      `update private.retention_rules set mode = 'live', approved_run_id = (select id from r), approved_by = '${uuid(clinic.userId)}', ` +
      `approved_at = now() where key = '${rule}'`,
  );
  approvedRules.push(rule);
}

beforeAll(async () => {
  clinic = await seedTenantWithOwner(`Lifecycle Jobs Spec ${letters(6)}`);
});

afterAll(() => {
  for (const rule of approvedRules) {
    psql(`update private.retention_rules set mode = 'dry_run', approved_run_id = null, approved_by = null, approved_at = null where key = '${rule}'`);
  }
  psql(`delete from ops.retention_runs where source = 'sweep' and run_day = (now() at time zone 'Asia/Kolkata')::date`);
  psql(`delete from ops.storage_deletions where reason = 'spec:lifecycle'`);
});

describe("audit.seal", () => {
  it("is idempotent: a second run seals nothing", async () => {
    const t = uuid(clinic.tenantId);
    psql(
      `insert into public.audit_logs (tenant_id, actor_role, action, entity_type, occurred_at) ` +
        `values ('${t}', 'system', 'spec.seal', 'clinic', now() - interval '3 days')`,
    );
    const handler = createAuditSealHandler();
    expect(await handler.run(job(), {}, ctx())).toEqual({ outcome: "done" });
    const [first] = psql(`select count(*) from ops.audit_seals where tenant_id = '${t}'`);
    expect(Number(first)).toBe(1);
    expect(await handler.run(job(), {}, ctx())).toEqual({ outcome: "done" });
    const [second] = psql(`select count(*) from ops.audit_seals where tenant_id = '${t}'`);
    expect(second).toBe(first);
  });
});

describe("retention.sweep", () => {
  it("deletes an approved rule's rows exactly once with two runners at the same time", async () => {
    const t = uuid(clinic.tenantId);
    psql(
      `insert into public.communication_queue (tenant_id, channel, message_type, template_id, status, created_at) ` +
        `select '${t}', 'in_app', 'synthetic', 'synthetic', 'cancelled', now() - interval '13 months' from generate_series(1, 30)`,
    );
    psql(`delete from ops.retention_runs where source = 'sweep' and run_day = (now() at time zone 'Asia/Kolkata')::date`);
    approve("communications_12m");
    // Every old finished row on the stack is a candidate (other clinics' rows too): the run must count each exactly once.
    const [candidates] = psql(
      `select count(*) from public.communication_queue where created_at < now() - interval '12 months' ` +
        `and status in ('sent', 'delivered', 'read', 'failed', 'cancelled', 'dead_letter') ` +
        `and not exists (select 1 from public.appointment_reminders r where r.queue_id = communication_queue.id)`,
    );
    const [reminders] = psql(`select count(*) from public.appointment_reminders where created_at < now() - interval '12 months'`);
    const runner = () => createRetentionSweepHandler({ batch: 4 }).run(job(), {}, ctx());
    const [a, b] = await Promise.all([runner(), runner()]);
    expect(a.outcome).toBe("done");
    expect(b.outcome).toBe("done");
    const [left] = psql(`select count(*) from public.communication_queue where tenant_id = '${t}' and created_at < now() - interval '12 months'`);
    expect(Number(left)).toBe(0);
    const [run] = psql(
      `select mode || ':' || status || ':' || row_count from ops.retention_runs ` +
        `where source = 'sweep' and rule_key = 'communications_12m' and run_day = (now() at time zone 'Asia/Kolkata')::date`,
    );
    // Every row counted once, whichever runner deleted it (other clinics' old rows on the stack would add to the count).
    expect(run).toBe(`live:done:${Number(candidates) + Number(reminders)}`);
    expect(Number(candidates)).toBeGreaterThanOrEqual(30);
    const [dry] = psql(
      `select mode || ':' || status from ops.retention_runs ` +
        `where source = 'sweep' and rule_key = 'command_results_30d' and run_day = (now() at time zone 'Asia/Kolkata')::date`,
    );
    expect(dry).toBe("dry_run:done");
  });
});

describe("storage.delete", () => {
  it("deletes queued objects, treats a missing one as done, and a rerun is harmless", async () => {
    const admin = getAdminClient();
    const t = uuid(clinic.tenantId);
    const paths = [`tenants/${t}/spec/${letters(6)}.pdf`, `tenants/${t}/spec/${letters(6)}.pdf`];
    for (const p of paths) {
      const { error } = await admin.storage.from("clinic-records").upload(p, Buffer.from("%PDF-1.4 synthetic"), { contentType: "application/pdf" });
      expect(error).toBeNull();
    }
    const missing = `tenants/${t}/spec/missing-${letters(6)}.pdf`;
    psql(
      `insert into ops.storage_deletions (bucket, path, tenant_id, reason) values ` +
        [...paths, missing].map((p) => `('clinic-records', '${p}', '${t}', 'spec:lifecycle')`).join(", "),
    );
    const handler = createStorageDeleteHandler({ batch: 2 });
    expect(await handler.run(job(), {}, ctx())).toEqual({ outcome: "done" });
    const { data } = await admin.storage.from("clinic-records").list(`tenants/${t}/spec`);
    expect((data ?? []).length).toBe(0);
    const [states] = psql(`select string_agg(status, ',') from ops.storage_deletions where reason = 'spec:lifecycle'`);
    expect(states).toBe("done,done,done");
    expect(await handler.run(job(), {}, ctx())).toEqual({ outcome: "done" });
    const [after] = psql(`select string_agg(status || attempts, ',') from ops.storage_deletions where reason = 'spec:lifecycle'`);
    expect(after).toBe("done1,done1,done1");
  });

  it("two concurrent claims never take the same row (SKIP LOCKED); without the row lock they do (fails-without)", async () => {
    const t = uuid(clinic.tenantId);
    psql(`delete from ops.storage_deletions where reason = 'spec:lifecycle'`);
    psql(
      `insert into ops.storage_deletions (bucket, path, tenant_id, reason) ` +
        `select 'clinic-records', 'spec/claim-' || g, '${t}', 'spec:lifecycle' from generate_series(1, 4) g`,
    );
    const asService = `set local role service_role; select set_config('request.jwt.claims', '{"role":"service_role"}', true);`;
    // Session 1 claims two rows and holds its transaction open for 3 s; session 2 claims meanwhile.
    const first = psqlAsync(
      `begin; ${asService} select count(*) from public.storage_deletion_claim_system(2) c where c.path like 'spec/claim-%'; select pg_sleep(3); commit;`,
    );
    await new Promise((r) => setTimeout(r, 1000));
    const second = psql(`begin; ${asService} select count(*) from public.storage_deletion_claim_system(10) c where c.path like 'spec/claim-%'; commit;`).filter((l) => /^\d+$/.test(l)).at(-1);
    await first;
    expect(Number(second)).toBe(2);
    const [twice] = psql(`select count(*) from ops.storage_deletions where reason = 'spec:lifecycle' and attempts > 1`);
    expect(Number(twice)).toBe(0);

    // Fails-without: the same probe against a claim without FOR UPDATE SKIP LOCKED (a temporary function, rolled back with its session).
    psql(`update ops.storage_deletions set status = 'pending', attempts = 0, claimed_at = null where reason = 'spec:lifecycle'`);
    const unlocked =
      `create function pg_temp.claim_unlocked(p_limit int) returns setof uuid language sql as $f$ ` +
      `with c as (select s.id from ops.storage_deletions s where s.status = 'pending' and s.reason = 'spec:lifecycle' order by s.created_at, s.id limit p_limit) ` +
      `update ops.storage_deletions s set status = 'processing', attempts = s.attempts + 1 from c where s.id = c.id returning s.id $f$;`;
    const held = psqlAsync(`begin; ${unlocked} select count(*) from pg_temp.claim_unlocked(2); select pg_sleep(3); commit;`);
    await new Promise((r) => setTimeout(r, 1000));
    psql(`begin; ${unlocked} select count(*) from pg_temp.claim_unlocked(2); commit;`);
    await held;
    const [dup] = psql(`select count(*) from ops.storage_deletions where reason = 'spec:lifecycle' and attempts > 1`);
    expect(Number(dup)).toBeGreaterThan(0);
    psql(`delete from ops.storage_deletions where reason = 'spec:lifecycle'`);
  });
});

describe("privacy.execute", () => {
  it("runs an owner's erasure decision on a receptionist's request once", async () => {
    const t = uuid(clinic.tenantId);
    const receptionist = await addMemberToTenant(clinic.tenantId, "receptionist");
    const [patient] = psql(
      `insert into public.patients (tenant_id, full_name, phone, created_by) values ('${t}', 'Synthetic Erasure Spec', '+919000017501', '${uuid(clinic.userId)}') returning id`,
    );
    psql(
      `insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status) ` +
        `values ('${t}', '${uuid(patient)}', 'in_app', 'synthetic', 'synthetic', 'cancelled')`,
    );
    const created = await receptionist.client.rpc("privacy_request_create", {
      p_tenant_id: t,
      p_patient_id: patient,
      p_kind: "erasure",
      p_note: null as unknown as string,
      p_client_request_id: crypto.randomUUID(),
    });
    expect(created.error).toBeNull();
    const requestId = (created.data as { request_id: string }).request_id;
    const decided = await clinic.client.rpc("privacy_request_decide", {
      p_tenant_id: t,
      p_request_id: requestId,
      p_decision: "erase",
      p_reason: "Synthetic reason",
      p_client_request_id: crypto.randomUUID(),
    });
    expect(decided.error).toBeNull();
    expect((decided.data as { status: string }).status).toBe("scheduled");

    const handler = createPrivacyExecuteHandler();
    expect(await handler.run(job({ request_id: requestId }), { request_id: requestId }, ctx())).toEqual({ outcome: "done" });
    const [state] = psql(
      `select r.status || ':' || p.status || ':' || (select count(*) from public.communication_queue q where q.patient_id = p.id) ` +
        `from public.privacy_requests r join public.patients p on p.id = r.patient_id where r.id = '${uuid(requestId)}'`,
    );
    expect(state).toBe("executed:erased:0");
    expect(await handler.run(job({ request_id: requestId }), { request_id: requestId }, ctx())).toEqual({ outcome: "done" });
    const [audits] = psql(`select count(*) from public.audit_logs where action = 'privacy.request.executed' and entity_id = '${uuid(requestId)}'`);
    expect(Number(audits)).toBe(1);
    psql(`update ops.jobs set status = 'cancelled' where dedupe_key = 'privacy-execute:${uuid(requestId)}' and status = 'pending'`);
  });
});
