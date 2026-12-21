/**
 * CLQ-16 exact limit (migration 000200; PR-1 lane A2) on the local stack: public.communication_queue_claim serialises a clinic's
 * appointment-reminder claims with a per-clinic transaction advisory lock, so concurrent senders can never take the clinic past its
 * monthly reminder limit.
 *
 * - Race: the clinic is at limit - 1 (4 reminders accepted this month, limit 5) with 20 due reminders. 20 claims at once through the
 *   service-role RPC (the message.send handler's call), released together from a row-lock barrier (up to the pool size at once): exactly 1 row is handed to the sender (processing) and the other 19 are
 *   cancelled `governance:QUOTA_EXCEEDED` (their reminders read cancelled/QUOTA_EXCEEDED). The month's count ends at exactly the limit.
 * - Interleave (deterministic): session A claims a reminder and holds its transaction open; session B's claim of another reminder of the
 *   same clinic is seen waiting on the clinic's advisory lock (pg_locks), and after A's commit is refused QUOTA_EXCEEDED. Without the lock B passes on A's uncommitted count.
 * - Scope: while session A holds a clinic's reminder lock, a staff-initiated message (booking confirmation) of the same clinic and a
 *   reminder of another clinic are claimed at once (no wait).
 *
 * Fails-without (recorded in the PR body): with 000200's lock removed from the function, the race claims several rows and the
 * interleave claims both. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAdminClient } from "../helpers/supabase-admin";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { psql, psqlAsync } from "../helpers/sql";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const id = (v: string) => {
  if (!UUID.test(v)) throw new Error("not a uuid");
  return v;
};
const LIMIT = 5;

let a: SeededTenant;
let b: SeededTenant;
let patientA: string;
let patientB: string;
const marker = `clq16-race-${Date.now()}`;

/** One patient with the appointment-communications grant. */
function seedPatient(t: SeededTenant, n: number): string {
  return psql(
    `with p as (insert into public.patients (tenant_id, full_name, phone, sex, created_by) ` +
      `values ('${id(t.tenantId)}', 'Synthetic Race Patient ${n}', '+91900001670${n}', 'other', '${id(t.userId)}') returning id), ` +
      `c as (insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence) ` +
      `select '${id(t.tenantId)}', p.id, 'appointment_communications', 'granted', '${id(t.userId)}', 'staff_attestation' from p) ` +
      `select id from p`
  )[0];
}

/** n due appointment-reminder queue rows, each with its booked visit tomorrow and its queued reminder; returns the queue ids. */
function dueReminders(t: SeededTenant, patientId: string, n: number): string[] {
  return psql(
    `with v as (insert into public.visits (tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, is_overbooked, estimated_duration_minutes, created_by) ` +
      `select '${id(t.tenantId)}', '${id(patientId)}', '${id(t.userId)}', 'scheduled', 'booked', now() + interval '1 day' + g * interval '15 minutes', true, 15, '${id(t.userId)}' ` +
      `from generate_series(1, ${n}) g returning id, scheduled_at), ` +
      `q as (insert into public.communication_queue (tenant_id, patient_id, appointment_id, channel, message_type, template_id, status, next_retry_at) ` +
      `select '${id(t.tenantId)}', '${id(patientId)}', v.id, 'whatsapp', 'appointment_reminder', 'appointment_reminder', 'pending', now() - interval '1 second' from v ` +
      `returning id, appointment_id), ` +
      `r as (insert into public.appointment_reminders (tenant_id, visit_id, window_h, scheduled_at, due_at, status, queue_id) ` +
      `select '${id(t.tenantId)}', v.id, 24, v.scheduled_at, now(), 'queued', q.id from v join q on q.appointment_id = v.id) ` +
      `select id from q`
  );
}

/** n reminders the provider accepted this month (they count toward the limit). */
function acceptedReminders(t: SeededTenant, patientId: string, n: number): void {
  psql(
    `insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status, sent_at) ` +
      `select '${id(t.tenantId)}', '${id(patientId)}', 'whatsapp', 'appointment_reminder', 'appointment_reminder', 'sent', now() from generate_series(1, ${n})`
  );
}

function statusOf(queueIds: string[]): string[] {
  return psql(
    `select status || '|' || coalesce(error_message, '-') from public.communication_queue where id in (${queueIds.map((q) => `'${id(q)}'`).join(",")}) order by 1`
  );
}

function sentThisMonth(t: SeededTenant): number {
  return Number(psql(`select private.reminders_sent_this_month('${id(t.tenantId)}', now(), 'Asia/Kolkata')`)[0]);
}

async function claim(queueId: string): Promise<number> {
  const { data, error } = await getAdminClient().rpc("communication_queue_claim", { p_id: queueId });
  if (error) throw new Error(`claim failed: ${error.code}`);
  return (data as unknown[]).length;
}

/** Session A: claims `queueId` inside a transaction it holds open for `holdS` seconds; resolves when A has committed. */
function holdClaim(queueId: string, holdS: number): Promise<string[]> {
  return psqlAsync(
    `begin; select count(*) from public.communication_queue_claim('${id(queueId)}'); select /* ${marker} */ pg_sleep(${holdS}); commit;`
  );
}

/** Waits until session A is inside its pg_sleep (wait_event PgSleep: its claim has run, so it holds the claim's locks). A psql -c script
 *  is one simple query, so matching the marker alone would succeed before the claim ran. */
async function untilHolding(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (holding() > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("session A never reached its hold");
}

function holding(): number {
  return Number(
    psql(
      `select count(*) from pg_stat_activity where query like '%/* ${marker} */ pg_sleep%' and wait_event = 'PgSleep' and pid <> pg_backend_pid()`
    )[0]
  );
}

/** Sessions waiting (not granted) on the clinic's reminder-limit advisory lock. */
function waitersOn(t: SeededTenant): number {
  return Number(
    psql(
      `select count(*) from pg_locks where locktype = 'advisory' and not granted and objsubid = 1 ` +
        `and ((classid::bigint << 32) | objid::bigint) = hashtextextended('reminder_limit:' || '${id(t.tenantId)}', 0)`
    )[0]
  );
}

beforeAll(async () => {
  a = await seedTenantWithOwner(`CLQ16 Race A ${Date.now()}`);
  b = await seedTenantWithOwner(`CLQ16 Race B ${Date.now()}`);
  psql(
    `insert into public.tenant_messaging_config (tenant_id, monthly_quota, quiet_hours_enabled) values ` +
      `('${id(a.tenantId)}', ${LIMIT}, false), ('${id(b.tenantId)}', ${LIMIT}, false)`
  );
  patientA = seedPatient(a, 1);
  patientB = seedPatient(b, 2);
});

afterAll(() => {
  for (const t of [a, b]) if (t) psql(`delete from ops.reminder_limit_warnings where tenant_id = '${id(t.tenantId)}'`);
});

describe("CLQ-16 exact limit: reminder claims are serialised per clinic (000200)", () => {
  it("race: at limit - 1, 20 parallel claims hand exactly 1 reminder to the sender; 19 are QUOTA_EXCEEDED", async () => {
    psql(`update public.tenant_messaging_config set monthly_quota = ${LIMIT} where tenant_id = '${id(a.tenantId)}'`);
    acceptedReminders(a, patientA, LIMIT - 1);
    const due = dueReminders(a, patientA, 20);
    expect(due).toHaveLength(20);
    expect(sentThisMonth(a)).toBe(LIMIT - 1);

    // Barrier: a session holds the 20 rows' locks for 1 s, so the claims queue on their row locks and wake together at its commit
    // (as many at once as PostgREST's connection pool holds, 10 locally) and run their limit checks at the same moment; without it
    // the RPCs are too quick to overlap reliably.
    const barrier = psqlAsync(
      `begin; select count(*) from (select 1 from public.communication_queue where id in (${due.map((q) => `'${id(q)}'`).join(",")}) for update) s; ` +
        `select /* ${marker} */ pg_sleep(1); commit;`
    );
    await untilHolding();
    const claimed = await Promise.all(due.map((q) => claim(q)));
    expect(await barrier).toContain("20");

    expect(claimed.reduce((s, n) => s + n, 0)).toBe(1);
    const states = statusOf(due);
    expect(states.filter((s) => s === "processing|-")).toHaveLength(1);
    expect(states.filter((s) => s === "cancelled|governance:QUOTA_EXCEEDED")).toHaveLength(19);
    expect(sentThisMonth(a)).toBe(LIMIT);
    const reminders = psql(
      `select status || '|' || coalesce(reason, '-') from public.appointment_reminders where queue_id in (${due.map((q) => `'${id(q)}'`).join(",")}) order by 1`
    );
    expect(reminders.filter((r) => r === "cancelled|QUOTA_EXCEEDED")).toHaveLength(19);
    expect(reminders.filter((r) => r === "queued|-")).toHaveLength(1);
  });

  it("interleave: a claim waits for the clinic's open reminder claim to commit, then counts it (QUOTA_EXCEEDED)", async () => {
    // Clinic B at limit - 1 with two due reminders.
    acceptedReminders(b, patientB, LIMIT - 1);
    const [first, second] = dueReminders(b, patientB, 2);
    const sessionA = holdClaim(first, 1.5);
    await untilHolding();
    const claimB = claim(second);
    // B is seen waiting on clinic B's reminder-limit lock while A still holds it (proved by pg_locks, not by wall-clock time).
    let waited = false;
    for (let i = 0; i < 40 && !waited && holding() > 0; i++) {
      waited = waitersOn(b) > 0;
      if (!waited) await new Promise((r) => setTimeout(r, 25));
    }
    const claimedB = await claimB;
    expect(await sessionA).toContain("1");

    expect(waited).toBe(true);
    expect(claimedB).toBe(0);
    expect(statusOf([first])).toEqual(["processing|-"]);
    expect(statusOf([second])).toEqual(["cancelled|governance:QUOTA_EXCEEDED"]);
    expect(sentThisMonth(b)).toBe(LIMIT);
  });

  it("scope: a held reminder lock never delays another message type of the clinic, or another clinic's reminder", async () => {
    // Fresh room under the limit for both clinics.
    psql(`update public.tenant_messaging_config set monthly_quota = 100 where tenant_id in ('${id(a.tenantId)}', '${id(b.tenantId)}')`);
    const [heldReminder] = dueReminders(a, patientA, 1);
    const [otherClinicReminder] = dueReminders(b, patientB, 1);
    const confirmation = psql(
      `insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status, next_retry_at) ` +
        `values ('${id(a.tenantId)}', '${id(patientA)}', 'whatsapp', 'appointment_booked', 'appointment_booked', 'pending', now() - interval '1 second') returning id`
    )[0];

    const sessionA = holdClaim(heldReminder, 5);
    await untilHolding();
    const [c1, c2] = await Promise.all([claim(confirmation), claim(otherClinicReminder)]);
    const stillHolding = holding();
    await sessionA;

    expect([c1, c2]).toEqual([1, 1]);
    expect(statusOf([confirmation, otherClinicReminder])).toEqual(["processing|-", "processing|-"]);
    // Both finished while A still held clinic A's reminder lock (a claim blocked on it would have failed at the 2 s lock_timeout).
    expect(stillHolding).toBe(1);
  });
});
