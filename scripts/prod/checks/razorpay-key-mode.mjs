/**
 * Readiness check `razorpay-key-mode` (V2-15 15-01): the production deployment runs a LIVE Razorpay key. Locally the env
 * schema's refusal of rzp_test_ in production is proved by `env-schema`; on production the mode comes from the pasted
 * /api/ready body (`providers.razorpay` = live | test | off, added by lane C2; never the key). `off` is acceptable only with
 * the comp fallback chosen in writing (razorpay-live.md §7).
 */
import { fail, info, pass, razorpayKeyMode, syntheticProductionEnv } from "./lib.mjs";

const check = {
  id: "razorpay-key-mode",
  title: "Razorpay key mode is live in production",
  proves: ["razorpay-live (live mode)"],
  async local(ctx) {
    const env = syntheticProductionEnv();
    const parsed = ctx.envLib.parseEnv(env);
    // Locally only the guard is provable; the live mode itself is a production fact (--pasted).
    return razorpayKeyMode(parsed.RAZORPAY_KEY_ID) === "live"
      ? info("guard only: a production profile parses with a live key and refuses rzp_test_ (env-schema); the mode is checked on --pasted")
      : fail("the synthetic production profile did not keep its live key");
  },
  pasted(ctx) {
    if (!ctx.ready) return fail("ready.json not pasted");
    const mode = ctx.ready.providers?.razorpay ?? ctx.ready.providers?.billing;
    if (mode === "live") return pass("/api/ready reports the live key mode");
    if (mode === "off") return info("no Razorpay key on production: only valid with the comp fallback chosen in writing");
    if (mode === undefined) return fail("/api/ready does not report providers.razorpay (lane C2 field)");
    return fail(`/api/ready reports key mode ${String(mode)}`);
  },
};

export default check;
