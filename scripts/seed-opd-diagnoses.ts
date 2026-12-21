import fs from "fs";
import path from "path";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/db/types";

/**
 * OPD diagnosis list seed. Importing this module has no side effect (environments plan C7): no `.env` is read and no
 * client is created; the caller passes the admin client. `scripts/reference-data.ts` is the guarded path for the hosted
 * demo and production projects; the legacy direct run below (`npm run seed:diagnoses`) is unchanged.
 */
export async function seedOpdDiagnoses(
  supabase: SupabaseClient<Database>,
  filePath = path.resolve(process.cwd(), "supabase/seed-data/terminology/diagnoses.json"),
) {

  if (!fs.existsSync(filePath)) {
    throw new Error(`Diagnoses file not found at: ${filePath}`);
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const diagnoses = JSON.parse(raw);

  // Check if records already exist
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { count: existingCount, error: countErr } = await (supabase as any)
    .from("opd_diagnoses")
    .select("id", { count: "exact", head: true });

  if (countErr) {
    throw new Error(`Failed to check opd_diagnoses count: ${countErr.message}`);
  }

  if (existingCount && existingCount > 0) {
    console.log(`✓ opd_diagnoses already contains ${existingCount} records. Skipping seed.`);
    return;
  }

  const BATCH_SIZE = 500;
  let count = 0;

  for (let i = 0; i < diagnoses.length; i += BATCH_SIZE) {
    const chunk = diagnoses.slice(i, i + BATCH_SIZE);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from("opd_diagnoses").insert(chunk);

    if (error) {
      throw new Error(`Failed to seed opd_diagnoses chunk at offset ${i}: ${error.message}`);
    }
    count += chunk.length;
  }

  console.log(`✓ Seeded ${count} OPD diagnoses into public.opd_diagnoses`);
}

if (typeof require !== "undefined" && require.main === module) {
  // Legacy direct run (`npm run seed:diagnoses`, which passes --env-file=.env itself): loads `.env` only here.
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(path.resolve(process.cwd(), ".env"));
    } catch {
      // Ignore error
    }
  }
  import("../tests/helpers/supabase-admin")
    .then(({ getAdminClient }) => seedOpdDiagnoses(getAdminClient() as unknown as SupabaseClient<Database>))
    .catch((err) => {
      console.error("Diagnosis seed failed:", err);
      process.exit(1);
    });
}
