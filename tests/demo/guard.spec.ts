/**
 * CLQ-20: the demo seed's target guard (scripts/demo/guard.ts) and its credentials file (scripts/demo/credentials.ts).
 * Every refusal is checked against an accepted baseline, so each test fails if its one rule is removed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { credentialsPath, derivePassword, passwordsFor, writeCredentials } from "../../scripts/demo/credentials";
import { demoTargetDecision, parseDemoArgs, type DemoArgs, type Env, seedPlan } from "../../scripts/demo/guard";

const DEMO = "demoaaaaaaaaaaaaaaaa";
const STAGING = "stagingbbbbbbbbbbbbb";
const PROD = "productionccccccccccc".slice(0, 20);

const localArgs: DemoArgs = { reset: false, wipeOnly: false, demoProjectRef: null, credentialsFile: null, seed: null, firstRun: false, credentialsOnly: false };
const demoArgs: DemoArgs = { ...localArgs, demoProjectRef: DEMO };
const demoEnv: Env = {
  DEMO_SUPABASE_URL: `https://${DEMO}.supabase.co`,
  DEMO_SECRET_KEY: "sb_secret_synthetic-not-real",
  DEMO_PUBLISHABLE_KEY: "sb_publishable_synthetic-not-real",
  SUPABASE_PROJECT_REF_STAGING: STAGING,
  SUPABASE_PROJECT_REF_PRODUCTION: PROD,
  DEMO_PROJECT_REF: DEMO,
  MESSAGING_PROVIDER: "sink",
  EMAIL_PROVIDER: "disabled",
};

function refused(args: DemoArgs, env: Env, pattern: RegExp): void {
  const d = demoTargetDecision(args, env);
  expect(d.target).toBeNull();
  expect(d.problems.join("\n")).toMatch(pattern);
}

describe("demo guard: local target", () => {
  it("accepts the local stack with no hosted variable", () => {
    expect(demoTargetDecision(localArgs, {})).toEqual({ target: "local", problems: [] });
    expect(demoTargetDecision(localArgs, { NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54821", MESSAGING_PROVIDER: "dev" }).target).toBe("local");
  });

  it.each([
    ["NEXT_PUBLIC_SUPABASE_URL", "https://abcdefghijklmnopqrst.supabase.co"],
    ["SUPABASE_URL", "http://10.0.0.5:54321"],
    ["DEMO_SUPABASE_URL", "https://abcdefghijklmnopqrst.supabase.co"],
  ])("refuses a non-loopback %s without --demo-project-ref", (key, value) => {
    refused(localArgs, { [key]: value }, /not a loopback URL/);
  });

  it.each(["staging", "production", "PRODUCTION", "staging ", "prod", "e2e"])("refuses APP_ENV=%s (allow list)", (appEnv) => {
    refused(localArgs, { APP_ENV: appEnv }, /never runs in a staging or production/);
    refused(demoArgs, { ...demoEnv, APP_ENV: appEnv }, /never runs in a staging or production/);
  });

  it.each(["msg91", "twilio", "gupshup"])("refuses a live messaging provider (%s)", (provider) => {
    refused(localArgs, { MESSAGING_PROVIDER: provider }, /live provider/);
    refused(demoArgs, { ...demoEnv, MESSAGING_PROVIDER: provider }, /live provider/);
  });

  it.each(["ses", "resend"])("refuses a live email provider (%s)", (provider) => {
    refused(localArgs, { EMAIL_PROVIDER: provider }, /EMAIL_PROVIDER/);
    refused(demoArgs, { ...demoEnv, EMAIL_PROVIDER: provider }, /EMAIL_PROVIDER/);
  });

  it("refuses a live Razorpay key and accepts a test one", () => {
    refused(localArgs, { RAZORPAY_KEY_ID: "rzp_live_ABCDEF123456" }, /test-mode key/);
    expect(demoTargetDecision(demoArgs, { ...demoEnv, RAZORPAY_KEY_ID: "rzp_test_ABCDEF123456" }).target).toBe("demo");
    refused(localArgs, { RAZORPAY_KEY_SECRET: "a-secret-value" }, /RAZORPAY_KEY_SECRET is set without a test-mode/);
    expect(demoTargetDecision(localArgs, { APP_ENV: "development" }).target).toBe("local");
  });

  it.each(["MSG91_AUTH_KEY", "TWILIO_AUTH_TOKEN", "GUPSHUP_API_KEY", "RESEND_API_KEY", "SES_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"])("refuses when %s is present", (name) => {
    refused(localArgs, { [name]: "a-real-looking-value" }, new RegExp(name));
    // A placeholder is not a credential.
    expect(demoTargetDecision(localArgs, { [name]: "placeholder-not-real" }).target).toBe("local");
  });
});

describe("demo guard: hosted demo target", () => {
  it("accepts the demo project when every rule holds", () => {
    expect(demoTargetDecision(demoArgs, demoEnv)).toEqual({ target: "demo", problems: [] });
  });

  it("refuses the staging ref and the production ref", () => {
    refused({ ...demoArgs, demoProjectRef: STAGING }, { ...demoEnv, DEMO_PROJECT_REF: STAGING, DEMO_SUPABASE_URL: `https://${STAGING}.supabase.co` }, /STAGING project/);
    refused({ ...demoArgs, demoProjectRef: PROD }, { ...demoEnv, DEMO_PROJECT_REF: PROD, DEMO_SUPABASE_URL: `https://${PROD}.supabase.co` }, /PRODUCTION project/);
  });

  it("refuses a ref that is not the environment's own DEMO_PROJECT_REF", () => {
    refused(demoArgs, { ...demoEnv, DEMO_PROJECT_REF: undefined }, /must equal DEMO_PROJECT_REF/);
    refused(demoArgs, { ...demoEnv, DEMO_PROJECT_REF: "otheraaaaaaaaaaaaaaa" }, /must equal DEMO_PROJECT_REF/);
  });

  it("refuses when the staging or production ref is not given (nothing to compare with)", () => {
    const noStaging = { ...demoEnv, SUPABASE_PROJECT_REF_STAGING: undefined };
    const noProd = { ...demoEnv, SUPABASE_PROJECT_REF_PRODUCTION: undefined };
    refused(demoArgs, noStaging, /SUPABASE_PROJECT_REF_STAGING must be set/);
    refused(demoArgs, noProd, /SUPABASE_PROJECT_REF_PRODUCTION must be set/);
  });

  it.each([
    ["another project", `https://${STAGING}.supabase.co`],
    ["a path", `https://${DEMO}.supabase.co/rest`],
    ["plain http", `http://${DEMO}.supabase.co`],
    ["loopback", "http://127.0.0.1:54321"],
    ["unset", undefined],
  ])("refuses a DEMO_SUPABASE_URL that is %s", (_label, url) => {
    refused(demoArgs, { ...demoEnv, DEMO_SUPABASE_URL: url }, /DEMO_SUPABASE_URL must be exactly/);
  });

  it("refuses a malformed ref, local-stack keys, and a second target in the shell", () => {
    refused({ ...demoArgs, demoProjectRef: "short" }, { ...demoEnv, DEMO_SUPABASE_URL: "https://short.supabase.co" }, /20-character project ref/);
    refused(demoArgs, { ...demoEnv, DEMO_SECRET_KEY: "eyJhbGciOiJIUzI1NiJ9.local" }, /DEMO_SECRET_KEY/);
    refused(demoArgs, { ...demoEnv, DEMO_PUBLISHABLE_KEY: "eyJhbGciOiJIUzI1NiJ9.local" }, /DEMO_PUBLISHABLE_KEY/);
    refused(demoArgs, { ...demoEnv, NEXT_PUBLIC_SUPABASE_URL: `https://${STAGING}.supabase.co` }, /another target/);
  });

  it("refuses a demo run that does not state an offline messaging and email provider", () => {
    refused(demoArgs, { ...demoEnv, MESSAGING_PROVIDER: undefined }, /MESSAGING_PROVIDER must be set to sink or disabled/);
    refused(demoArgs, { ...demoEnv, MESSAGING_PROVIDER: "dev" }, /MESSAGING_PROVIDER must be set to sink or disabled/);
    refused(demoArgs, { ...demoEnv, EMAIL_PROVIDER: undefined }, /EMAIL_PROVIDER must be set to disabled/);
  });
});

describe("demo arguments", () => {
  it("parses the known flags and refuses anything else", () => {
    expect(parseDemoArgs(["--reset", `--demo-project-ref=${DEMO}`, "--seed=x"]).args).toMatchObject({ reset: true, demoProjectRef: DEMO, seed: "x" });
    expect(parseDemoArgs(["--force"]).problems).toEqual(["unknown or malformed argument: --force"]);
    expect(parseDemoArgs(["--demo-project-ref"]).problems).toHaveLength(1);
    expect(parseDemoArgs(["--reset", "--wipe-only"]).problems).toContain("--reset and --wipe-only are exclusive");
    expect(parseDemoArgs(["--credentials-only", "--reset"]).problems).toContain("--credentials-only does not seed or wipe");
    expect(parseDemoArgs(["--first-run"]).args.firstRun).toBe(true);
  });
});

describe("demo credentials file", () => {
  const repo = path.resolve(__dirname, "../..");

  it("is refused inside the repository and placed outside it by default", () => {
    expect(() => credentialsPath("local", path.join(repo, "logins.tsv"), repo)).toThrow(/outside the repository/);
    expect(() => credentialsPath("local", path.join(repo, "tmp", "x.tsv"), repo)).toThrow(/outside the repository/);
    expect(() => credentialsPath("local", repo, repo)).toThrow(/outside the repository/);
    expect(() => credentialsPath("local", path.join(repo, "..logins.tsv"), repo)).toThrow(/outside the repository/);
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "clq20-link-"));
    fs.symlinkSync(repo, path.join(linkDir, "repo"));
    expect(() => credentialsPath("local", path.join(linkDir, "repo", "logins.tsv"), repo)).toThrow(/outside the repository/);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "clq20-home-"));
    expect(credentialsPath("local", null, repo, home)).toBe(path.join(home, ".clinicos-demo", "local-logins.tsv"));
  });

  it("is written with mode 600 in a 700 directory, and passwords are stable with a secret or an existing file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clq20-cred-"));
    const file = path.join(dir, "sub", "local-logins.tsv");
    const first = passwordsFor(file, undefined);
    writeCredentials(file, [...first].map(([email, password]) => ({ email, password, clinic: "c", name: "n", roles: ["doctor"] })));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(passwordsFor(file, undefined)).toEqual(first);
    const secret = "s".repeat(32);
    const derived = passwordsFor(path.join(dir, "none.tsv"), secret);
    expect([...derived.values()].every((p) => p.length >= 20)).toBe(true);
    expect(derived.get("owner@multi.demo.example.test")).toBe(derivePassword(secret, "owner@multi.demo.example.test"));
    expect(() => passwordsFor(file, "short")).toThrow(/at least 32/);
    // An existing directory is never chmod-ed: one others can enter is refused and left as it was.
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), "clq20-shared-"));
    fs.chmodSync(shared, 0o755);
    expect(() => writeCredentials(path.join(shared, "x.tsv"), [])).toThrow(/accessible to other users/);
    expect(fs.statSync(shared).mode & 0o777).toBe(0o755);
  });
});

// Environments plan C4 review (L5): on a GitHub runner the hosted demo is written from main, or by the scheduled reset.
describe("demo guard: the job's git ref on a runner", () => {
  const onRunner = (ref: string, event: string) => ({ ...demoEnv, GITHUB_ACTIONS: "true", GITHUB_REF: ref, GITHUB_EVENT_NAME: event });
  const reset: DemoArgs = { ...demoArgs, reset: true };
  const firstRun: DemoArgs = { ...demoArgs, firstRun: true };

  it("accepts main (dispatched) and the scheduled reset on either default branch", () => {
    expect(demoTargetDecision(reset, onRunner("refs/heads/main", "workflow_dispatch")).target).toBe("demo");
    expect(demoTargetDecision(firstRun, onRunner("refs/heads/main", "workflow_dispatch")).target).toBe("demo");
    for (const ref of ["refs/heads/main", "refs/heads/feature/v2"]) expect(demoTargetDecision(reset, onRunner(ref, "schedule")).target, ref).toBe("demo");
  });

  it("refuses feature/v2 outside the scheduled reset, a first seed from the schedule, and any other branch", () => {
    refused(reset, onRunner("refs/heads/feature/v2", "workflow_dispatch"), /needs GITHUB_REF refs\/heads\/main/);
    for (const ref of ["refs/heads/main", "refs/heads/feature/v2"]) refused(firstRun, onRunner(ref, "schedule"), /a schedule may only reset/);
    refused(reset, onRunner("refs/heads/Main", "workflow_dispatch"), /this job runs from refs\/heads\/Main/);
    refused(reset, onRunner("refs/heads/v2/some-branch", "schedule"), /needs GITHUB_REF/);
  });
});

describe("demo seed: what a run does with what is already there", () => {
  const run = (target: "local" | "demo", flags: Partial<DemoArgs>, clinics: number, logins: number) =>
    seedPlan(target, { reset: false, wipeOnly: false, firstRun: false, ...flags }, { clinics, logins }, "demo x");

  it("a reset that failed half-way can always be repaired: by reset while a clinic is left, else by the first seed", () => {
    for (const [clinics, logins] of [[3, 12], [1, 12], [1, 4], [0, 12], [0, 1], [0, 0]]) {
      const reset = run("demo", { reset: true }, clinics, logins);
      const first = run("demo", { firstRun: true }, clinics, logins);
      expect([reset, first].filter((r) => r.refusal === null), `${clinics} clinic(s), ${logins} login(s)`).toHaveLength(1);
      if (clinics > 0) expect(reset).toEqual({ wipe: true, seed: true, refusal: null });
      else expect(first).toEqual({ wipe: logins > 0, seed: true, refusal: null });
    }
  });

  it("the first seed never deletes a clinic, and nothing seeds a hosted database without demo clinics by accident", () => {
    expect(run("demo", { firstRun: true }, 1, 4).refusal).toContain("already holds demo clinics");
    for (const flags of [{ reset: true }, { wipeOnly: true }, {}]) expect(run("demo", flags, 0, 5).refusal, JSON.stringify(flags)).toContain("needs --first-run");
  });

  it("the local stack keeps its rules", () => {
    expect(run("local", {}, 0, 0)).toEqual({ wipe: false, seed: true, refusal: null });
    expect(run("local", {}, 0, 2).refusal).toContain("run with --reset");
    expect(run("local", { reset: true }, 0, 2)).toEqual({ wipe: true, seed: true, refusal: null });
    expect(run("local", { wipeOnly: true }, 3, 12)).toEqual({ wipe: true, seed: false, refusal: null });
  });
});
