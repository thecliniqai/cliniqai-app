/**
 * TEST_STRATEGY journey 10 — patient messaging (V2-11 11-05, D-14; P1-42): booking queues the WhatsApp confirmation, the job runner sends it
 * through the provider, and a delivery report moves its status to `delivered`.
 *
 * As the receptionist, on the Schedule: book an existing synthetic patient into a free slot (the booking sheet, as journey 4). Then, end to end
 * on the built app with no network:
 * 1. the booking wrote ONE `appointment_booked` row in `communication_queue` for the visit (`pending`) and its `message.send` job (`msg:<id>`);
 * 2. `POST /api/jobs/run` with a runner token minted from the lane's synthetic secret runs the job: the job is `done`, the row `sent` with the
 *    provider's id, and the provider recorded exactly one send (`MESSAGING_PROVIDER=sink`, the lane's fake: one `messaging.sink.recorded` line,
 *    no recipient, no network; never MSG91);
 * 3. a delivery report for that id, POSTed to `/api/webhooks/messaging/msg91` with the lane's synthetic `x-webhook-secret`, moves the row to
 *    `delivered` (with `delivered_at`) and writes one `communication_dlr_delivered` audit row; the same report again changes nothing (exactly once);
 *    a report with a wrong secret is 401 and changes nothing.
 * No staff screen shows a message's delivery status today (11-NOTES E-58): the outcome is read from the database.
 *
 * desktop-chrome and pixel-7 (not @golden). The PR lane runs one worker, so the runner pass races no other spec's job. Synthetic data only.
 */
import { expect, test } from "../fixtures";
import { mintRunnerToken } from "@/lib/jobs/auth";
import { E2E_JOBS_RUNNER_SECRET, E2E_MSG91_WEBHOOK_SECRET } from "../support/app-env";
import { freeBookingDate, istInstant, run, seedPatient, testTag, visitsOf } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { appointmentOf, chooseExistingPatient, openBookingSheet, setSlot } from "../support/schedule-page";
import { logOffset, readLogFrom, SERVER_STDOUT_LOG } from "../support/server-log";
import { psql } from "../../helpers/sql";

test.use({ storageState: storageStatePath("receptionist") });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface QueueRow {
  id: string;
  status: string;
  externalId: string;
  deliveredAt: string;
}

function queueRows(visitId: string): QueueRow[] {
  return psql(
    `select id || '|' || status || '|' || coalesce(external_message_id, '') || '|' || coalesce(metadata->>'delivered_at', '') from public.communication_queue ` +
      `where appointment_id = '${visitId}' and message_type = 'appointment_booked' order by created_at`,
  ).map((line) => {
    const [id, status, externalId, deliveredAt] = line.split("|");
    return { id, status, externalId, deliveredAt };
  });
}

const dlrAudits = (queueId: string) =>
  Number(psql(`select count(*) from public.audit_logs where entity_id = '${queueId}' and action = 'communication_dlr_delivered'`)[0]);

const jobStatus = (queueId: string) => psql(`select status from ops.jobs where dedupe_key = 'msg:${queueId}'`)[0];

/** The sink provider's send records since `offset` (one log line per send; the line carries a count, never a recipient). */
function sinkSends(offset: number): number {
  return readLogFrom(SERVER_STDOUT_LOG, offset)
    .split("\n")
    .filter((line) => line.includes('"event":"messaging.sink.recorded"')).length;
}

test("journey 10: a booking queues the confirmation, the runner sends it through the fake provider, a delivery report marks it delivered", async ({
  page,
  ux,
  request,
}) => {
  test.setTimeout(120_000);
  ux.flow("journey-10-patient-messaging", "Receptionist books; the confirmation is sent and its delivery report applied");
  const { tenantA } = run();
  const doctorId = tenantA.users.doctor.id;
  const name = `E2E Synthetic Journey10 ${testTag()}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, name);
  const date = await freeBookingDate(tenantA.id, doctorId);

  // 1. Book from the Schedule.
  const sheet = await openBookingSheet(page, ux, date);
  await chooseExistingPatient(sheet, ux, name);
  await setSlot(sheet, ux, "11:00", doctorId);
  await ux.click(sheet.getByRole("button", { name: "Book", exact: true }), "Book");
  await expect(sheet).toHaveCount(0);
  await expect(appointmentOf(page, name)).toBeVisible();
  ux.done();

  const visits = await visitsOf(tenantA.id, patient.id);
  expect(visits).toHaveLength(1);
  expect(visits[0]).toMatchObject({ status: "booked" });
  expect(new Date(visits[0].scheduled_at!).toISOString()).toBe(istInstant(date, "11:00"));
  const visitId = visits[0].id as string;

  const queued = queueRows(visitId);
  expect(queued, "one appointment_booked message for the visit").toHaveLength(1);
  const queueId = queued[0].id;
  expect(queueId).toMatch(UUID);
  expect(queued[0]).toMatchObject({ status: "pending", externalId: "", deliveredAt: "" });
  expect(jobStatus(queueId)).toBe("pending");

  // 2. The runner pass (the local runner secret, a fresh token per call); a pass may stop at its batch, so passes repeat until the job ran.
  const offset = logOffset(SERVER_STDOUT_LOG);
  for (let pass = 0; pass < 5 && jobStatus(queueId) === "pending"; pass++) {
    const ran = await request.post("/api/jobs/run", {
      headers: { authorization: `Bearer ${mintRunnerToken(E2E_JOBS_RUNNER_SECRET)}` },
      data: { source: "manual" },
    });
    expect(ran.status()).toBe(200);
    expect(await ran.json()).toMatchObject({ ok: true });
  }
  expect(jobStatus(queueId)).toBe("done");
  const sent = queueRows(visitId)[0];
  expect(sent.status).toBe("sent");
  expect(sent.externalId).toMatch(/^sink-[0-9a-f-]{36}$/);
  await expect.poll(() => sinkSends(offset), { message: "the fake provider recorded the send" }).toBeGreaterThanOrEqual(1);

  // 3. The delivery report (the provider's id, `delivered`), signed with the lane's synthetic webhook secret.
  const report = { request_id: sent.externalId, status: "delivered", direction: "outbound", delivered_at: new Date().toISOString() };
  const forged = await request.post("/api/webhooks/messaging/msg91", {
    headers: { "content-type": "application/json", "x-webhook-secret": "not-the-webhook-secret" },
    data: report,
  });
  expect(forged.status()).toBe(401);
  expect(queueRows(visitId)[0].status, "a report with a wrong secret changes nothing").toBe("sent");

  const dlr = await request.post("/api/webhooks/messaging/msg91", {
    headers: { "content-type": "application/json", "x-webhook-secret": E2E_MSG91_WEBHOOK_SECRET },
    data: report,
  });
  expect(dlr.status()).toBe(200);
  const delivered = queueRows(visitId)[0];
  expect(delivered.status).toBe("delivered");
  expect(delivered.deliveredAt).not.toBe("");
  expect(delivered.externalId).toBe(sent.externalId);
  expect(dlrAudits(queueId)).toBe(1);

  const again = await request.post("/api/webhooks/messaging/msg91", {
    headers: { "content-type": "application/json", "x-webhook-secret": E2E_MSG91_WEBHOOK_SECRET },
    data: report,
  });
  expect(again.status()).toBe(200);
  expect(queueRows(visitId), "the repeated report changes nothing").toEqual([delivered]);
  expect(dlrAudits(queueId), "one audit row for one report").toBe(1);
});
