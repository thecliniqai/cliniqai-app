/**
 * V2-12A 12A-04 (P1-14, PO-8; migration 000162): the `reminder.scan` job through the real runner and handler on the local stack, with the
 * runner's clock moved to TEST_NOW (time travel: the producer takes the runner's `now`, never the wall clock).
 *
 * - Tracer: one booked visit tomorrow 10:00 IST with the patient's reminder consent; at TEST_NOW = today 10:00 IST the scan queues exactly
 *   one 24 h reminder; a second scan queues nothing. The queued row then goes out through `message.send` with the sink provider and the
 *   reminder reads `sent`.
 * - Concurrent producers (High: duplicate reminder): two sessions run `produce_appointment_reminders` at the same instant, the first holding
 *   its transaction open; the unique (visit, window, appointment time) makes the second insert nothing, so there is one row and one queue
 *   row per window. Fails-without (recorded in 12A-NOTES.md): with the constraint dropped the same test makes two.
 * - MSW contract (`onUnhandledFrame: "error"`): the MSG91 bulk body for the produced reminder is the recorded synthetic shape, with exactly
 *   the five template parameters as body_1..body_5.
 *
 * TEST_NOW is the next 10:00 IST at least 2 minutes ahead, so the visit (created now) exists before every window it is due for. The
 * clinic's quiet hours are off so the send step does not depend on the hour the suite runs at.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { Msg91Provider, SinkProvider } from "@/lib/messaging";
import { runJobs } from "@/lib/jobs/internal/runner";
import { createReminderScanHandler, REMINDER_SCAN_KIND } from "@/lib/jobs/internal/handlers/reminder-scan";
import { getAdminClient } from "../helpers/supabase-admin";
import { isLoopbackRequest, loopbackPassthrough } from "../helpers/msw";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { psql, psqlAsync } from "../helpers/sql";
import { mswFetch } from "../setup/worker-guard";
import { letters } from "./helpers";
import { deleteRunnerRuns, makeDue, onlyFor, queueState, runMessages, syntheticMobile } from "./message-helpers";

const WORKER = `spec-reminder-scan-${letters(8)}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOUR = 3_600_000;

/** The next 10:00 in Asia/Kolkata (04:30 UTC) at least 2 minutes from now. */
function nextTenAmIst(): Date {
  const now = Date.now();
  const d = new Date(now);
  let at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 4, 30);
  while (at < now + 2 * 60_000) at += 24 * HOUR;
  return new Date(at);
}
const TEST_NOW = nextTenAmIst();
const after = (ms: number) => new Date(TEST_NOW.getTime() + ms);

let clinic: SeededTenant;

beforeAll(async () => {
  clinic = await seedTenantWithOwner(`Reminder Scan Spec ${letters(6)}`);
  const admin = getAdminClient();
  await admin.from("memberships").update({ full_name: "Synthetic Doctor" }).eq("tenant_id", clinic.tenantId).eq("user_id", clinic.userId);
  const { error } = await admin
    .from("tenant_messaging_config")
    .insert({ tenant_id: clinic.tenantId, quiet_hours_enabled: false, reminder_windows_h: [24, 2], reminders_enabled: true });
  if (error) throw new Error(`config failed: ${error.code}`);
});

afterAll(() => {
  deleteRunnerRuns(WORKER);
  psql(`delete from ops.jobs where kind = '${REMINDER_SCAN_KIND}' and dedupe_key like 'reminder-scan:spec-%'`);
});

/** A patient (with the reminder opt-in) and a booked visit at `at`. */
async function seedBooking(at: Date, phone: string = syntheticMobile()): Promise<{ patientId: string; visitId: string; phone: string }> {
  const admin = getAdminClient();
  const { data: patient, error: pErr } = await admin
    .from("patients")
    .insert({ tenant_id: clinic.tenantId, full_name: `Synthetic Patient ${letters(6)}`, phone, sex: "other", created_by: clinic.userId })
    .select("id")
    .single();
  if (pErr || !patient) throw new Error(`seed patient failed: ${pErr?.code}`);
  const { error: cErr } = await admin.from("consent_records").insert({
    tenant_id: clinic.tenantId,
    patient_id: patient.id,
    consent_type: "appointment_communications",
    status: "granted",
    recorded_by: clinic.userId,
    evidence: "staff_attestation",
  });
  if (cErr) throw new Error(`seed consent failed: ${cErr.code}`);
  const { data: visit, error: vErr } = await admin
    .from("visits")
    .insert({
      tenant_id: clinic.tenantId,
      patient_id: patient.id,
      doctor_id: clinic.userId,
      origin_type: "scheduled",
      status: "booked",
      scheduled_at: at.toISOString(),
      is_overbooked: true,
      estimated_duration_minutes: 15,
      created_by: clinic.userId,
    })
    .select("id")
    .single();
  if (vErr || !visit) throw new Error(`seed visit failed: ${vErr?.code}`);
  return { patientId: patient.id, visitId: visit.id, phone };
}

function uuid(value: string): string {
  if (!UUID.test(value)) throw new Error("not a uuid");
  return value;
}

/** The visit's reminders: `window|status|reason`. */
function remindersOf(visitId: string): string[] {
  return psql(
    `select window_h || '|' || status || '|' || coalesce(reason, '-') from public.appointment_reminders ` +
      `where visit_id = '${uuid(visitId)}' order by created_at, window_h desc`
  );
}

function queueRowsOf(visitId: string): string[] {
  return psql(
    `select id from public.communication_queue where appointment_id = '${uuid(visitId)}' and message_type = 'appointment_reminder' order by created_at`
  );
}

/** Enqueues one scan job (own dedupe key) and runs one runner pass over reminder.scan at `now`. */
async function scanAt(now: Date) {
  const [jobId] = psql(`select ops.enqueue_job('${REMINDER_SCAN_KIND}', null, '{}'::jsonb, 'reminder-scan:spec-${letters(10)}', now(), 2)`);
  const result = await runJobs({
    db: getAdminClient(),
    budgetMs: 25_000,
    batch: 10,
    leaseSeconds: 120,
    perTenant: 5,
    worker: `${WORKER}-scan`,
    source: "test",
    kinds: [REMINDER_SCAN_KIND],
    handlers: { [REMINDER_SCAN_KIND]: createReminderScanHandler() as never },
    now: () => now,
  });
  const [status] = psql(`select status from ops.jobs where id = '${uuid(jobId)}'`);
  return { result, status };
}

describe("reminder.scan (12A-04)", () => {
  it("tracer: at TEST_NOW (10:00 IST) a visit tomorrow 10:00 gets exactly one 24 h reminder; a second scan queues nothing; the sink sends it", async () => {
    const booking = await seedBooking(after(24 * HOUR));

    const first = await scanAt(TEST_NOW);
    expect(first.status).toBe("done");
    expect(remindersOf(booking.visitId)).toEqual(["24|queued|-"]);
    const queued = queueRowsOf(booking.visitId);
    expect(queued).toHaveLength(1);

    const second = await scanAt(TEST_NOW);
    expect(second.status).toBe("done");
    expect(remindersOf(booking.visitId)).toEqual(["24|queued|-"]);
    expect(queueRowsOf(booking.visitId)).toEqual(queued);

    // The queued message goes out through message.send (sink provider: no network, no file) and the reminder follows it.
    makeDue(queued[0]);
    await runMessages(onlyFor(booking.phone, new SinkProvider()), `${WORKER}-send`);
    expect(queueState(queued[0]).status).toBe("sent");
    expect(remindersOf(booking.visitId)).toEqual(["24|sent|-"]);
  });

  it("two concurrent producers make one reminder per window (unique visit, window, time)", async () => {
    const at = after(24 * HOUR + 5 * 60_000);
    const booking = await seedBooking(at);
    const scanIso = after(5 * 60_000).toISOString();
    const marker = `reminder-race-${letters(8)}`;

    // Session A produces and keeps its transaction open; session B produces while A still holds its uncommitted row.
    const sessionA = psqlAsync(
      `begin; select private.produce_appointment_reminders('${scanIso}', 200); select /* ${marker} */ pg_sleep(1.5); commit;`
    );
    let sleeping = false;
    for (let i = 0; i < 100 && !sleeping; i++) {
      sleeping =
        psql(
          `select count(*) from pg_stat_activity where query like '%${marker}%' and wait_event = 'PgSleep' and pid <> pg_backend_pid()`
        )[0] === "1";
      if (!sleeping) await new Promise((r) => setTimeout(r, 50));
    }
    expect(sleeping).toBe(true);
    const sessionB = psqlAsync(`select private.produce_appointment_reminders('${scanIso}', 200)`);
    await Promise.all([sessionA, sessionB]);

    expect(remindersOf(booking.visitId)).toEqual(["24|queued|-"]);
    expect(queueRowsOf(booking.visitId)).toHaveLength(1);
  });

  it("MSW contract: the MSG91 body of a produced reminder is the recorded shape with exactly the five parameters", async () => {
    // A fake number outside the synthetic range, so the real provider builds a request; only MSW ever sees it.
    const phone = `+9198126${String(Date.now()).slice(-5)}`;
    const at = after(24 * HOUR + 10 * 60_000);
    const booking = await seedBooking(at, phone);
    await scanAt(after(10 * 60_000));
    const [queueId] = queueRowsOf(booking.visitId);
    expect(queueId).toMatch(UUID);
    const [firstName] = psql(`select split_part(full_name, ' ', 1) from public.patients where id = '${uuid(booking.patientId)}'`);

    const bodies: Array<Record<string, unknown>> = [];
    const net = mswFetch(["control.msg91.com"]);
    const server = setupServer(
      loopbackPassthrough,
      http.post(/control\.msg91\.com/, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ status: "success", request_id: `rq-${letters(6)}` });
      })
    );
    let external = 0;
    server.events.on("request:start", ({ request }) => {
      if (!isLoopbackRequest(request)) external += 1;
    });
    server.listen({ onUnhandledFrame: "error" });
    try {
      makeDue(queueId);
      await runMessages(onlyFor(phone, new Msg91Provider({ authKey: "x", senderId: "synthetic-sender" })), `${WORKER}-msw`);
    } finally {
      server.close();
      net.restore();
    }

    // "3 Dec 2026" in the clinic zone (to_char FMDD Mon YYYY; built by hand: Intl's en-GB September is "Sept").
    const ist = new Date(at.getTime() + 5.5 * HOUR);
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const date = `${ist.getUTCDate()} ${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
    // The recorded synthetic shape (MSG91 template-bulk API, positional components in the template's order).
    expect(external).toBe(1);
    expect(bodies).toEqual([
      {
        integrated_number: "synthetic-sender",
        content_type: "template",
        payload: {
          type: "template",
          template: {
            name: "appointment_reminder",
            language: { code: "en", policy: "deterministic" },
            to_and_components: [
              {
                to: [phone.slice(1)],
                components: {
                  body_1: { type: "text", value: firstName },
                  body_2: { type: "text", value: clinic.tenantName },
                  body_3: { type: "text", value: date },
                  body_4: { type: "text", value: "10:10 am" },
                  body_5: { type: "text", value: "Dr. Synthetic Doctor" },
                },
              },
            ],
          },
          messaging_product: "whatsapp",
        },
      },
    ]);
    expect(queueState(queueId).status).toBe("sent");
  });
});
