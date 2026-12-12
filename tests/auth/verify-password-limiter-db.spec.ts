/**
 * V2-14 14-03 (lane B5), inherited item 03-13 D L-1: a per-account limiter on current-password guessing. Local stack,
 * real GoTrue sessions; synthetic passwords only, never printed.
 *
 * Someone holding a signed-in session (an unlocked device, a stolen cookie) can guess the account's password through the
 * two server paths that check it:
 *   - re-authentication (`reauthenticateAction({ method: "password" })`, the D-11 step): limited since 11-07 MEDIUM-1,
 *     10 per session and 20 per user per 10 minutes (`auth.reauth.session`, `auth.reauth.user`); verified here again;
 *   - change password (`changePasswordAction` → `changePassword`): the current password goes to GoTrue's `PUT /user`
 *     (hosted "require current password" checks it; the CLI stack cannot turn it on, R-34, so the hosted refusal is
 *     simulated by answering `current_password_invalid` from `updateUser`, everything else is real). SEC-14-020: no
 *     limiter exists on this path; the skipped case is the acceptance test of the fix (routed to the lead).
 */
import { randomUUID } from "node:crypto";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  client: null as unknown,
  jar: new Map<string, string>(),
  scope: {} as object,
}));

vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createClient: async () => state.client };
});

vi.mock("next/headers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/headers")>();
  return {
    ...actual,
    cookies: async () => ({
      get: (name: string) => (state.jar.has(name) ? { name, value: state.jar.get(name)! } : undefined),
      getAll: () => [...state.jar].map(([name, value]) => ({ name, value })),
      has: (name: string) => state.jar.has(name),
      set: (name: string, value: string) => {
        state.jar.set(name, value);
      },
      delete: (name: string) => {
        state.jar.delete(name);
      },
    }),
    headers: async () => state.scope,
  };
});

import { changePassword } from "@/features/auth/service";
import { reauthenticateAction } from "@/features/auth/security-actions";
import { publicEnv } from "@/lib/env";
import { seededUserPassword, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

function request(client: TestDb) {
  state.client = client;
  state.scope = { get: () => null };
  state.jar = new Map();
}

async function signIn(email: string): Promise<TestDb> {
  const client = createSupabaseClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as TestDb;
  const { error } = await client.auth.signInWithPassword({ email, password: seededUserPassword() });
  if (error) throw new Error(`sign-in failed: ${error.status}`);
  return client;
}

/** The real session client, except that GoTrue's `updateUser` answers as hosted does for a wrong current password. */
function hostedCurrentPasswordCheck(client: TestDb): { db: TestDb; updates: () => number } {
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

const GUESSES = 25;

describe("14-03 D L-1: current-password guessing with a signed-in session (local stack)", () => {
  let owner: SeededTenant;

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic Password Limiter ${randomUUID().slice(0, 6)}`);
  }, 60_000);

  it("re-authentication by password: the 11th wrong guess of one session is refused as rate limited", async () => {
    const client = await signIn(owner.userEmail);
    const answers: string[] = [];
    for (let i = 0; i < 11; i++) {
      request(client);
      const result = (await reauthenticateAction({ method: "password", password: `Synthetic-wrong-${i}-pass` })) as { ok: boolean; code?: string };
      answers.push(result.ok ? "ok" : String(result.code));
    }
    expect(answers.slice(0, 10)).toEqual(Array(10).fill("invalid_credentials"));
    expect(answers[10]).toBe("rate_limited");
  }, 60_000);

  it("control: change password reaches GoTrue with the current password and maps its refusal", async () => {
    const { db, updates } = hostedCurrentPasswordCheck(await signIn(owner.userEmail));
    const result = await changePassword(
      { currentPassword: "Synthetic-wrong-current-1", newPassword: "Synthetic-new-pass-L1-a" },
      { db: db as never, checkPwned: async () => "clear" as const },
    );
    expect(result).toMatchObject({ ok: false, code: "current_password_invalid" });
    expect(updates()).toBe(1);
  }, 30_000);

  // SEC-14-020 (Low, Open): fails today: all 25 wrong guesses reach GoTrue (no per-account or per-session limiter on the
  // change-password path). Un-skip with the fix (the shared Postgres limiter before `updateUser`; see 14-B5-NOTES.md).
  it.skip(`SEC-14-020: change password: ${GUESSES} wrong current passwords from one session are cut off by a limiter before GoTrue`, async () => {
    const { db, updates } = hostedCurrentPasswordCheck(await signIn(owner.userEmail));
    const codes: string[] = [];
    for (let i = 0; i < GUESSES; i++) {
      const result = await changePassword(
        { currentPassword: `Synthetic-wrong-current-${i}`, newPassword: "Synthetic-new-pass-L1-b" },
        { db: db as never, checkPwned: async () => "clear" as const },
      );
      codes.push(result.ok ? "ok" : String(result.code));
    }
    expect(codes).not.toContain("ok");
    expect(codes.some((c) => c === "over_request_rate_limit" || c === "rate_limited"), codes.join(",")).toBe(true);
    expect(updates(), "GoTrue was not asked once the limit was reached").toBeLessThanOrEqual(20);
  }, 90_000);
});
