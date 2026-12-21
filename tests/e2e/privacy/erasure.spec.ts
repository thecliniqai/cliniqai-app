/**
 * V2-13 13-02/13-03 end to end (P1-17, D-2, D-4, C-1): erasure of a synthetic patient through the staff UI.
 *
 * The receptionist records an erasure request; the owner decides "erase" with a reason (no cool-off: someone else recorded it); the
 * privacy.execute step runs (private.execute_privacy_request at the runner's clock, as the job does; the job handler itself runs in
 * tests/privacy/lifecycle-jobs-db.spec.ts); then the patient's messages are gone, their share link answers "revoked/expired" and its
 * token row is deleted, the clinical record (visit) is still there for the owner under the erased banner, and the receptionist gets 404.
 * The owner-recorded path (24-hour cool-off, withdraw during it) is proven in privacy_requests.test.sql / purge_execution.test.sql.
 * Desktop-chrome, pixel-7 and iphone-15, each with its own patient.
 */
import { randomBytes, randomInt } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, routeLoopbackOnly, test } from "../fixtures";
import { readRunData, storageStatePath } from "../support/run-data";
import { E2E_BASE_URL } from "../support/app-env";
import { psql } from "../../helpers/sql";

const DEVICES = ["desktop-chrome", "pixel-7", "iphone-15"];

/**
 * A synthetic mobile in +91 99xxxxxxxx, a range no other spec uses: the run's clinic-B patient (global-setup) and the M0 data use
 * +91 90000xxxxx, and journey-09 asserts clinic B's phone never appears in clinic A's pages, so a patient of clinic A created here must
 * never share it (CI 46541888166: a +9190000<time> number collided with clinic B's).
 */
function privacyPhone(): string {
  return `+9199${String(randomInt(0, 100_000_000)).padStart(8, "0")}`;
}

test.use({ storageState: storageStatePath("owner") });

let patientId: string;
let token: string;

test.beforeEach(({}, testInfo) => {
  test.skip(!DEVICES.includes(testInfo.project.name), "the privacy flows run on the three PR devices");
  const run = readRunData();
  const t = run.tenantA.id;
  const owner = run.tenantA.users.owner.id;
  const name = `Synthetic Erasure ${testInfo.project.name.replace(/[^a-z0-9]/gi, "")} ${Date.now().toString(36)}`;
  [patientId] = psql(
    `insert into public.patients (tenant_id, full_name, phone, created_by) values ('${t}', '${name}', '${privacyPhone()}', '${owner}') returning id`,
  );
  psql(
    `insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status) ` +
      `values ('${t}', '${patientId}', 'in_app', 'synthetic', 'synthetic', 'cancelled')`,
  );
  const [docId] = psql(
    `insert into public.patient_documents (tenant_id, patient_id, title, original_filename, storage_path, file_size_bytes, mime_type, uploaded_by) ` +
      `values ('${t}', '${patientId}', 'Synthetic report', 'r.pdf', 'tenants/${t}/patients/${patientId}/labs/r.pdf', 10, 'application/pdf', '${owner}') returning id`,
  );
  token = randomBytes(32).toString("hex");
  psql(
    `insert into public.document_share_tokens (tenant_id, document_id, resource_type, resource_id, token_hash, expires_at, created_by) ` +
      `values ('${t}', '${docId}', 'patient_document', '${docId}', public.share_token_hash('${token}'), now() + interval '1 day', '${owner}')`,
  );
});

test.afterEach(() => {
  if (!patientId) return;
  psql(`update ops.jobs set status = 'cancelled' where dedupe_key like 'privacy-execute:%' and status = 'pending' and payload ->> 'request_id' in (select id::text from public.privacy_requests where patient_id = '${patientId}')`);
});

async function receptionistPage(page: Page) {
  const blocked: string[] = [];
  const context = await page.context().browser()!.newContext({ baseURL: E2E_BASE_URL, serviceWorkers: "block", storageState: storageStatePath("receptionist") });
  await routeLoopbackOnly(context, blocked);
  return { rec: await context.newPage(), close: () => context.close(), blocked };
}

test("request -> owner erase -> execution: messages and share link gone, clinical record kept for the owner only", async ({ page }) => {
  const { rec, close, blocked } = await receptionistPage(page);
  try {
    await rec.goto(`/patients/${patientId}/consent`);
    await expect(rec.getByTestId("privacy-section")).toBeVisible({ timeout: 20_000 });
    await rec.getByTestId("privacy-record-kind").selectOption("erasure");
    await rec.getByTestId("privacy-record-submit").click();
    await expect(rec.getByText("Request recorded. It is due in 30 days.")).toBeVisible();
    const [requestId] = psql(`select id from public.privacy_requests where patient_id = '${patientId}'`);

    // The share link works before.
    const before = await rec.request.get(`/r/${token}`);
    expect(before.status()).toBe(200);

    // The owner erases from the patient's record.
    await page.goto(`/patients/${patientId}/consent`);
    await page.getByTestId(`privacy-decide-${requestId}`).click();
    const dialog = page.getByTestId("privacy-decide-dialog");
    await dialog.getByTestId("privacy-decision-erase").click();
    await dialog.getByTestId("privacy-reason").fill("Synthetic: erasure requested by the patient");
    await dialog.getByTestId("privacy-decide-submit").click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    expect(psql(`select status || ':' || (cooloff_until <= now())::text from public.privacy_requests where id = '${requestId}'`)).toEqual(["scheduled:true"]);
    expect(psql(`select count(*) from ops.jobs where dedupe_key = 'privacy-execute:${requestId}' and status = 'pending'`)).toEqual(["1"]);

    // The job's step at the runner's clock (TEST_NOW = now + 1 minute).
    expect(psql(`select private.execute_privacy_request('${requestId}', now() + interval '1 minute') ->> 'status'`)).toEqual(["executed"]);

    expect(psql(`select count(*) from public.communication_queue where patient_id = '${patientId}'`)).toEqual(["0"]);
    expect(psql(`select count(*) from public.document_share_tokens where token_hash = public.share_token_hash('${token}')`)).toEqual(["0"]);
    const after = await rec.request.get(`/r/${token}`);
    expect(await after.text()).not.toContain("Synthetic report");
    expect(psql(`select count(*) from public.patient_documents where patient_id = '${patientId}'`)).toEqual(["1"]);

    // The owner still sees the record (erased, read-only); the receptionist does not.
    await page.goto(`/patients/${patientId}/consent`);
    await expect(page.getByTestId("privacy-restricted-banner")).toBeVisible({ timeout: 20_000 });
    const hidden = await rec.goto(`/patients/${patientId}`);
    expect(hidden?.status()).toBe(404);
    expect(blocked).toEqual([]);
  } finally {
    await close();
  }
});
