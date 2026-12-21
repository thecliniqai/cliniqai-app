/**
 * Guarded reference-data loader (environments plan C7; PO decision 2026-12-21). Loads the shared reference data a new
 * hosted project needs and the migrations do not carry: the CDCI medicine catalogue (`scripts/seed-cdci.ts`) and the OPD
 * diagnosis list (`scripts/seed-opd-diagnoses.ts`). No patient or clinic data; both loads are idempotent (the catalogue
 * upserts on its ids, the diagnoses skip a table that already has rows).
 *
 * Runs only as the `reference-data` task of `production.yml` / `demo.yml` (reviewed Environment, from main):
 *
 *   npx tsx scripts/reference-data.ts --env production|demo
 *
 * It never reads `.env` (and neither module it imports does on import). The target is checked before any client is
 * created ({@link referenceDataTarget}):
 *   - the project is `SUPABASE_PROJECT_REF_<ENV>` (20-character ref) and its API URL is built from it
 *     (`https://<ref>.supabase.co`), never taken from a free-form variable;
 *   - `SUPABASE_PROJECT_REF_STAGING` and the other hosted ref are set and differ from it (the generalised target guard,
 *     C3), so a pasted ref of another environment is refused;
 *   - the key is `<ENV>_SECRET_KEY` and has the hosted secret-key shape (`sb_secret_...`);
 *   - no `NEXT_PUBLIC_SUPABASE_URL` / `SUPABASE_URL` / `SUPABASE_SECRET_KEY` in the shell (they would name another target);
 *   - on a GitHub runner the job runs from `refs/heads/main`.
 * It prints counts and the project ref only, never a key.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/db/types";
import { REF_VARS, targetProblems } from "./staging/target-guard.mjs";

export const REFERENCE_ENVIRONMENTS = ["production", "demo"] as const;
export type ReferenceEnvironment = (typeof REFERENCE_ENVIRONMENTS)[number];
const SECRET_KEY_PREFIX = "sb_secret_";
/** Names that would point a Supabase client somewhere else; refused in the loader's shell. */
export const STRAY_TARGET_NAMES = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL", "SUPABASE_SECRET_KEY"] as const;

export interface ReferenceTarget {
  environment: ReferenceEnvironment;
  ref: string;
  url: string;
  secretKey: string;
}

export function parseReferenceArgs(argv: string[]): ReferenceEnvironment | null {
  if (argv.length !== 2 || argv[0] !== "--env") return null;
  return (REFERENCE_ENVIRONMENTS as readonly string[]).includes(argv[1]) ? (argv[1] as ReferenceEnvironment) : null;
}

/** The checked target, or the problems (names and rules only; never a value). */
export function referenceDataTarget(
  environment: ReferenceEnvironment,
  vars: Record<string, string | undefined>,
): { target: ReferenceTarget | null; problems: string[] } {
  const refVar = REF_VARS[environment];
  const ref = vars[refVar] ?? "";
  const urlVar = "REFERENCE_DATA_API_URL";
  const url = `https://${ref}.supabase.co`;
  // write: the loader writes, so the scheduled-demo-reset branch exception of the guard never applies to it.
  const problems = targetProblems({ environment, urlVar, vars: { ...vars, [urlVar]: url }, kind: "api", write: true });
  const keyVar = `${environment.toUpperCase()}_SECRET_KEY`;
  const secretKey = vars[keyVar] ?? "";
  if (!secretKey.startsWith(SECRET_KEY_PREFIX)) problems.push(`${keyVar} must be the ${environment} project's secret key (${SECRET_KEY_PREFIX}...)`);
  for (const name of STRAY_TARGET_NAMES) {
    if ((vars[name] ?? "") !== "") problems.push(`${name} is set: unset it (the loader builds its target from ${refVar} only)`);
  }
  return problems.length ? { target: null, problems } : { target: { environment, ref, url, secretKey }, problems: [] };
}

/** Loads both reference sets through `client`. Exported for the local-stack test; the CLI passes the hosted client. */
export async function loadReferenceData(client: SupabaseClient<Database>): Promise<void> {
  const { seedCdci } = await import("./seed-cdci");
  const { seedOpdDiagnoses } = await import("./seed-opd-diagnoses");
  await seedCdci(client as unknown as Parameters<typeof seedCdci>[0]);
  await seedOpdDiagnoses(client);
}

async function main(): Promise<number> {
  const environment = parseReferenceArgs(process.argv.slice(2));
  if (!environment) {
    console.error("usage: npx tsx scripts/reference-data.ts --env production|demo");
    return 2;
  }
  const { target, problems } = referenceDataTarget(environment, process.env);
  if (!target) {
    for (const p of problems) console.error(`reference-data: REFUSED: ${p}`);
    return 1;
  }
  console.log(`reference-data: loading the medicine catalogue and OPD diagnoses into the ${environment} project ${target.ref}`);
  const client = createClient<Database>(target.url, target.secretKey, { auth: { autoRefreshToken: false, persistSession: false } });
  await loadReferenceData(client);
  console.log("reference-data: done");
  return 0;
}

if (typeof require !== "undefined" && require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(`reference-data: failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
