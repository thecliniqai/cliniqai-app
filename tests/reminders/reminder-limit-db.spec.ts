/**
 * CLQ-16 (migration 000198; PO 2026-12-11) on the local stack:
 *
 * - Settings (features/settings/reminders-service.ts, the owner's own client, RLS): the count is automated appointment reminders only
 *   (booking confirmations and receipts do not count), the limit is the clinic's monthly limit plus this month's extra reminders
 *   (another month's do not count), the 80 % warning and the 100 % notice flags.
 * - Owner warnings (sendReminderLimitWarnings, the reminder.scan step): at 80 % one email to the clinic's owner, never twice in the month;
 *   at 100 % one more; a failed send releases the claim and the next scan sends it once. The emails go to a recording sender only.
 * - Missed reminders (features/schedule/missed-reminders.ts): a coming appointment whose reminder was skipped QUOTA_EXCEEDED is listed with
 *   the patient's name and time; a VISIT_CHANGED one is not; another clinic's member never sees it (tenant from the session).
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ServiceContext } from "@/lib/auth/context";
import type { EmailMessage, EmailSender } from "@/lib/email";
import { getReminderSettings } from "@/features/settings/reminders-service";
import { listMissedReminders } from "@/features/schedule/missed-reminders";
import { sendReminderLimitWarnings } from "@/lib/jobs/internal/handlers/reminder-scan";
import type { JobContext } from "@/lib/jobs/internal/types";
import { getAdminClient } from "../helpers/supabase-admin";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { psql } from "../helpers/sql";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const id = (v: string) => {
  if (!UUID.test(v)) throw new Error("not a uuid");
  return v;
};

let a: SeededTenant;
let b: SeededTenant;
let patientA: string;

const ctxOf = (t: SeededTenant): ServiceContext => ({ userId: t.userId, tenantId: t.tenantId, roles: ["owner"], actorType: "user", db: t.client });

function recorder(fail = false): { sender: EmailSender; sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return {
    sent,
    sender: {
      provider: "mailpit",
      async send(message) {
        if (fail) throw new Error("synthetic send failure");
        sent.push(message);
        return { providerMessageId: `synthetic-${sent.length}` };
      },
    },
  };
}

const jobCtx = (): JobContext => ({ db: getAdminClient() as never, signal: new AbortController().signal, now: () => new Date() });

/** n queue rows of a type and status for the clinic, sent now. */
function messages(tenantId: string, patientId: string, type: string, status: string, n: number) {
  psql(
    `insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status, sent_at) ` +
      `select '${id(tenantId)}', '${id(patientId)}', 'whatsapp', '${type}', '${type}', '${status}', now() from generate_series(1, ${n})`
  );
}

async function seedPatient(t: SeededTenant, name: string): Promise<string> {
  const { data, error } = await getAdminClient()
    .from("patients")
    .insert({ tenant_id: t.tenantId, full_name: name, phone: "+919000016699", sex: "other", created_by: t.userId })
    .select("id")
    .single();
  if (error || !data) throw new Error(`seed patient failed: ${error?.code}`);
  return data.id;
}

beforeAll(async () => {
  a = await seedTenantWithOwner(`CLQ16 Spec A ${Date.now()}`);
  b = await seedTenantWithOwner(`CLQ16 Spec B ${Date.now()}`);
  psql(
    `insert into public.tenant_messaging_config (tenant_id, monthly_quota, quiet_hours_enabled) values ` +
      `('${id(a.tenantId)}', 5, false), ('${id(b.tenantId)}', 2, false)`
  );
  patientA = await seedPatient(a, "Synthetic Missed Reminder Patient");
});

afterAll(() => {
  for (const t of [a, b]) {
    if (!t) continue;
    psql(`delete from ops.reminder_limit_warnings where tenant_id = '${id(t.tenantId)}'`);
  }
});

describe("CLQ-16 settings figures", () => {
  it("counts automated appointment reminders only, against the monthly limit plus this month's extra reminders", async () => {
    messages(a.tenantId, patientA, "appointment_booked", "sent", 3);
    messages(a.tenantId, patientA, "receipt_issued", "delivered", 2);
    messages(a.tenantId, patientA, "appointment_reminder", "pending", 2);
    messages(a.tenantId, patientA, "appointment_reminder", "sent", 4);
    const s = await getReminderSettings(ctxOf(a));
    expect(s?.quota).toEqual({ sent: 4, limit: 5, credits: 0, reached: false, warning: true });

    psql(
      `update public.tenant_messaging_config set reminder_credits = 5, ` +
        `reminder_credits_month = date_trunc('month', now() at time zone 'Asia/Kolkata')::date where tenant_id = '${id(a.tenantId)}'`
    );
    expect((await getReminderSettings(ctxOf(a)))?.quota).toEqual({ sent: 4, limit: 10, credits: 5, reached: false, warning: false });

    psql(
      `update public.tenant_messaging_config set reminder_credits_month = (date_trunc('month', now() at time zone 'Asia/Kolkata') - interval '1 month')::date ` +
        `where tenant_id = '${id(a.tenantId)}'`
    );
    expect((await getReminderSettings(ctxOf(a)))?.quota).toEqual({ sent: 4, limit: 5, credits: 0, reached: false, warning: true });
  });
});

describe("CLQ-16 owner warnings", () => {
  it("80 %: one email to the owner, never twice; 100 %: one more", async () => {
    const first = recorder();
    await sendReminderLimitWarnings(jobCtx(), () => first.sender);
    const mine = (r: { sent: EmailMessage[] }) => r.sent.filter((m) => m.to === a.userEmail);
    expect(mine(first).map((m) => m.subject)).toEqual([expect.stringMatching(/^4 of 5 appointment reminders used for /)]);
    expect(mine(first)[0].tag).toBe("reminder-limit-notice");
    expect(mine(first)[0].text).not.toContain("Synthetic Missed Reminder Patient");

    const again = recorder();
    await sendReminderLimitWarnings(jobCtx(), () => again.sender);
    expect(mine(again)).toEqual([]);

    messages(a.tenantId, patientA, "appointment_reminder", "read", 1);
    const full = recorder();
    await sendReminderLimitWarnings(jobCtx(), () => full.sender);
    expect(mine(full).map((m) => m.subject)).toEqual([expect.stringMatching(/^Appointment reminder limit reached for /)]);
    const after = recorder();
    await sendReminderLimitWarnings(jobCtx(), () => after.sender);
    expect(mine(after)).toEqual([]);
  });

  it("a failed send releases the claim; the next scan sends it once", async () => {
    const patientB = await seedPatient(b, "Synthetic Other Clinic Patient");
    messages(b.tenantId, patientB, "appointment_reminder", "sent", 2);
    const failing = recorder(true);
    await sendReminderLimitWarnings(jobCtx(), () => failing.sender);
    expect(psql(`select count(*) from ops.reminder_limit_warnings where tenant_id = '${id(b.tenantId)}'`)).toEqual(["0"]);

    const ok = recorder();
    await sendReminderLimitWarnings(jobCtx(), () => ok.sender);
    expect(ok.sent.filter((m) => m.to === b.userEmail).map((m) => m.subject)).toEqual([expect.stringMatching(/limit reached/)]);
    expect(ok.sent.some((m) => m.to === a.userEmail)).toBe(false);
    expect(psql(`select count(*) from ops.reminder_limit_warnings where tenant_id = '${id(b.tenantId)}' and sent_at is not null`)).toEqual(["1"]);
  });
});

describe("CLQ-16 missed reminders", () => {
  it("lists a coming appointment whose reminder was skipped at the limit; hides VISIT_CHANGED; never another clinic's", async () => {
    const admin = getAdminClient();
    const at = new Date(Date.now() + 26 * 3_600_000).toISOString();
    const visit = async () => {
      const { data, error } = await admin
        .from("visits")
        .insert({
          tenant_id: a.tenantId,
          patient_id: patientA,
          doctor_id: a.userId,
          origin_type: "scheduled",
          status: "booked",
          scheduled_at: at,
          is_overbooked: true,
          estimated_duration_minutes: 15,
          created_by: a.userId,
        })
        .select("id")
        .single();
      if (error || !data) throw new Error(`seed visit failed: ${error?.code}`);
      return data.id as string;
    };
    const skipped = await visit();
    const changed = await visit();
    psql(
      `insert into public.appointment_reminders (tenant_id, visit_id, window_h, scheduled_at, due_at, status, reason) values ` +
        `('${id(a.tenantId)}', '${id(skipped)}', 24, '${at}', '${at}'::timestamptz - interval '24 hours', 'skipped', 'QUOTA_EXCEEDED'), ` +
        `('${id(a.tenantId)}', '${id(changed)}', 24, '${at}', '${at}'::timestamptz - interval '24 hours', 'cancelled', 'VISIT_CHANGED')`
    );

    const listed = await listMissedReminders(ctxOf(a));
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.items.map((i) => `${i.visitId}|${i.patientName}|${i.reason}|${Date.parse(i.scheduledAt) === Date.parse(at)}`)).toEqual([
      `${skipped}|Synthetic Missed Reminder Patient|QUOTA_EXCEEDED|true`,
    ]);

    const other = await listMissedReminders(ctxOf(b));
    expect(other.ok && other.items).toEqual([]);
  });

  it("drops an appointment whose other reminder for the same time was sent or is queued; keeps one reached only for an older time", async () => {
    const admin = getAdminClient();
    const at = new Date(Date.now() + 30 * 3_600_000).toISOString();
    const older = new Date(Date.now() + 20 * 3_600_000).toISOString();
    const visit = async (when: string) => {
      const { data, error } = await admin
        .from("visits")
        .insert({
          tenant_id: a.tenantId,
          patient_id: patientA,
          doctor_id: a.userId,
          origin_type: "scheduled",
          status: "booked",
          scheduled_at: when,
          is_overbooked: true,
          estimated_duration_minutes: 15,
          created_by: a.userId,
        })
        .select("id")
        .single();
      if (error || !data) throw new Error(`seed visit failed: ${error?.code}`);
      return data.id as string;
    };
    const twoHourSent = await visit(at);
    const twoHourQueued = await visit(at);
    const movedSince = await visit(at);
    const row = (v: string, w: number, when: string, status: string, reason: string | null) =>
      `('${id(a.tenantId)}', '${id(v)}', ${w}, '${when}', '${when}'::timestamptz - interval '${w} hours', '${status}', ${reason ? `'${reason}'` : "null"})`;
    psql(
      `insert into public.appointment_reminders (tenant_id, visit_id, window_h, scheduled_at, due_at, status, reason) values ` +
        [
          row(twoHourSent, 24, at, "skipped", "QUOTA_EXCEEDED"),
          row(twoHourSent, 2, at, "sent", null),
          row(twoHourQueued, 24, at, "skipped", "QUOTA_EXCEEDED"),
          row(twoHourQueued, 2, at, "queued", null),
          row(movedSince, 24, at, "skipped", "QUOTA_EXCEEDED"),
          // A reminder sent for an earlier time of the same visit does not cover the current time.
          row(movedSince, 2, older, "sent", null),
        ].join(", ")
    );

    const listed = await listMissedReminders(ctxOf(a));
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    const ids = listed.items.map((i) => i.visitId);
    expect(ids).not.toContain(twoHourSent);
    expect(ids).not.toContain(twoHourQueued);
    expect(ids).toContain(movedSince);
  });

  it("leaves out a restricted patient's appointment whatever the skip reason (the owner's RLS still shows the patient)", async () => {
    const admin = getAdminClient();
    const restricted = await seedPatient(a, "Synthetic Restricted Reminder Patient");
    const at = new Date(Date.now() + 32 * 3_600_000).toISOString();
    const { data, error } = await admin
      .from("visits")
      .insert({
        tenant_id: a.tenantId,
        patient_id: restricted,
        doctor_id: a.userId,
        origin_type: "scheduled",
        status: "booked",
        scheduled_at: at,
        is_overbooked: true,
        estimated_duration_minutes: 15,
        created_by: a.userId,
      })
      .select("id")
      .single();
    if (error || !data) throw new Error(`seed visit failed: ${error?.code}`);
    const visitId = data.id as string;
    psql(
      `insert into public.appointment_reminders (tenant_id, visit_id, window_h, scheduled_at, due_at, status, reason) values ` +
        `('${id(a.tenantId)}', '${id(visitId)}', 24, '${at}', '${at}'::timestamptz - interval '24 hours', 'skipped', 'QUOTA_EXCEEDED')`
    );

    const before = await listMissedReminders(ctxOf(a));
    expect(before.ok && before.items.map((i) => i.visitId)).toContain(visitId);

    psql(
      `begin; set local session_replication_role = replica; ` +
        `insert into private.restricted_patients (tenant_id, patient_id, reason, restricted_at) values ('${id(a.tenantId)}', '${id(restricted)}', 'restrict', now()); ` +
        `update public.patients set status = 'restricted' where id = '${id(restricted)}'; commit;`
    );
    // The owner (privacy:decide) still reads the patient row: the list itself must leave it out.
    const seen = await a.client.from("patients").select("id, status").eq("id", restricted).maybeSingle();
    expect(seen.data?.status).toBe("restricted");

    const after = await listMissedReminders(ctxOf(a));
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.items.map((i) => i.visitId)).not.toContain(visitId);
  });
});
