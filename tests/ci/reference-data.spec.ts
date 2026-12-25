/**
 * Environments plan C7: the guarded reference-data loader (`scripts/reference-data.ts`) builds its target from the
 * environment's own ref, refuses another environment's project, a non-secret key, a stray target variable and (on a
 * runner) any branch but main; importing it, or the two seed modules it uses, never reads `.env`. Synthetic refs and
 * keys only; no client is created.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseReferenceArgs, referenceDataTarget } from "@/scripts/reference-data";

const STAGING = "stagingrefaaaaaaaaaa";
const PRODUCTION = "productionrefbbbbbbb";
const DEMO = "demorefccccccccccccc";
const REFS = { SUPABASE_PROJECT_REF_STAGING: STAGING, SUPABASE_PROJECT_REF_PRODUCTION: PRODUCTION, SUPABASE_PROJECT_REF_DEMO: DEMO };
/** Hosted-shaped keys assembled at runtime (no key-shaped literal in the repository). */
const secretKey = (marker: string) => ["sb", "secret", marker].join("_");
const publishableKey = (marker: string) => ["sb", "publishable", marker].join("_");

describe("reference-data loader: the target", () => {
  it.each([
    ["production", PRODUCTION, "PRODUCTION_SECRET_KEY"],
    ["demo", DEMO, "DEMO_SECRET_KEY"],
  ] as const)("accepts %s with its own ref and secret key, building the URL from the ref", (env, ref, keyVar) => {
    const key = secretKey("MARKER-reference-key");
    const r = referenceDataTarget(env, { ...REFS, [keyVar]: key, GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main" });
    expect(r.problems).toEqual([]);
    expect(r.target).toEqual({ environment: env, ref, url: `https://${ref}.supabase.co`, secretKey: key });
  });

  it("refuses when the production ref variable holds the staging or the demo ref", () => {
    for (const [pasted, label] of [[STAGING, "STAGING"], [DEMO, "DEMO"]] as const) {
      const r = referenceDataTarget("production", { ...REFS, SUPABASE_PROJECT_REF_PRODUCTION: pasted, PRODUCTION_SECRET_KEY: secretKey("MARKER") });
      expect(r.target).toBeNull();
      expect(r.problems.join("\n")).toContain(`the target is the ${label} project`);
    }
  });

  it("refuses when the other refs are missing (it cannot check against them)", () => {
    const r = referenceDataTarget("demo", { SUPABASE_PROJECT_REF_DEMO: DEMO, DEMO_SECRET_KEY: secretKey("MARKER") });
    expect(r.problems).toEqual([
      "SUPABASE_PROJECT_REF_STAGING must be set so the demo target can be checked against the staging project",
      "SUPABASE_PROJECT_REF_PRODUCTION must be set so the demo target can be checked against the production project",
    ]);
  });

  it("refuses a missing, publishable or other environment's key name, and a malformed ref", () => {
    expect(referenceDataTarget("production", REFS).problems).toContain("PRODUCTION_SECRET_KEY must be the production project's secret key (sb_secret_...)");
    expect(referenceDataTarget("production", { ...REFS, PRODUCTION_SECRET_KEY: publishableKey("MARKER") }).target).toBeNull();
    // The demo key does not serve a production run.
    expect(referenceDataTarget("production", { ...REFS, DEMO_SECRET_KEY: secretKey("MARKER") }).target).toBeNull();
    expect(referenceDataTarget("production", { ...REFS, SUPABASE_PROJECT_REF_PRODUCTION: "Short", PRODUCTION_SECRET_KEY: secretKey("MARKER") }).problems.join("\n")).toContain(
      "SUPABASE_PROJECT_REF_PRODUCTION must be a 20-character project ref",
    );
  });

  it.each(["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL", "SUPABASE_SECRET_KEY"])("refuses a stray %s in the shell", (name) => {
    const r = referenceDataTarget("demo", { ...REFS, DEMO_SECRET_KEY: secretKey("MARKER"), [name]: "https://elsewhere.example.test" });
    expect(r.problems).toEqual([`${name} is set: unset it (the loader builds its target from SUPABASE_PROJECT_REF_DEMO only)`]);
  });

  it("refuses a runner job from feature/v2 (production and demo load only from main), even on a schedule", () => {
    // The guard's scheduled-demo-reset exception (check or mask only) never covers the loader: it writes.
    for (const event of ["workflow_dispatch", "schedule"]) {
      const r = referenceDataTarget("demo", { ...REFS, DEMO_SECRET_KEY: secretKey("MARKER"), GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/feature/v2", GITHUB_EVENT_NAME: event });
      expect(r.problems, event).toContain("demo jobs run from refs/heads/main only (this job runs from refs/heads/feature/v2)");
    }
    // On main too: once main is the default branch a schedule runs there, and the loader is still started by hand only.
    const scheduled = referenceDataTarget("demo", { ...REFS, DEMO_SECRET_KEY: secretKey("MARKER"), GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "schedule" });
    expect(scheduled.problems).toContain("demo jobs are started by hand, never by a schedule");
    const prod = referenceDataTarget("production", { ...REFS, PRODUCTION_SECRET_KEY: secretKey("MARKER"), GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/feature/v2", GITHUB_EVENT_NAME: "schedule" });
    expect(prod.problems).toContain("production jobs run from refs/heads/main only (this job runs from refs/heads/feature/v2)");
  });

  it("takes exactly --env production or --env demo (never staging)", () => {
    expect(parseReferenceArgs(["--env", "production"])).toBe("production");
    expect(parseReferenceArgs(["--env", "demo"])).toBe("demo");
    for (const bad of [[], ["--env", "staging"], ["--env"], ["--env", "demo", "--x"], ["production"]]) expect(parseReferenceArgs(bad)).toBeNull();
  });
});

describe("reference-data loader: no .env", () => {
  afterEach(() => vi.restoreAllMocks());

  it("importing the loader and both seed modules reads no .env file and creates no client", async () => {
    vi.resetModules();
    const loadEnvFile = vi.spyOn(process, "loadEnvFile").mockImplementation(() => undefined);
    const before = process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    try {
      await import("@/scripts/seed-cdci");
      await import("@/scripts/seed-opd-diagnoses");
      await import("@/scripts/reference-data");
      expect(loadEnvFile).not.toHaveBeenCalled();
    } finally {
      if (before !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = before;
    }
  });
});
