/**
 * V2-13c 13C-03 step 1 (D-6 function-limits spike), LOCAL stack only. Seeds one synthetic clinic (N visits with their patients, M stored
 * files of S bytes), runs the tenant.export job chain step by step through the real handler, and records per step the wall time and the
 * peak RSS growth, then writes `.planning/phases/13C-platform-admin-lifecycle/evidence/export-spike.json` and removes everything.
 *
 *   CLINICOS_LANE_PORT_OFFSET=5000 npx tsx scripts/perf/export-spike.ts --local [--visits 15000] [--files 200] [--file-kb 1024]
 *
 * The D-6 budget per step is 50 s and 256 MB; the 2 GB-per-clinic file volume of the plan is scaled to what a lane stack holds (the
 * files step's cost is per file batch, so 200 files of 1 MB measure one full files step).
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { createTenantExportHandler } from "@/lib/jobs/internal/handlers/tenant-export";
import { getAdminClient } from "../../tests/helpers/supabase-admin";
import { psql } from "../../tests/helpers/sql";
import { loadLocalStackKeys, LOCAL_SUPABASE_API_URL } from "../../tests/setup/test-env";

if (!process.argv.includes("--local")) {
  console.error("usage: export-spike.ts --local [--visits N] [--files M] [--file-kb S]");
  process.exit(2);
}
const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const VISITS = arg("visits", 15000);
const FILES = arg("files", 200);
const FILE_KB = arg("file-kb", 1024);

async function main() {
  // The local stack's own keys (from `supabase status`, never a file) and the lane's loopback URL.
  const root = path.resolve(__dirname, "../..");
  process.env.NEXT_PUBLIC_SUPABASE_URL ??= LOCAL_SUPABASE_API_URL;
  process.env.SUPABASE_URL ??= LOCAL_SUPABASE_API_URL;
  loadLocalStackKeys(root);
  const db = getAdminClient();
  const tenant = psql(`insert into public.tenants (name) values ('Synthetic Export Spike ${Date.now()}') returning id`)[0]!;
  const user = psql(`insert into auth.users (id, email) values (gen_random_uuid(), 'export-spike-${Date.now()}@example.test') returning id`)[0]!;
  try {
    psql(`insert into public.memberships (user_id, tenant_id, role, full_name) values ('${user}', '${tenant}', 'owner', 'Synthetic Spike Owner')`);
    psql(`update public.tenant_subscriptions set status = 'active', current_period_start = now(), current_period_end = now() + interval '30 days',
          access_ends_at = now() + interval '31 days' where tenant_id = '${tenant}'`);
    psql(`insert into public.patients (tenant_id, full_name, phone, created_by)
          select '${tenant}', 'Synthetic Spike Patient ' || g, '+9197' || lpad(g::text, 8, '0'), '${user}' from generate_series(1, ${VISITS}) g`);
    const body = Buffer.alloc(FILE_KB * 1024, 7);
    body.write("%PDF-1.4\n");
    for (let i = 0; i < FILES; i += 1) {
      const { error } = await db.storage.from("clinic-records").upload(`${tenant}/spike/file-${i}.pdf`, body, { contentType: "application/pdf" });
      if (error) throw new Error(error.message);
    }
    const exportId = psql(`insert into public.tenant_exports (tenant_id, trigger) values ('${tenant}', 'owner') returning id`)[0]!;
    const handler = createTenantExportHandler();
    const steps: Array<{ step: number; ms: number; peak_rss_mb: number; rss_growth_mb: number }> = [];
    for (let step = 0; step < 50; step += 1) {
      const status = psql(`select status from public.tenant_exports where id = '${exportId}'`)[0];
      if (status === "ready" || status === "failed") break;
      const base = process.memoryUsage().rss;
      let peak = base;
      const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
      const t0 = Date.now();
      const controller = new AbortController();
      const out = await handler.run(
        { id: "spike", kind: "tenant.export", tenantId: null, payload: { export_id: exportId }, attempts: 1, maxAttempts: 5, leaseToken: "spike", runAt: "" },
        { export_id: exportId },
        { db, signal: controller.signal, now: () => new Date() },
      );
      clearInterval(sampler);
      steps.push({ step, ms: Date.now() - t0, peak_rss_mb: Math.round(peak / 1048576), rss_growth_mb: Math.round((peak - base) / 1048576) });
      if (out.outcome !== "done") throw new Error(`step ${step}: ${JSON.stringify(out)}`);
    }
    const row = psql(`select status || '|' || bytes || '|' || parts::text from public.tenant_exports where id = '${exportId}'`)[0]!;
    const result = {
      generated_at: new Date().toISOString(),
      inputs: { visits_as_patients: VISITS, files: FILES, file_kb: FILE_KB },
      budget: { step_ms: 50000, step_rss_mb: 256 },
      steps,
      export: row,
      within_budget: steps.every((s) => s.ms < 50000 && s.rss_growth_mb < 256),
    };
    const out = path.resolve(__dirname, "../../.planning/phases/13C-platform-admin-lifecycle/evidence/export-spike.json");
    writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    const objects = psql(`select bucket_id || '|' || name from storage.objects where name like '${tenant}/%'`);
    for (const o of objects) {
      const [bucket, name] = o.split("|");
      await db.storage.from(bucket!).remove([name!]);
    }
    psql(`delete from ops.jobs where kind = 'tenant.export' and payload ->> 'export_id' in (select id::text from public.tenant_exports where tenant_id = '${tenant}')`);
    psql(`delete from public.tenants where id = '${tenant}'`);
    psql(`delete from auth.users where id = '${user}'`);
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
