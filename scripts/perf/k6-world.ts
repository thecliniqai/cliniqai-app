/**
 * The k6 load test's synthetic world (V2-15 15-05, P1-41, 15-PLAN D-4). Run by scripts/perf/k6-run.mjs through `node --import tsx`;
 * LOCAL STACK AND LOCAL E2E SERVER ONLY.
 *
 *   login   --dir <dir>   marks the run (tests/setup/teardown.ts `startRun`), seeds the PO-13 world (perf/k6/thresholds.json
 *                         `scale` and `seed`: 5 clinics, each an inert owner plus the three signed-in users, receptionist,
 *                         doctor and nurse, and per clinic the day's booked visits, completed visits to bill and visits with
 *                         the doctor), signs each user in with their password exactly as the browser client does
 *                         (@supabase/ssr, the app's cookie names and encoding), checks each session opens /today on the e2e
 *                         server, resolves the four server actions' ids from the served build, and writes `<dir>/world.json`
 *                         (mode 0600: the users' Cookie headers, the action ids and each user's pool of visit ids) plus
 *                         `<dir>/run.json` (the run marker; no secrets).
 *   cleanup --dir <dir>   removes everything the run created (`teardownRun`, with its cross-tenant leak check), releases the run
 *                         lock (held by the parent k6-run.mjs process for the whole run) and deletes the files.
 *
 * Refuses unless the test env guard passes (loopback Supabase, local keys, offline providers) and the e2e server is loopback.
 * Passwords and cookies are never printed; world.json lives only in the run's git-ignored work dir (.cache/k6-run) and is
 * deleted by `cleanup`; it is never uploaded. Synthetic data only (example.com users, "Synthetic" names, +91 90000 numbers
 * that never leave the offline lane).
 */
import fs from "node:fs";
import path from "node:path";
import { createServerClient } from "@supabase/ssr";

const ROOT = path.resolve(__dirname, "../..");
const THRESHOLDS = path.join(ROOT, "perf/k6/thresholds.json");
const ROLES = ["receptionist", "doctor", "nurse"] as const;
type Role = (typeof ROLES)[number];

/** The server actions the journeys call: export name, module, and the page that serves them. */
export const ACTIONS = {
  checkInVisit: { filename: "features/queue/actions.ts", worker: "app/(dashboard)/today/page" },
  collectPayment: { filename: "features/billing/actions.ts", worker: "app/(dashboard)/today/page" },
  saveConsultationDraft: { filename: "features/consultation/actions.ts", worker: "app/(dashboard)/consultation/[id]/page" },
  changePrescriptionAction: { filename: "features/prescriptions/actions.ts", worker: "app/(dashboard)/consultation/[id]/page" },
} as const;
export type ActionName = keyof typeof ACTIONS;

interface ManifestEntry {
  workers?: Record<string, unknown>;
  exportedName?: string;
  filename?: string;
}

/**
 * The id of each journey action in the build at `nextDir` (`server/server-reference-manifest.json`): the entry whose export
 * name and module match and whose workers include the page the journey posts to. Throws when an action is missing or
 * ambiguous (a renamed action must fail the run, not be skipped).
 */
export function resolveActionIds(nextDir: string): Record<ActionName, string> {
  const file = path.join(nextDir, "server/server-reference-manifest.json");
  if (!fs.existsSync(file)) throw new Error(`k6 world: missing ${path.relative(ROOT, file)} (run \`npm run e2e:build\` first)`);
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as { node?: Record<string, ManifestEntry> };
  const entries = Object.entries(manifest.node ?? {});
  const out = {} as Record<ActionName, string>;
  for (const [name, want] of Object.entries(ACTIONS) as Array<[ActionName, (typeof ACTIONS)[ActionName]]>) {
    const hits = entries.filter(
      ([, e]) => e.exportedName === name && e.filename === want.filename && Object.keys(e.workers ?? {}).includes(want.worker),
    );
    if (hits.length !== 1) throw new Error(`k6 world: action ${name} (${want.filename}) found ${hits.length} time(s) in the build`);
    out[name] = hits[0][0];
  }
  return out;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
}

function fail(message: string): never {
  console.error(`k6-world: ${message}`);
  process.exit(2);
}

async function guardedEnv() {
  const env = await import("../../tests/setup/test-env");
  env.loadTestEnv(ROOT);
  env.loadLocalStackKeys(ROOT);
  env.assertLocalTestEnv();
  const app = await import("../../tests/e2e/support/app-env");
  if (app.E2E_HOST !== "127.0.0.1") fail("the e2e server must be loopback");
  return { baseUrl: app.E2E_BASE_URL };
}

/** A password sign-in through @supabase/ssr with an in-memory cookie jar: the cookies the app's own clients read. */
async function sessionCookies(email: string, password: string): Promise<string> {
  const { publicEnv } = await import("../../lib/env");
  for (let attempt = 1; ; attempt++) {
    const jar = new Map<string, string>();
    const client = createServerClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
      cookies: {
        getAll: () => [...jar].map(([name, value]) => ({ name, value })),
        setAll: (cookies) => {
          for (const { name, value } of cookies) {
            if (value) jar.set(name, value);
            else jar.delete(name);
          }
        },
      },
    });
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (!error && jar.size > 0) return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    // The local Auth rate limit can refuse a burst of 15 sign-ins; back off (bounded), never print the error body.
    if (attempt >= 5) fail(`sign-in failed (${error?.code ?? error?.status ?? "no cookie"})`);
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
}

/** True when the session opens a signed-in page (200, not a redirect to /login). */
async function opensToday(baseUrl: string, cookieHeader: string): Promise<boolean> {
  const res = await fetch(`${baseUrl}/today`, { headers: { cookie: cookieHeader, connection: "close" }, redirect: "manual" }); // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- the loopback e2e server (plain http by design)
  await res.arrayBuffer();
  return res.status === 200;
}

interface SeedConfig {
  scale: { clinics: number; roles: Role[] };
  seed: { bookedPerClinic: number; toBillPerClinic: number; inConsultPerClinic: number };
}

export interface WorldUser {
  clinic: number;
  role: Role;
  cookie: string;
  /** receptionist: booked visits to check in, completed visits to bill; doctor: visits in consultation. */
  pool: {
    booked?: Array<{ visitId: string; rowVersion: number }>;
    toBill?: Array<{ visitId: string; patientId: string }>;
    consults?: Array<{ visitId: string; draftVersion: number }>;
  };
}

export interface World {
  baseUrl: string;
  actions: Record<ActionName, string>;
  users: WorldUser[];
}

async function seedWorld(cfg: SeedConfig, tag: string) {
  const { getAdminClient } = await import("../../tests/helpers/supabase-admin");
  const { addMemberToTenant, seedTenantWithOwner, seededUserPassword } = await import("../../tests/helpers/tenants");
  const { seedPatient, seedVisit } = await import("../../tests/e2e/support/m0-data");
  const { seedBookedToday } = await import("../../tests/e2e/support/today-data");
  const admin = getAdminClient();
  if (cfg.scale.roles.join(",") !== ROLES.join(",")) fail(`thresholds.json scale.roles must be ${ROLES.join(", ")}`);

  const clinics = [];
  for (let c = 0; c < cfg.scale.clinics; c++) {
    const owner = await seedTenantWithOwner(`Synthetic Load ${c + 1} ${tag}`);
    const members = {} as Record<Role, { userId: string; userEmail: string }>;
    for (const role of ROLES) members[role] = await addMemberToTenant(owner.tenantId, role);
    const clinic = { tenantId: owner.tenantId, ownerId: owner.userId, doctorId: members.doctor.userId, createdBy: members.receptionist.userId };

    const booked: Array<{ visitId: string; rowVersion: number }> = [];
    for (let i = 0; i < cfg.seed.bookedPerClinic; i++) {
      // Spread over the clinic's morning and evening sessions; overbooked, so seeding never collides with a slot.
      const time = `${String(i % 2 ? 17 + (i % 4) : 10 + (i % 3)).padStart(2, "0")}:${String((i * 7) % 60).padStart(2, "0")}`;
      const v = await seedBookedToday(`Synthetic Load Booked ${tag} ${c + 1}-${i + 1}`, time, clinic);
      booked.push({ visitId: v.visitId, rowVersion: 0 });
    }
    const toBill: Array<{ visitId: string; patientId: string }> = [];
    for (let i = 0; i < cfg.seed.toBillPerClinic; i++) {
      const patient = await seedPatient(clinic.tenantId, clinic.ownerId, `Synthetic Load Bill ${tag} ${c + 1}-${i + 1}`);
      const visitId = await seedVisit({
        tenantId: clinic.tenantId,
        patientId: patient.id,
        doctorId: clinic.doctorId,
        createdBy: clinic.createdBy,
        status: "completed",
        signedAt: new Date().toISOString(),
      });
      toBill.push({ visitId, patientId: patient.id });
    }
    const consults: Array<{ visitId: string; draftVersion: number }> = [];
    for (let i = 0; i < cfg.seed.inConsultPerClinic; i++) {
      const patient = await seedPatient(clinic.tenantId, clinic.ownerId, `Synthetic Load Consult ${tag} ${c + 1}-${i + 1}`);
      const visitId = await seedVisit({
        tenantId: clinic.tenantId,
        patientId: patient.id,
        doctorId: clinic.doctorId,
        createdBy: clinic.createdBy,
        status: "in_consultation",
      });
      // The visit's clinical_notes.draft_version (not tests/helpers/consult-draft: it pulls a server-only module).
      const { data: note, error: noteError } = await admin.from("clinical_notes").select("draft_version").eq("visit_id", visitId).single();
      if (noteError || !note) fail(`draft_version read failed (${noteError?.code ?? "no row"})`);
      consults.push({ visitId, draftVersion: note.draft_version });
    }
    // The check-in command compares the visit's row_version (09E-07): read what the seed left.
    const { data: versions, error } = await admin.from("visits").select("id, row_version").in("id", booked.map((b) => b.visitId));
    if (error || !versions || versions.length !== booked.length) fail(`visit versions could not be read (${error?.code ?? "count"})`);
    const versionOf = new Map(versions.map((v) => [v.id, v.row_version]));
    for (const b of booked) b.rowVersion = versionOf.get(b.visitId)!;

    clinics.push({ members, booked, toBill, consults });
  }
  return { clinics, password: seededUserPassword() };
}

async function login(dir: string): Promise<void> {
  const { baseUrl } = await guardedEnv();
  const cfg = JSON.parse(fs.readFileSync(THRESHOLDS, "utf8")) as SeedConfig;
  const actions = resolveActionIds(path.join(ROOT, ".next"));
  const { startRun } = await import("../../tests/setup/teardown");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = await startRun(ROOT);
  // The run lock is held by the parent (k6-run.mjs) for the whole load run, not by this short-lived process.
  fs.writeFileSync(marker.lockFile, String(process.ppid));
  fs.writeFileSync(path.join(dir, "run.json"), `${JSON.stringify(marker)}\n`);

  const tag = Math.random().toString(36).slice(2, 8);
  const world = await seedWorld(cfg, tag);
  const users: WorldUser[] = [];
  for (const [c, clinic] of world.clinics.entries()) {
    for (const role of ROLES) {
      const cookie = await sessionCookies(clinic.members[role].userEmail, world.password);
      if (!(await opensToday(baseUrl, cookie))) fail(`the clinic ${c + 1} ${role} session does not open /today on ${baseUrl}`);
      const pool: WorldUser["pool"] =
        role === "receptionist" ? { booked: clinic.booked, toBill: clinic.toBill } : role === "doctor" ? { consults: clinic.consults } : {};
      users.push({ clinic: c, role, cookie, pool });
    }
  }
  const out: World = { baseUrl, actions, users };
  fs.writeFileSync(path.join(dir, "world.json"), `${JSON.stringify(out)}\n`, { mode: 0o600 });
  console.log(`k6-world: ${world.clinics.length} clinic(s), ${users.length} user(s) signed in; every session opens /today`);
}

async function cleanup(dir: string): Promise<void> {
  await guardedEnv();
  const runFile = path.join(dir, "run.json");
  try {
    if (fs.existsSync(runFile)) {
      const { teardownRun } = await import("../../tests/setup/teardown");
      const marker = JSON.parse(fs.readFileSync(runFile, "utf8")) as { startedAt: string; preexistingFiles: string[]; lockFile: string };
      try {
        const report = await teardownRun(ROOT, marker);
        console.log(`k6-world: removed run data: ${report.tenants} tenant(s), ${report.users} auth user(s)`);
      } finally {
        try {
          if (Number(fs.readFileSync(marker.lockFile, "utf8")) === process.ppid) fs.rmSync(marker.lockFile, { force: true });
        } catch {
          // already gone
        }
      }
    }
  } finally {
    for (const f of ["world.json", "run.json"]) fs.rmSync(path.join(dir, f), { force: true });
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const dir = arg("--dir");
  if (!dir) fail("--dir is required");
  const abs = path.resolve(ROOT, dir);
  if (command === "login") await login(abs);
  else if (command === "cleanup") await cleanup(abs);
  else fail("usage: k6-world.ts login|cleanup --dir <dir>");
}

if (require.main === module) {
  main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
}
