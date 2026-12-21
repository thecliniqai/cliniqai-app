/**
 * Playwright global setup (V2-02 plan 02-03a). Runs in the runner process after the config's env guard.
 *
 * - Re-checks the local-only guard and takes the same run lock as Vitest (`startRun`), so an e2e run and a Vitest
 *   run never share the local stack at once (each one's teardown deletes everything created during its run).
 * - Seeds tenant A (owner, admin, doctor, nurse, receptionist; one patient with an in-consultation visit) and tenant
 *   B (owner; one patient and visit) with synthetic data and a per-run random password; (V2-05 05-10b) plus a locked
 *   clinic (owner, receptionist) and an onboarding clinic (owner) with no patient data; writes ids/emails/names to
 *   `playwright/.auth/run.json` and the password to `E2E_RUN_PASSWORD` (inherited by workers, never on disk).
 * - (03-12a, FT-05) Starts the loopback fake Pwned Passwords range API on 127.0.0.1:3101, which the e2e app server's
 *   `PWNED_API_BASE_URL` names (tests/e2e/support/app-env.ts); it lists `BREACHED_FIXTURE_PASSWORDS` as breached.
 * - (V2-04 04-02) Sets every pg_cron job inactive for the run; the teardown sets them active again.
 * - Returns the teardown: `teardownRun` removes every tenant, user and storage object created during the run (and
 *   `.planning/dev-messages.txt` if the run created it), then the storage states and run file are deleted, and the
 *   fake range API is stopped.
 * Set TEST_KEEP_DATA=1 to keep the run's data for debugging.
 */
import fs from "node:fs";
import { randomInt } from "node:crypto";
import { E2E_PWNED_RANGE_PORT, E2E_TURNSTILE_VERIFY_PORT, E2E_VERTEX_STUB_PORT, assertLocalTestEnv } from "../setup/test-env";
import { ensureLocalErrorIngestKey } from "../setup/error-sink-key";
import { pauseCronJobs, resumeCronJobs } from "../setup/cron-pause";
import { releaseRunLock, startRun, teardownRun, type RunMarker } from "../setup/teardown";
import {
  addMemberToTenant,
  seedAccessFixtureClinic,
  seededUserPassword,
  seedTenantWithOwner,
  type SeededTenant,
} from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { deletePerfCatalogue } from "./support/perf-catalogue";
import { ROOT } from "./support/app-env";
import { startPwnedRangeServer, type PwnedRangeServer } from "./support/pwned-range-server";
import { startVertexStubServer, type VertexStubServer } from "./support/vertex-stub-server";
import { startTurnstileVerifyServer, type TurnstileVerifyServer } from "./support/turnstile-verify-server";
import { LATENCY_RULE_FILE } from "./support/latency";
import { AUTH_DIR, RUN_FILE, RUN_PASSWORD_VAR, type RunData, type RunTenant } from "./support/run-data";

/**
 * A random +91 96xxxxxxxx number: valid-looking, NOT a reserved range (India has none), so it may be a real
 * subscriber's. Safe only because the e2e lane's messaging is pinned offline (MESSAGING_PROVIDER=sink, 04-03a).
 * V2-13 forward-fix (CI 46541888166): the run's two patients get a range no spec uses for its own patients (specs draw from
 * +91 90000xxxxx, 98xxxxxxxx and 99xxxxxxxx), so journey-09's "clinic B's phone never appears in clinic A" marker cannot meet a
 * clinic-A patient that happens to share the number.
 */
function syntheticPhone(): string {
  return `+9196${String(randomInt(0, 100_000_000)).padStart(8, "0")}`;
}

async function seedPatientAndVisit(owner: SeededTenant, doctorId: string, patientName: string): Promise<RunTenant> {
  const admin = getAdminClient();
  const { data: patient, error: pErr } = await admin
    .from("patients")
    .insert({
      tenant_id: owner.tenantId,
      full_name: patientName,
      phone: syntheticPhone(),
      sex: "other",
      // 09C-06a (S-5): no column default any more; the run's patient keeps the "No known allergies" it always had.
      allergies: [],
      created_by: owner.userId,
    })
    .select("id")
    .single();
  if (pErr || !patient) throw new Error(`e2e seed: patient insert failed: ${pErr?.message}`);

  const { data: visit, error: vErr } = await admin
    .from("visits")
    .insert({
      tenant_id: owner.tenantId,
      patient_id: patient.id,
      doctor_id: doctorId,
      origin_type: "walk_in",
      status: "in_consultation",
      estimated_duration_minutes: 15,
      created_by: owner.userId,
    })
    .select("id")
    .single();
  if (vErr || !visit) throw new Error(`e2e seed: visit insert failed: ${vErr?.message}`);

  return { id: owner.tenantId, name: owner.tenantName, patientId: patient.id, patientName, visitId: visit.id };
}

async function seed(runTag: string): Promise<RunData> {
  const ownerA = await seedTenantWithOwner(`E2E Synthetic Clinic A ${runTag}`);
  const admin = await addMemberToTenant(ownerA.tenantId, "admin");
  const doctor = await addMemberToTenant(ownerA.tenantId, "doctor");
  const nurse = await addMemberToTenant(ownerA.tenantId, "nurse");
  const receptionist = await addMemberToTenant(ownerA.tenantId, "receptionist");
  const tenantA = await seedPatientAndVisit(ownerA, doctor.userId, `E2E Synthetic Patient A ${runTag}`);

  const ownerB = await seedTenantWithOwner(`E2E Synthetic Clinic B ${runTag}`);
  const tenantB = await seedPatientAndVisit(ownerB, ownerB.userId, `E2E Synthetic Patient B ${runTag}`);
  // A real B invoice, so the receipt-PDF isolation probe asks for an invoice that exists (IR-F9).
  const { data: invoiceB, error: invErr } = await getAdminClient()
    .from("invoices")
    .insert({
      tenant_id: ownerB.tenantId,
      visit_id: tenantB.visitId,
      patient_id: tenantB.patientId,
      invoice_number: `INV-E2E-${runTag}`,
      subtotal: 500,
      total_amount: 500,
      status: "issued",
    })
    .select("id")
    .single();
  if (invErr || !invoiceB) throw new Error(`e2e seed: invoice insert failed: ${invErr?.message}`);

  // V2-05 05-10b (SUB-02): a locked clinic (owner + receptionist) and an onboarding clinic (owner), no patient data.
  const locked = await seedAccessFixtureClinic("locked", `E2E Synthetic Locked Clinic ${runTag}`, ["owner", "receptionist"]);
  const onboarding = await seedAccessFixtureClinic("onboarding", `E2E Synthetic Onboarding Clinic ${runTag}`, ["owner"]);
  const fixtureUser = (u: { userId: string; email: string }) => ({ id: u.userId, email: u.email });

  const user = (s: SeededTenant) => ({ id: s.userId, email: s.userEmail });
  return {
    runTag,
    tenantA: {
      ...tenantA,
      users: { owner: user(ownerA), admin: user(admin), doctor: user(doctor), nurse: user(nurse), receptionist: user(receptionist) },
    },
    tenantB: { ...tenantB, owner: user(ownerB), invoiceId: (invoiceB as { id: string }).id },
    access: {
      locked: {
        id: locked.tenantId,
        name: locked.tenantName,
        owner: fixtureUser(locked.users[0]),
        receptionist: fixtureUser(locked.users[1]),
      },
      onboarding: { id: onboarding.tenantId, name: onboarding.tenantName, owner: fixtureUser(onboarding.users[0]) },
    },
  };
}

async function finish(marker: RunMarker): Promise<void> {
  try {
    if (process.env.TEST_KEEP_DATA === "1") {
      console.warn(`[e2e teardown] TEST_KEEP_DATA=1: keeping data created since ${marker.startedAt}`);
      return;
    }
    const report = await teardownRun(ROOT, marker);
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    console.log(
      `[e2e teardown] removed run data: ${report.tenants} tenant(s), ${report.users} auth user(s), ` +
        `${report.storageObjects} storage object(s); verified none remain`,
    );
  } finally {
    try {
      resumeCronJobs(ROOT);
    } finally {
      releaseRunLock(marker.lockFile);
    }
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  assertLocalTestEnv();
  // V2-03 03-09b: the local vault secret the error sink checks the synthetic ingest key against.
  ensureLocalErrorIngestKey(ROOT);
  const marker = await startRun(ROOT);
  let range: PwnedRangeServer | null = null;
  let siteverify: TurnstileVerifyServer | null = null;
  let vertex: VertexStubServer | null = null;
  const stop = async () => {
    try {
      await finish(marker);
    } finally {
      await range?.close();
      await siteverify?.close();
      await vertex?.close();
    }
  };
  try {
    // V2-04 04-02: no pg_cron reap or kick races a test (resumed in `finish`).
    pauseCronJobs(ROOT);
    // V2-03 03-12a (FT-05): the e2e server's range API (PWNED_API_BASE_URL); fixed port, loopback only.
    range = await startPwnedRangeServer({ port: E2E_PWNED_RANGE_PORT });
    // V2-05 05-07b (R-46): the e2e server's Turnstile siteverify for invite acceptance (TURNSTILE_VERIFY_URL).
    siteverify = await startTurnstileVerifyServer({ port: E2E_TURNSTILE_VERIFY_PORT, hostname: "127.0.0.1" });
    // V2-12B 12B-03 (D-5): the e2e server's Vertex AI stub (AI_VERTEX_BASE_URL); loopback only, synthetic answers.
    vertex = await startVertexStubServer({ port: E2E_VERTEX_STUB_PORT });
    // Digits only (CI 50632451470): the run tag is part of the clinic's name, which the AI gateway pseudonymises as name tokens; a hex tag
    // such as "…abd…" gave a token whose transliteration pattern matches the "BD" of the scribe spec's shorthand, so the stub never saw
    // "BD" (the same class as the patient-name fix in scribe.spec.ts). A letter-free tag yields no name token.
    const run = await seed(String(randomInt(10_000_000, 100_000_000)));
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    // V2-09e 09E-01: a latency rule file left by a run that did not finish would delay this run's server calls.
    fs.rmSync(LATENCY_RULE_FILE, { force: true });
    // V2-09e 09E-11: the latency lane's full-size synthetic catalogue, if a run that loaded it did not finish (every device would download it).
    await deletePerfCatalogue(getAdminClient());
    fs.writeFileSync(RUN_FILE, `${JSON.stringify(run, null, 2)}\n`);
    process.env[RUN_PASSWORD_VAR] = seededUserPassword();
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
