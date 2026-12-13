/**
 * V2-15 15-04 (FT-02 production; 13C-P3; V2-13c D-5): ops/backup/production/run-backup.sh, the CodeBuild entry point.
 * Runs the real wrapper in a temp copy of its tree with stubs for backup.sh, ops/bin/psql-restricted.sh and the AWS
 * CLI (no database, no AWS). Proves: configuration refusals before anything runs; the request poll dumps only when a
 * request is pending; requests are listed BEFORE the dump and reported ok (through the fixed report SQL, quoted psql
 * variables) only after an uploaded archive; a failed backup reports nothing (requests stay pending for the next run);
 * the task role's temporary credentials reach backup.sh (static keys refused) and are never printed; the
 * ArchivesUploaded metric is published per uploaded archive.
 */
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { renderPinned } from "../../ops/backup/production/stack.mjs";

const ROOT = path.resolve(__dirname, "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backup-prod-run-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const TREE = path.join(tmp, "tree");
const STUBS = path.join(tmp, "stubs");
const LOG = path.join(tmp, "calls.log");
const PENDING = path.join(tmp, "pending.txt");
const KEY = "production/2026-12-13T020000Z.tar.age";
const SECRET = `sk${randomBytes(12).toString("hex")}`;
const TOKEN = `tok${randomBytes(16).toString("hex")}`;
const DB_PASSWORD = `pw${randomBytes(8).toString("hex")}`;

fs.mkdirSync(path.join(TREE, "ops/backup/production"), { recursive: true });
fs.mkdirSync(path.join(TREE, "ops/bin"), { recursive: true });
fs.mkdirSync(STUBS);
for (const f of ["run-backup.sh", "requests-pending.sql", "requests-report.sql"]) {
  fs.copyFileSync(path.join(ROOT, "ops/backup/production", f), path.join(TREE, "ops/backup/production", f));
}
const WRAPPER = path.join(TREE, "ops/backup/production/run-backup.sh");

// V2-15 review R-1: synthetic pins (what render.mjs bakes into the buildspec from the PO's values).
const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const recipient = () => "age1" + Array.from(randomBytes(58), (b) => BECH32[b % 32]).join("");
const REF = "abcdefghijklmnopqrst";
const ACCOUNT = "123456789012";
const RECIPIENTS = `${recipient()},${recipient()}`;
const PINS_FILE = path.join(TREE, "ops/backup/production/pinned.env");
fs.writeFileSync(PINS_FILE, renderPinned({ projectRef: REF, accountId: ACCOUNT, recipients: RECIPIENTS }));

// backup.sh stub: records which credentials it received (names only) and exits with STUB_BACKUP_RC.
fs.writeFileSync(
  path.join(TREE, "ops/backup/backup.sh"),
  `#!/usr/bin/env bash
echo "backup.sh key_id=\${BACKUP_S3_ACCESS_KEY_ID:+set} secret=\${BACKUP_S3_SECRET_ACCESS_KEY:+set} token=\${BACKUP_S3_SESSION_TOKEN:+set} requireauth=\${PGREQUIREAUTH:-}" >> "${LOG}"
echo "2026-12-13T02:00:00Z backup.start env=$BACKUP_ENV recipients=2"
if [[ "\${STUB_BACKUP_RC:-0}" == "0" || "\${STUB_BACKUP_RC:-0}" == "3" ]]; then echo "2026-12-13T02:05:00Z backup.uploaded key=\${STUB_KEY:-${KEY}}"; fi
exit "\${STUB_BACKUP_RC:-0}"
`,
  { mode: 0o755 },
);
// psql-restricted.sh stub: the pending list from a file; the report records its psql variables.
fs.writeFileSync(
  path.join(TREE, "ops/bin/psql-restricted.sh"),
  `#!/usr/bin/env bash
args="$*"
if [[ "$args" == *requests-pending.sql* ]]; then echo "psql pending requireauth=\${PGREQUIREAUTH:-}" >> "${LOG}"; cat "${PENDING}"; exit "\${STUB_PENDING_RC:-0}"; fi
if [[ "$args" == *requests-report.sql* ]]; then
  for a in "$@"; do case "$a" in request_id=*|note=*) printf 'psql report %s\\n' "$a" >> "${LOG}" ;; esac; done
  exit "\${STUB_REPORT_RC:-0}"
fi
echo "psql other $args" >> "${LOG}"; exit 1
`,
  { mode: 0o755 },
);
// aws stub: role credentials and the metric.
fs.writeFileSync(
  path.join(STUBS, "aws"),
  `#!/usr/bin/env bash
if [[ "$1 $2" == "configure export-credentials" ]]; then
  echo "aws export-credentials" >> "${LOG}"
  if [[ -n "\${STUB_NO_TOKEN:-}" ]]; then printf '{"Version":1,"AccessKeyId":"ASIASYNTHETIC","SecretAccessKey":"${SECRET}"}'; exit 0; fi
  printf '{"Version":1,"AccessKeyId":"ASIASYNTHETIC","SecretAccessKey":"${SECRET}","SessionToken":"${TOKEN}","Expiration":"2026-12-13T03:00:00Z"}'; exit 0
fi
if [[ "$1 $2" == "cloudwatch put-metric-data" ]]; then echo "aws metric $*" >> "${LOG}"; exit "\${STUB_METRIC_RC:-0}"; fi
echo "aws other $*" >> "${LOG}"; exit 1
`,
  { mode: 0o755 },
);

const BASE = (): Record<string, string> => ({
  BACKUP_ENV: "production",
  BACKUP_TRIGGER: "requests",
  DB_URL: `postgresql://postgres.${REF}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`,
  PGPASSWORD: DB_PASSWORD,
  BACKUP_S3_BUCKET: `clinicos-production-backup-${ACCOUNT}`,
  BACKUP_S3_ENDPOINT: "https://s3.ap-south-1.amazonaws.com",
  BACKUP_S3_PREFIX: "production/",
  BACKUP_S3_REGION: "ap-south-1",
  BACKUP_S3_CHECKSUM: "when_supported",
  BACKUP_AGE_RECIPIENTS: RECIPIENTS,
  STORAGE_S3_ENDPOINT: `https://${REF}.storage.supabase.co/storage/v1/s3`,
});

function run(env: Record<string, string>) {
  const r = spawnSync("bash", [WRAPPER], {
    env: { NODE_ENV: "test", PATH: `${STUBS}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmp, ...env },
    encoding: "utf8",
  });
  const calls = fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean) : [];
  return { status: r.status, out: r.stdout + r.stderr, calls };
}

beforeEach(() => {
  fs.rmSync(LOG, { force: true });
  fs.writeFileSync(PENDING, "");
});

describe("configuration refusals (exit 2, nothing called)", () => {
  it.each([
    [{ BACKUP_ENV: "staging" }, "BACKUP_ENV must be production"],
    [{ BACKUP_TRIGGER: "" }, "BACKUP_TRIGGER must be schedule or requests"],
    [{ BACKUP_TRIGGER: "manual" }, "BACKUP_TRIGGER must be schedule or requests"],
    [{ DB_URL: "" }, "DB_URL is not set"],
    [{ BACKUP_S3_ACCESS_KEY_ID: "AKIASYNTHETICSTATIC0" }, "BACKUP_S3_ACCESS_KEY_ID is set"],
    [{ BACKUP_S3_SECRET_ACCESS_KEY: "static" }, "BACKUP_S3_SECRET_ACCESS_KEY is set"],
  ])("%j", (override, message) => {
    const r = run({ ...BASE(), ...override });
    expect(r.status).toBe(2);
    expect(r.out).toContain(message);
    expect(r.calls).toEqual([]);
  });
});

describe("pinned destination and source (V2-15 review R-1): an environment override is refused before any call", () => {
  it.each([
    [{ BACKUP_S3_BUCKET: "attacker-bucket" }, "BACKUP_S3_BUCKET differs from the pinned bucket"],
    [{ BACKUP_S3_ENDPOINT: "https://s3.attacker.example.invalid" }, "BACKUP_S3_ENDPOINT differs from the pinned endpoint"],
    [{ BACKUP_S3_PREFIX: "other/" }, "BACKUP_S3_PREFIX must be production/"],
    [{ BACKUP_S3_REGION: "us-east-1" }, "BACKUP_S3_REGION must be ap-south-1"],
    [{ BACKUP_S3_CHECKSUM: "when_required" }, "BACKUP_S3_CHECKSUM must be when_supported"],
    [{ BACKUP_AGE_RECIPIENTS: `${recipient()},${recipient()}` }, "BACKUP_AGE_RECIPIENTS differs from the pinned recipients"],
    [{ DB_URL: "postgresql://postgres@db.example.invalid:5432/postgres" }, "DB_URL is not the pinned project"],
    [{ DB_URL: "postgresql://postgres.zyxwvutsrqponmlkjihg@aws-0-ap-south-1.pooler.supabase.com:5432/postgres" }, "DB_URL is not the pinned project"],
    [{ DB_URL: `postgresql://postgres@db.${REF}.supabase.co.attacker.invalid:5432/postgres` }, "DB_URL is not the pinned project"],
    [{ DB_URL: `postgresql://postgres.${REF}@pooler.supabase.com.attacker.invalid:5432/postgres` }, "DB_URL is not the pinned project"],
    [{ STORAGE_S3_ENDPOINT: "https://attacker.example.invalid/storage/v1/s3" }, "STORAGE_S3_ENDPOINT is not https://<pinned ref>.storage.supabase.co"],
    [{ DB_URL: "mysql://x" }, "not a URL of the expected scheme"],
  ])("%j", (override, message) => {
    const r = run({ ...BASE(), ...override });
    expect(r.status).toBe(2);
    expect(r.out).toContain(message);
    expect(r.calls).toEqual([]);
  });

  it("accepts the direct host db.<ref>.supabase.co as user postgres", () => {
    const r = run({ ...BASE(), DB_URL: `postgresql://postgres@db.${REF}.supabase.co:5432/postgres` });
    expect(r.status).toBe(0);
  });

  it("refuses a placeholder render (no real pins) and a missing pins file", () => {
    const real = fs.readFileSync(PINS_FILE, "utf8");
    try {
      fs.writeFileSync(PINS_FILE, real.replace(/^PINNED_PROJECT_REF=.*$/m, "PINNED_PROJECT_REF=REPLACE-WITH-PRODUCTION-PROJECT-REF"));
      const r = run(BASE());
      expect(r.status).toBe(2);
      expect(r.out).toContain("pinned.env has no production project ref");
      fs.rmSync(PINS_FILE);
      const m = run(BASE());
      expect(m.status).toBe(2);
      expect(m.out).toContain("pinned.env is missing");
      expect(m.calls).toEqual([]);
    } finally {
      fs.writeFileSync(PINS_FILE, real);
    }
  });
});

describe("on-demand requests", () => {
  it("the request poll with nothing pending exits 0 without credentials, a dump or a metric", () => {
    const r = run(BASE());
    expect(r.status).toBe(0);
    expect(r.out).toContain("backup.requests trigger=requests pending=0");
    expect(r.calls).toEqual([`psql pending requireauth=scram-sha-256`]);
  });

  it("lists pending requests before the dump, then reports each ok with the archive key after the upload", () => {
    const ids = [randomUUID(), randomUUID()];
    fs.writeFileSync(PENDING, ids.join("\n") + "\n");
    const r = run(BASE());
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      `psql pending requireauth=scram-sha-256`,
      "aws export-credentials",
      "backup.sh key_id=set secret=set token=set requireauth=scram-sha-256",
      "aws metric cloudwatch put-metric-data --namespace clinicOS/Backup --metric-name ArchivesUploaded --dimensions Environment=production --value 1 --unit Count",
      `psql report request_id=${ids[0]}`,
      `psql report note=dump ${KEY}`,
      `psql report request_id=${ids[1]}`,
      `psql report note=dump ${KEY}`,
    ]);
    expect(r.out).toContain(`backup.requests reported=2 key=${KEY}`);
  });

  it("the scheduled run dumps even with nothing pending and reports nothing", () => {
    const r = run({ ...BASE(), BACKUP_TRIGGER: "schedule" });
    expect(r.status).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("backup.sh"))).toHaveLength(1);
    expect(r.calls.filter((c) => c.startsWith("psql report"))).toEqual([]);
    expect(r.calls.filter((c) => c.startsWith("aws metric"))).toHaveLength(1);
  });

  it("a failed backup reports nothing and publishes no metric (requests stay pending; the build fails)", () => {
    fs.writeFileSync(PENDING, `${randomUUID()}\n`);
    const r = run({ ...BASE(), STUB_BACKUP_RC: "1" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("backup.requests not_reported=1 (left pending; the next run retries them)");
    expect(r.calls.filter((c) => c.startsWith("psql report") || c.startsWith("aws metric"))).toEqual([]);
  });

  it("exit 3 (uploaded, job runner stale) still reports the requests and keeps exit 3", () => {
    const id = randomUUID();
    fs.writeFileSync(PENDING, `${id}\n`);
    const r = run({ ...BASE(), STUB_BACKUP_RC: "3" });
    expect(r.status).toBe(3);
    expect(r.calls).toContain(`psql report request_id=${id}`);
  });

  it("a backup that exits 0 without a well-formed uploaded key reports nothing and fails", () => {
    fs.writeFileSync(PENDING, `${randomUUID()}\n`);
    const r = run({ ...BASE(), STUB_KEY: "production/../../evil.tar.age" });
    expect(r.status).toBe(1);
    expect(r.calls.filter((c) => c.startsWith("psql report"))).toEqual([]);
  });

  it("refuses a pending id that is not a uuid before any dump", () => {
    fs.writeFileSync(PENDING, `${randomUUID()}\n'); drop table x; --\n`);
    const r = run(BASE());
    expect(r.status).toBe(1);
    expect(r.out).toContain("backup.requests failed step=pending_invalid_id");
    expect(r.calls).toEqual([`psql pending requireauth=scram-sha-256`]);
  });

  it("an unreadable pending list fails before any dump", () => {
    const r = run({ ...BASE(), STUB_PENDING_RC: "3" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("step=pending_list");
    expect(r.calls).toEqual([`psql pending requireauth=scram-sha-256`]);
  });

  it("a failed report fails the build (the request stays pending and the next run reports it)", () => {
    fs.writeFileSync(PENDING, `${randomUUID()}\n`);
    const r = run({ ...BASE(), STUB_REPORT_RC: "3" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("step=report");
  });

  it("a failed metric publish still reports, then fails the build", () => {
    const id = randomUUID();
    fs.writeFileSync(PENDING, `${id}\n`);
    const r = run({ ...BASE(), STUB_METRIC_RC: "1" });
    expect(r.status).toBe(1);
    expect(r.calls).toContain(`psql report request_id=${id}`);
    expect(r.out).toContain("backup.metric failed");
  });
});

describe("task-role credentials", () => {
  it("refuses credentials without a session token before the dump", () => {
    fs.writeFileSync(PENDING, `${randomUUID()}\n`);
    const r = run({ ...BASE(), STUB_NO_TOKEN: "1" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("step=credentials");
    expect(r.calls.filter((c) => c.startsWith("backup.sh"))).toEqual([]);
  });

  it("never prints the secret, the session token or the database password", () => {
    fs.writeFileSync(PENDING, `${randomUUID()}\n`);
    const r = run(BASE());
    expect(r.status).toBe(0);
    for (const s of [SECRET, TOKEN, DB_PASSWORD]) expect(r.out).not.toContain(s);
  });
});
