/**
 * Signup verify gate against the real limiter (local stack): `signupVerifyGate` on a signed-out (anon) client, as the
 * `/signup` server action runs it, allows 5 code checks per address per 15 minutes and answers the 6th as `limited`; another
 * address keeps its own budget. Synthetic addresses only.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { signupVerifyGate } from "@/features/auth/signup";

function anon() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

describe("signupVerifyGate (real limiter, signed out)", () => {
  it("5 checks pass for a fresh address, the 6th is limited; another address is unaffected", async () => {
    const db = anon();
    const email = `gate-${randomBytes(6).toString("hex")}@example.test`;
    for (let i = 1; i <= 5; i++) expect(await signupVerifyGate(email, { db }), `check ${i}`).toEqual({ ok: true });
    expect(await signupVerifyGate(email, { db })).toMatchObject({ ok: false, reason: "limited" });
    expect(await signupVerifyGate(email.toUpperCase(), { db })).toMatchObject({ ok: false, reason: "limited" });
    expect(await signupVerifyGate(`other-${email}`, { db })).toEqual({ ok: true });
  });
});
