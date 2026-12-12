/**
 * V2-14 SEC-14-020 (inherited 03-13 D L-1): change password spends the re-authentication buckets (`auth.reauth.session` 10,
 * `auth.reauth.user` 20 per 10 minutes) before GoTrue. Local stack, real sessions; GoTrue's `updateUser` answers as hosted
 * does for a wrong current password (the CLI stack cannot require it, R-34). Synthetic passwords only, never printed.
 * Fails-without: before the fix all 11 attempts reached `updateUser` (lane notes 14-B4).
 */
import { randomUUID } from "node:crypto";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it } from "vitest";
import { changePassword } from "@/features/auth/service";
import { publicEnv } from "@/lib/env";
import type { TestDb } from "../helpers/db";
import { seededUserPassword, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

async function signIn(email: string): Promise<TestDb> {
  const client = createSupabaseClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as TestDb;
  const { error } = await client.auth.signInWithPassword({ email, password: seededUserPassword() });
  if (error) throw new Error(`sign-in failed: ${error.status}`);
  return client;
}

/** The session client with `updateUser` answering `current_password_invalid` (counted). */
function wrongCurrentPassword(client: TestDb): { db: TestDb; updates: () => number } {
  let updates = 0;
  const auth = new Proxy(client.auth, {
    get(target, prop, receiver) {
      if (prop === "updateUser") {
        return async () => {
          updates++;
          return { data: { user: null }, error: { name: "AuthApiError", status: 400, code: "current_password_invalid", message: "synthetic" } };
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  const db = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "auth") return auth;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db, updates: () => updates };
}

/** The result's code (`ok` for a success). */
const attempt = async (db: TestDb, i: number): Promise<string> => {
  const r = await changePassword(
    { currentPassword: `Synthetic-wrong-current-${i}`, newPassword: "Synthetic-new-pass-SEC14-020" },
    { db: db as never, checkPwned: async () => "clear" as const },
  );
  return r.ok ? "ok" : String(r.code);
};

describe("SEC-14-020: change password is limited per session and per user", () => {
  let owner: SeededTenant;

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic Change Password Limit ${randomUUID().slice(0, 6)}`);
  }, 60_000);

  it("the 11th attempt of one session is over_request_rate_limit and never reaches GoTrue; the user bucket stops the account at 20", async () => {
    const first = wrongCurrentPassword(await signIn(owner.userEmail));
    const codes: string[] = [];
    for (let i = 0; i < 11; i++) codes.push(await attempt(first.db, i));
    expect(codes.slice(0, 10)).toEqual(Array(10).fill("current_password_invalid"));
    expect(codes[10]).toBe("over_request_rate_limit");
    expect(first.updates()).toBe(10);

    // A second session has its own session bucket; the user bucket (20) is shared: 10 more reach GoTrue (the refused 11th attempt
    // above spent no user hit), then a third, fresh session of the account is refused on its first attempt.
    const second = wrongCurrentPassword(await signIn(owner.userEmail));
    for (let i = 0; i < 10; i++) expect(await attempt(second.db, 100 + i)).toBe("current_password_invalid");
    const third = wrongCurrentPassword(await signIn(owner.userEmail));
    expect(await attempt(third.db, 200)).toBe("over_request_rate_limit");
    expect(first.updates() + second.updates() + third.updates()).toBe(20);
  }, 90_000);
});
