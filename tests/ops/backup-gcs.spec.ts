/**
 * Environments plan C9 (FT-02; PO decision D6 2026-12-21: production backups in Google Cloud Storage asia-south1, in a
 * separate GCP project, made by a Cloud Run job, never on a GitHub runner).
 *
 *   1. ops/backup/backup.sh: production must use the GCS target, the GCS target is production's only, and its
 *      configuration needs no S3 key; the failed-run drill still exits 64 before any tool call.
 *   2. ops/backup/gcs-upload.mjs against a local HTTP stand-in: create-only upload (ifGenerationMatch=0) streamed with
 *      the exact length and the metadata-server token; an existing object (412), a wrong stored MD5 or a missing token
 *      fail the run; bad arguments are refused before any request.
 *   3. ops/backup/production/setup.sh with a recording fake gcloud: least privilege (no project-wide role; the job may
 *      only create objects in the bucket and read its three secrets; the scheduler may only start the job), everything
 *      in asia-south1, secret values only over stdin, the job pinned by image digest, the twice-daily IST schedule,
 *      and both alert policies wired to the e-mail channel.
 *   4. The image's pins equal ops/bin/pins.env, and its build context admits only the files it copies.
 *
 * Synthetic values only; no network beyond 127.0.0.1; no Google Cloud call.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { METADATA_TOKEN_URL, OBJECT_KEY, parseArgs, runUpload, uploadUrl, verifyObject } from "@/ops/backup/gcs-upload.mjs";

const ROOT = path.resolve(__dirname, "../..");
const BACKUP = path.join(ROOT, "ops/backup/backup.sh");
const SETUP = path.join(ROOT, "ops/backup/production/setup.sh");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backup-gcs-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const recipient = () => "age1" + Array.from(randomBytes(58), (b) => BECH32[b % 32]).join("");
const PASSWORD = `Pw${randomBytes(12).toString("hex")}`;
const S3_SECRET = randomBytes(16).toString("hex");

// ---------------------------------------------------------------------------------------------------------------------
describe("backup.sh with BACKUP_TARGET=gcs (production)", () => {
  const STUBS = path.join(tmp, "stubs");
  const CALLS = path.join(tmp, "calls.log");
  fs.mkdirSync(STUBS);
  for (const tool of ["docker", "npx", "aws", "psql", "pg_dump", "age", "curl", "node", "supabase", "gcloud"]) {
    fs.writeFileSync(path.join(STUBS, tool), `#!/bin/sh\necho "${tool} $*" >> "${CALLS}"\nexit 0\n`, { mode: 0o755 });
  }
  const PRODUCTION = (): Record<string, string> => ({
    BACKUP_ENV: "production",
    BACKUP_TARGET: "gcs",
    BACKUP_GCS_BUCKET: "clinicos-backup-synthetic-prod-backups",
    DB_URL: "postgresql://postgres.syntheticprodrefaaaa@aws-0-ap-south-1.pooler.supabase.com:5432/postgres?sslmode=require",
    PGPASSWORD: PASSWORD,
    BACKUP_AGE_RECIPIENTS: `${recipient()},${recipient()}`,
    BACKUP_S3_PREFIX: "production/",
    STORAGE_S3_ENDPOINT: "https://syntheticprodrefaaaa.storage.supabase.co/storage/v1/s3",
    STORAGE_S3_REGION: "ap-south-1",
    STORAGE_S3_KEY_ID: "synthetic-key-id",
    STORAGE_S3_SECRET: S3_SECRET,
    OPS_NATIVE_TOOLS: "1",
  });
  function run(env: Record<string, string>, args = ["--check-config"]) {
    fs.rmSync(CALLS, { force: true });
    const r = spawnSync("bash", [BACKUP, ...args], { env: { NODE_ENV: "test", PATH: `${STUBS}:/usr/bin:/bin`, HOME: tmp, ...env }, encoding: "utf8" });
    const output = `${r.stdout}${r.stderr}`;
    expect(output).not.toContain(PASSWORD);
    expect(output).not.toContain(S3_SECRET);
    expect(output).not.toMatch(/postgres(ql)?:\/\//);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls: fs.existsSync(CALLS) ? fs.readFileSync(CALLS, "utf8").trim() : "" };
  }

  it("accepts the production GCS configuration without any S3 target key, calling no tool", () => {
    const r = run(PRODUCTION());
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("backup: configuration ok (env=production, recipients=2, prefix=production/, target=gcs)\n");
    expect(r.calls).toBe("");
  });

  it("refuses production to any other target (D6) and the GCS target for any other environment", () => {
    const s3 = { ...PRODUCTION(), BACKUP_TARGET: "s3", BACKUP_S3_BUCKET: "b-bucket", BACKUP_S3_ENDPOINT: "https://x.r2.cloudflarestorage.com", BACKUP_S3_ACCESS_KEY_ID: "k", BACKUP_S3_SECRET_ACCESS_KEY: "s" };
    expect(run(s3).stderr).toContain("BACKUP_TARGET must be gcs when BACKUP_ENV=production (decision D6: Google Cloud Storage asia-south1)");
    const defaulted = PRODUCTION();
    delete defaulted.BACKUP_TARGET;
    expect(run(defaulted).status).toBe(2);
    expect(run({ ...PRODUCTION(), BACKUP_ENV: "staging" }).stderr).toContain("BACKUP_TARGET=gcs is for BACKUP_ENV=production only");
    expect(run({ ...PRODUCTION(), BACKUP_TARGET: "azure" }).stderr).toContain("BACKUP_TARGET must be s3 or gcs");
  });

  it("refuses a missing or malformed bucket, a loopback database and a missing Storage key, by name", () => {
    const noBucket = PRODUCTION();
    delete noBucket.BACKUP_GCS_BUCKET;
    expect(run(noBucket).stderr).toContain("BACKUP_GCS_BUCKET is not set");
    expect(run({ ...PRODUCTION(), BACKUP_GCS_BUCKET: "Bad.Bucket" }).stderr).toContain("BACKUP_GCS_BUCKET is not a valid bucket name");
    expect(run({ ...PRODUCTION(), DB_URL: "postgresql://postgres@127.0.0.1:54322/postgres" }).stderr).toContain(
      "DB_URL must not point at a loopback host when BACKUP_ENV=production",
    );
    const noKey = PRODUCTION();
    delete noKey.STORAGE_S3_SECRET;
    expect(run(noKey).stderr).toContain("STORAGE_S3_SECRET is not set");
  });

  it("FORCE_FAIL=1 (the Cloud Run failed-run drill) exits 64 before any connection or tool call", () => {
    const r = run({ ...PRODUCTION(), FORCE_FAIL: "1" }, []);
    expect(r.status).toBe(64);
    expect(r.stdout).toMatch(/backup\.failed error_code=forced_failure env=production/);
    expect(r.calls).toBe("");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("gcs-upload.mjs", () => {
  const KEY = "production/2026-12-22T020000Z.tar.age";
  const BUCKET = "clinicos-backup-synthetic-prod-backups";
  const TOKEN = `ya29.${randomBytes(24).toString("hex")}`;
  const archive = path.join(tmp, "archive.tar.age");
  const body = Buffer.concat([Buffer.from("age-encryption.org/v1\n"), randomBytes(200_000)]);
  fs.writeFileSync(archive, body);
  const md5 = createHash("md5").update(body).digest("base64");
  const tokenFetch = (async () => ({ ok: true, status: 200, json: async () => ({ access_token: TOKEN }) })) as unknown as typeof fetch;

  type Seen = { method?: string; url?: string; auth?: string; length?: string; bytes?: Buffer };
  async function withServer(reply: (seen: Seen) => [number, unknown], fn: (base: string, seen: Seen) => Promise<void>) {
    const seen: Seen = {};
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        Object.assign(seen, { method: req.method, url: req.url, auth: req.headers.authorization, length: req.headers["content-length"], bytes: Buffer.concat(chunks) });
        const [status, json] = reply(seen);
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }
  const argv = ["--bucket", BUCKET, "--key", KEY, "--file", archive];
  const stored = (over: Record<string, unknown> = {}) => ({ bucket: BUCKET, name: KEY, size: String(body.length), md5Hash: md5, ...over });

  it("streams a create-only upload with the exact length and the service account's token, then verifies size and MD5", async () => {
    await withServer(() => [200, stored()], async (base, seen) => {
      const r = await runUpload({ argv, fetchImpl: tokenFetch, uploadBase: base });
      expect(r).toEqual({ exitCode: 0, line: `gcs-upload: ok key=${KEY} bytes=${body.length} md5=verified` });
      expect(seen.method).toBe("POST");
      const url = new URL(seen.url!, base);
      expect(url.pathname).toBe(`/upload/storage/v1/b/${BUCKET}/o`);
      expect(Object.fromEntries(url.searchParams)).toEqual({ uploadType: "media", ifGenerationMatch: "0", name: KEY });
      expect(seen.auth).toBe(`Bearer ${TOKEN}`);
      expect(seen.length).toBe(String(body.length));
      expect(seen.bytes!.equals(body)).toBe(true);
      expect(r.line).not.toContain(TOKEN);
    });
  });

  it("asks the metadata server's documented token path (service-accounts, plural) with the Metadata-Flavor header", async () => {
    // A fake metadata server that answers only Google's documented path and header, like Cloud Run's does (404 otherwise).
    const asked: { path?: string; flavor?: string } = {};
    const meta = http.createServer((req, res) => {
      Object.assign(asked, { path: req.url, flavor: req.headers["metadata-flavor"] });
      const okPath = req.url === "/computeMetadata/v1/instance/service-accounts/default/token";
      if (!okPath || req.headers["metadata-flavor"] !== "Google") return void res.writeHead(404).end("Not Found");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: TOKEN, expires_in: 3599 }));
    });
    await new Promise<void>((r) => meta.listen(0, "127.0.0.1", r));
    try {
      const metaBase = `http://127.0.0.1:${(meta.address() as AddressInfo).port}`;
      await withServer(() => [200, stored()], async (base, seen) => {
        const r = await runUpload({ argv, tokenUrl: metaBase + new URL(METADATA_TOKEN_URL).pathname, uploadBase: base });
        expect(asked).toEqual({ path: "/computeMetadata/v1/instance/service-accounts/default/token", flavor: "Google" });
        expect(r.exitCode).toBe(0);
        expect(seen.auth).toBe(`Bearer ${TOKEN}`);
      });
    } finally {
      await new Promise((r) => meta.close(r));
    }
  });

  it("an existing object (412) is never replaced and fails the run", async () => {
    await withServer(() => [412, { error: { message: "conditionNotMet" } }], async (base) => {
      expect(await runUpload({ argv, fetchImpl: tokenFetch, uploadBase: base })).toEqual({
        exitCode: 1,
        line: "gcs-upload: refused: an object with this key already exists (never replaced)",
      });
    });
  });

  it("a stored MD5 or size that differs, or an HTTP error, fails the run without echoing the token", async () => {
    await withServer(() => [200, stored({ md5Hash: "AAAAAAAAAAAAAAAAAAAAAA==" })], async (base) => {
      const r = await runUpload({ argv, fetchImpl: tokenFetch, uploadBase: base });
      expect(r.exitCode).toBe(1);
      expect(r.line).toBe("gcs-upload: verification failed: the stored MD5 differs from the local file");
    });
    await withServer(() => [403, { error: { message: `denied for ${TOKEN}` } }], async (base) => {
      const r = await runUpload({ argv, fetchImpl: tokenFetch, uploadBase: base });
      expect(r.exitCode).toBe(1);
      expect(r.line).toContain("HTTP 403");
      expect(r.line).not.toContain(TOKEN);
    });
  });

  it("no token from the metadata server fails before any upload", async () => {
    const noToken = (async () => ({ ok: false, status: 404, json: async () => ({}) })) as unknown as typeof fetch;
    await withServer(() => [200, stored()], async (base, seen) => {
      const r = await runUpload({ argv, fetchImpl: noToken, uploadBase: base });
      expect(r.exitCode).toBe(1);
      expect(r.line).toContain("metadata server answered 404");
      expect(seen.method).toBeUndefined();
    });
  });

  it("refuses bad arguments before any request (exit 2)", async () => {
    for (const bad of [
      [],
      ["--bucket", "Bad.Bucket", "--key", KEY, "--file", archive],
      ["--bucket", BUCKET, "--key", "production/../x.tar.age", "--file", archive],
      ["--bucket", BUCKET, "--key", "patients/2026-12-22T020000Z.tar", "--file", archive],
      ["--bucket", BUCKET, "--key", KEY],
      ["--bucket", BUCKET, "--key", KEY, "--file", path.join(tmp, "missing")],
    ]) {
      expect((await runUpload({ argv: bad, fetchImpl: tokenFetch })).exitCode).toBe(2);
    }
    expect(parseArgs(argv)).toEqual({ ok: true, bucket: BUCKET, key: KEY, file: archive });
    expect(OBJECT_KEY.test(KEY)).toBe(true);
    expect(uploadUrl(BUCKET, KEY)).toBe(
      `https://storage.googleapis.com/upload/storage/v1/b/${BUCKET}/o?uploadType=media&ifGenerationMatch=0&name=production%2F2026-12-22T020000Z.tar.age`,
    );
    expect(verifyObject(stored({ bucket: "other", name: "x" }), { bucket: BUCKET, key: KEY, md5, size: body.length })).toEqual([
      "the response names another bucket",
      "the response names another object",
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("setup.sh (the PO's gcloud steps) with a recording fake gcloud", () => {
  const BIN = path.join(tmp, "fake-gcloud-bin");
  const LOG = path.join(tmp, "gcloud.jsonl");
  const STDIN_LOG = path.join(tmp, "gcloud-stdin.log");
  const FILES = path.join(tmp, "gcloud-files");
  fs.mkdirSync(BIN);
  fs.mkdirSync(FILES);
  const DIGEST = `sha256:${"d".repeat(64)}`;
  fs.writeFileSync(
    path.join(BIN, "gcloud"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(a) + "\\n");
const has = (...w) => w.every((x) => a.includes(x));
for (const flag of ["--env-vars-file", "--policy-from-file"]) {
  const i = a.indexOf(flag);
  if (i > -1) fs.copyFileSync(a[i + 1], path.join(${JSON.stringify(FILES)}, flag.slice(2) + "-" + fs.readdirSync(${JSON.stringify(FILES)}).length));
}
if (a.includes("--data-file=-")) fs.appendFileSync(${JSON.stringify(STDIN_LOG)}, fs.readFileSync(0, "utf8") + "\\n");
if (a.includes("describe") && has("artifacts", "docker", "images")) { console.log(${JSON.stringify(DIGEST)}); process.exit(0); }
if (a.includes("describe")) process.exit(1); // nothing exists yet: every create path runs
if (has("monitoring", "channels", "create")) { console.log("projects/clinicos-backup-synth/notificationChannels/123"); process.exit(0); }
process.exit(0);
`,
    { mode: 0o755 },
  );
  for (const tool of ["docker"]) fs.writeFileSync(path.join(BIN, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(BIN, "git"), `#!/bin/sh\ncase "$*" in *status*) exit 0 ;; *rev-parse*) echo ${"a".repeat(40)} ;; esac\n`, { mode: 0o755 });

  const BASE = {
    PATH: `${BIN}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: tmp,
    PROJECT_ID: "clinicos-backup-synth",
    ALERT_EMAIL: "ops@clinic.example.test",
    SUPABASE_PROJECT_REF_PRODUCTION: "productionrefbbbbbbb",
    SUPABASE_PROJECT_REF_STAGING: "stagingrefaaaaaaaaaa",
    SUPABASE_PROJECT_REF_DEMO: "demorefccccccccccccc",
    STORAGE_S3_REGION: "ap-south-1",
    BACKUP_AGE_RECIPIENTS: `${recipient()},${recipient()}`,
  };
  const DB_URL = `postgresql://postgres.productionrefbbbbbbb:${PASSWORD}@aws-0-ap-south-1.pooler.supabase.com:5432/postgres`;
  function setup(step: string, env: Record<string, string> = {}, input = "") {
    fs.rmSync(LOG, { force: true });
    fs.rmSync(STDIN_LOG, { force: true });
    for (const f of fs.readdirSync(FILES)) fs.rmSync(path.join(FILES, f));
    const r = spawnSync("bash", [SETUP, step], { env: { NODE_ENV: "test", ...BASE, ...env }, input, encoding: "utf8" });
    const calls: string[][] = fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { ...r, calls };
  }
  const flag = (call: string[], name: string) => call[call.indexOf(name) + 1];

  it("grants no project-wide role: the job may only create objects in the bucket and read its three secrets; the scheduler may only start the job", () => {
    const all = [
      ...setup("bucket").calls,
      ...setup("accounts").calls,
      ...setup("secrets", {}, `${DB_URL}\nsynthetic-key-id\n${S3_SECRET}\n`).calls,
      ...setup("deploy").calls,
      ...setup("schedule").calls,
    ];
    expect(all.some((c) => c.includes("projects") && c.includes("add-iam-policy-binding"))).toBe(false);
    const grants = all
      .filter((c) => c.includes("add-iam-policy-binding"))
      .map((c) => `${c.slice(c.indexOf("--quiet") + 1, c.indexOf("add-iam-policy-binding") + 2).join(" ")} ${flag(c, "--member")} ${flag(c, "--role")}`);
    const job = "serviceAccount:clinicos-backup-job@clinicos-backup-synth.iam.gserviceaccount.com";
    const sched = "serviceAccount:clinicos-backup-scheduler@clinicos-backup-synth.iam.gserviceaccount.com";
    expect(grants.sort()).toEqual(
      [
        `storage buckets add-iam-policy-binding gs://clinicos-backup-synth-prod-backups ${job} roles/storage.objectCreator`,
        `secrets add-iam-policy-binding clinicos-prod-backup-db-url ${job} roles/secretmanager.secretAccessor`,
        `secrets add-iam-policy-binding clinicos-prod-storage-s3-key-id ${job} roles/secretmanager.secretAccessor`,
        `secrets add-iam-policy-binding clinicos-prod-storage-s3-secret ${job} roles/secretmanager.secretAccessor`,
        `run jobs add-iam-policy-binding clinicos-backup ${sched} roles/run.jobsExecutor`,
      ].sort(),
    );
    // Every located resource is in Mumbai.
    for (const c of all) for (const f of ["--location", "--region", "--locations"]) if (c.includes(f)) expect(flag(c, f)).toBe("asia-south1");
    // Every call is scoped to the backup project.
    for (const c of all) expect(c.slice(0, 2)).toEqual(["--project", "clinicos-backup-synth"]);
  });

  it("the bucket: Mumbai, uniform access, public access prevention, 30-day retention, delete at 31 days", () => {
    const { calls, status } = setup("bucket");
    expect(status).toBe(0);
    const create = calls.find((c) => c.includes("create"))!;
    expect(create).toEqual(expect.arrayContaining(["gs://clinicos-backup-synth-prod-backups", "--uniform-bucket-level-access", "--public-access-prevention"]));
    const update = calls.find((c) => c.includes("update"))!;
    expect(flag(update, "--retention-period")).toBe("30d");
    expect(JSON.parse(fs.readFileSync(flag(update, "--lifecycle-file"), "utf8"))).toEqual({ rule: [{ action: { type: "Delete" }, condition: { age: 31 } }] });
  });

  it("secret values go over stdin only, stored in asia-south1 only; a transaction-pooler URL is refused before anything is stored", () => {
    const r = setup("secrets", {}, `${DB_URL}\nsynthetic-key-id\n${S3_SECRET}\n`);
    expect(r.status).toBe(0);
    const argv = JSON.stringify(r.calls);
    expect(argv).not.toContain(PASSWORD);
    expect(argv).not.toContain(S3_SECRET);
    expect(`${r.stdout}${r.stderr}`).not.toContain(PASSWORD);
    expect(fs.readFileSync(STDIN_LOG, "utf8").split("\n").filter(Boolean)).toEqual([DB_URL, "synthetic-key-id", S3_SECRET]);
    for (const c of r.calls.filter((c) => c.includes("secrets") && c.includes("create"))) {
      expect(flag(c, "--replication-policy")).toBe("user-managed");
    }
    const tx = setup("secrets", {}, `${DB_URL.replace(":5432/", ":6543/")}\n`);
    expect(tx.status).toBe(2);
    expect(tx.stderr).toContain("Session pooler URL");
    expect(`${tx.stdout}${tx.stderr}`).not.toContain(PASSWORD);
    expect(fs.existsSync(STDIN_LOG)).toBe(false);
  });

  it("deploy pins the image by digest, mounts the three secrets by name and writes only plain values to the env file", () => {
    const r = setup("deploy");
    expect(r.status).toBe(0);
    const deploy = r.calls.find((c) => c.includes("deploy"))!;
    expect(flag(deploy, "--image")).toBe(`asia-south1-docker.pkg.dev/clinicos-backup-synth/clinicos-backup/backup@${DIGEST}`);
    expect(flag(deploy, "--service-account")).toBe("clinicos-backup-job@clinicos-backup-synth.iam.gserviceaccount.com");
    expect(flag(deploy, "--set-secrets")).toBe(
      "PRODUCTION_BACKUP_DB_URL=clinicos-prod-backup-db-url:latest,STORAGE_S3_KEY_ID=clinicos-prod-storage-s3-key-id:latest,STORAGE_S3_SECRET=clinicos-prod-storage-s3-secret:latest",
    );
    const envFile = fs.readFileSync(path.join(FILES, fs.readdirSync(FILES).find((f) => f.startsWith("env-vars-file"))!), "utf8");
    expect(envFile.split("\n").filter(Boolean).map((l) => l.split(":")[0])).toEqual([
      "BACKUP_GCS_BUCKET",
      "BACKUP_AGE_RECIPIENTS",
      "STORAGE_S3_REGION",
      "SUPABASE_PROJECT_REF_PRODUCTION",
      "SUPABASE_PROJECT_REF_STAGING",
      "SUPABASE_PROJECT_REF_DEMO",
    ]);
    expect(envFile).not.toMatch(/AGE-SECRET-KEY|postgres|secret/i);
  });

  it("deploy refuses a private age key, one recipient, or a missing ref, before any call", () => {
    const priv = ["AGE", "SECRET", "KEY", "1" + "Q".repeat(58)].join("-");
    const cases: Record<string, string>[] = [{ BACKUP_AGE_RECIPIENTS: `${recipient()},${priv}` }, { BACKUP_AGE_RECIPIENTS: recipient() }, { SUPABASE_PROJECT_REF_DEMO: "" }];
    for (const env of cases) {
      const r = setup("deploy", env);
      expect(r.status).toBe(2);
      expect(r.calls).toEqual([]);
      expect(r.stderr).not.toContain(priv);
    }
  });

  it("schedule: 02:00 and 14:00 Asia/Kolkata, the v2 jobs:run endpoint, the scheduler's own account", () => {
    const create = setup("schedule").calls.find((c) => c.includes("scheduler") && c.includes("http"))!;
    expect(create.slice(3, 6)).toEqual(["scheduler", "jobs", "create"]);
    expect(flag(create, "--schedule")).toBe("0 2,14 * * *");
    expect(flag(create, "--time-zone")).toBe("Asia/Kolkata");
    expect(flag(create, "--uri")).toBe("https://run.googleapis.com/v2/projects/clinicos-backup-synth/locations/asia-south1/jobs/clinicos-backup:run");
    expect(flag(create, "--oauth-service-account-email")).toBe("clinicos-backup-scheduler@clinicos-backup-synth.iam.gserviceaccount.com");
  });

  it("alerts: one e-mail channel and two policies (failed run; no success in 14 h) on this job", () => {
    const r = setup("alerts");
    expect(r.status).toBe(0);
    const policies = fs.readdirSync(FILES).filter((f) => f.startsWith("policy")).map((f) => JSON.parse(fs.readFileSync(path.join(FILES, f), "utf8")));
    expect(policies).toHaveLength(2);
    for (const p of policies) {
      expect(p.notificationChannels).toEqual(["projects/clinicos-backup-synth/notificationChannels/123"]);
      expect(JSON.stringify(p)).not.toContain("__");
      const cond = p.conditions[0].conditionThreshold ?? p.conditions[0].conditionAbsent;
      expect(cond.filter).toContain('resource.labels.job_name = "clinicos-backup"');
      expect(cond.filter).toContain('metric.type = "run.googleapis.com/job/completed_execution_count"');
    }
    expect(policies.map((p) => p.conditions[0].conditionAbsent?.duration ?? p.conditions[0].conditionThreshold.filter.match(/result = "(\w+)"/)[1]).sort()).toEqual([
      "50400s",
      "failed",
    ]);
    expect(setup("alerts", { ALERT_EMAIL: "not-an-address" }).status).toBe(2);
  });

  it("refuses another region, a bad project id and an unknown step, before any call", () => {
    for (const [step, env] of [
      ["bucket", { REGION: "us-central1" }],
      ["bucket", { PROJECT_ID: "Bad Project" }],
      ["destroy", {}],
    ] as const) {
      const r = setup(step, env);
      expect(r.status).toBe(2);
      expect(r.calls).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the production backup image", () => {
  const pins = Object.fromEntries(
    fs
      .readFileSync(path.join(ROOT, "ops/bin/pins.env"), "utf8")
      .split("\n")
      .filter((l) => /^[A-Z0-9_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  const dockerfile = fs.readFileSync(path.join(ROOT, "ops/backup/production/Dockerfile"), "utf8");

  it("uses exactly the pinned images, frontend and release digests of ops/bin/pins.env", () => {
    expect(dockerfile.split("\n")[0]).toBe(`# syntax=${pins.DOCKERFILE_FRONTEND}`);
    const froms = [...dockerfile.matchAll(/^FROM --platform=linux\/amd64 (\S+)/gm)].map((m) => m[1]);
    expect(froms).toEqual([pins.NODE_IMAGE, pins.AWS_CLI_IMAGE, pins.POSTGRES_IMAGE]);
    for (const image of froms) expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(dockerfile).toContain(
      `ADD --checksum=sha256:${pins.AGE_SHA256_LINUX_AMD64} \\\n    https://github.com/FiloSottile/age/releases/download/v${pins.AGE_VERSION}/age-v${pins.AGE_VERSION}-linux-amd64.tar.gz`,
    );
    expect(dockerfile).toContain(
      `ADD --checksum=sha256:${pins.SUPABASE_CLI_SHA256_LINUX_AMD64} \\\n    https://github.com/supabase/cli/releases/download/v${pins.SUPABASE_CLI_VERSION}/supabase_linux_amd64.tar.gz`,
    );
    expect(dockerfile).toMatch(/^USER 10001:10001$/m);
  });

  it("its build context admits exactly the files it copies (never a .env or any other file of the checkout)", () => {
    const allowed = fs
      .readFileSync(path.join(ROOT, "ops/backup/production/Dockerfile.dockerignore"), "utf8")
      .split("\n")
      .filter((l) => l && !l.startsWith("#"));
    expect(allowed[0]).toBe("*");
    const copied = [...dockerfile.matchAll(/^COPY (?!--from)(.+) \S+\/$/gm)].flatMap((m) => m[1].split(" "));
    expect(allowed.slice(1).map((l) => l.replace(/^!/, "")).sort()).toEqual(copied.sort());
    for (const f of copied) expect(fs.existsSync(path.join(ROOT, f))).toBe(true);
  });
});
