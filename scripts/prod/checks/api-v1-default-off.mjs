/**
 * Readiness check `api-v1-default-off` (V2-15 15-01; roadmap §17.1 C50 as amended by errata X2): the voice-bot API is allowed in
 * production but OFF by default at every layer: the env switch (API_V1_ENABLED unset = false), the platform switch
 * (platform_settings.api_v1_enabled, default false) and each clinic's own switch (tenant_api_settings.api_enabled). A clinic
 * switched on in production needs the vendor DPA first (PO action 15).
 */
import { fail, info, localPsql, pass, syntheticProductionEnv } from "./lib.mjs";

const check = {
  id: "api-v1-default-off",
  title: "/api/v1 off by default (env, platform and per-clinic switches)",
  proves: ["api-v1 (off by default; on only per clinic)"],
  async local(ctx) {
    const env = { ...syntheticProductionEnv() };
    delete env.API_V1_ENABLED;
    if (ctx.envLib.parseEnv(env).API_V1_ENABLED !== false) return fail("API_V1_ENABLED unset does not parse as false in production");
    const [[platformOn, platformDefault, clinicsOn]] = localPsql(
      "select (select api_v1_enabled from public.platform_settings where id)::text, " +
        "(select column_default from information_schema.columns where table_schema = 'public' and table_name = 'platform_settings' and column_name = 'api_v1_enabled'), " +
        "(select count(*) from public.tenant_api_settings where api_enabled)::text",
      ctx.root,
    );
    if (platformDefault !== "false") return fail(`platform_settings.api_v1_enabled default is ${platformDefault}, not false`);
    if (platformOn !== "false") return fail("platform_settings.api_v1_enabled is on in this database");
    return pass(`env switch false when unset; platform switch false (default false); clinics switched on: ${clinicsOn}`);
  },
  pasted(ctx) {
    const v = ctx.verify;
    if (!v) return fail("verify.txt not pasted");
    if (v.api_v1_enabled === undefined) return fail("verify.txt has no api_v1_enabled line");
    const clinics = Number(v.api_v1_clinics_enabled ?? NaN);
    if (v.api_v1_enabled === "false") return pass("platform switch off on production");
    if (Number.isFinite(clinics) && clinics > 0) return info(`platform switch on, ${clinics} clinic(s) on: the vendor DPA (PO action 15) must be recorded`);
    return info("platform switch on, no clinic on");
  },
};

export default check;
