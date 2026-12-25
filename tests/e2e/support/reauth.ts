/**
 * V2-11 11-07: a device of a run user whose password sign-in is older than the D-11 window (10 minutes), so a D-11 action asks for
 * the re-auth dialog every time, however long the lane has run. The device signs in through the login UI (its OWN session: the
 * shared storage state of the setup project is never touched, and the password re-entry ends only this device's old session),
 * then that session's amr is moved 11 minutes back in the local database and its access token is marked expired, so the proxy
 * refreshes it on the next navigation and the new token carries the old amr. Local stack only (psql into the loopback container).
 */
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect } from "../fixtures";
import { psql } from "../../helpers/sql";
import { guardedContext, uiSignIn, type JourneyUser } from "./password-journeys";

const AUTH_COOKIE = /^sb-[a-z0-9-]+-auth-token(?:\.(\d+))?$/;
const CHUNK = 3180;

interface StoredSession {
  access_token: string;
  expires_at: number;
}

async function readSession(context: BrowserContext): Promise<{ base: string; template: Awaited<ReturnType<BrowserContext["cookies"]>>[number]; session: StoredSession }> {
  const cookies = (await context.cookies()).filter((c) => AUTH_COOKIE.test(c.name) && !c.name.includes("code-verifier"));
  expect(cookies.length, "an auth cookie").toBeGreaterThan(0);
  const ordered = cookies.sort((a, b) => Number(AUTH_COOKIE.exec(a.name)?.[1] ?? 0) - Number(AUTH_COOKIE.exec(b.name)?.[1] ?? 0));
  const raw = ordered.map((c) => c.value).join("");
  const json = raw.startsWith("base64-") ? Buffer.from(raw.slice(7), "base64url").toString("utf8") : decodeURIComponent(raw);
  return { base: ordered[0]!.name.replace(/\.\d+$/, ""), template: ordered[0]!, session: JSON.parse(json) as StoredSession };
}

/** Seconds until the access token in the context's auth cookie expires. */
export async function accessTokenSecondsLeft(context: BrowserContext): Promise<number> {
  return (await readSession(context)).session.expires_at - Date.now() / 1000;
}

async function writeSession(context: BrowserContext, base: string, template: Awaited<ReturnType<BrowserContext["cookies"]>>[number], session: StoredSession): Promise<void> {
  const encoded = `base64-${Buffer.from(JSON.stringify(session), "utf8").toString("base64url")}`;
  await context.clearCookies({ name: AUTH_COOKIE });
  const parts = encoded.length <= CHUNK ? [encoded] : Array.from({ length: Math.ceil(encoded.length / CHUNK) }, (_, i) => encoded.slice(i * CHUNK, (i + 1) * CHUNK));
  await context.addCookies(
    parts.map((value, i) => ({
      name: parts.length === 1 ? base : `${base}.${i}`,
      value,
      domain: template.domain,
      path: template.path,
      expires: template.expires,
      httpOnly: template.httpOnly,
      secure: template.secure,
      sameSite: template.sameSite,
    })),
  );
}

/** The device's session id (from its access token's claims). */
export async function deviceSessionId(context: BrowserContext): Promise<string> {
  const { session } = await readSession(context);
  const payload = JSON.parse(Buffer.from(session.access_token.split(".")[1]!, "base64url").toString("utf8")) as { session_id?: string };
  expect(payload.session_id, "the token names its session").toMatch(/^[0-9a-f-]{36}$/);
  return payload.session_id!;
}

/**
 * Moves the device's session's amr `minutes` back in the local database and marks its access token expired, so the next navigation
 * refreshes it and the new token carries the old amr (V2-11 11-07b: also used again after a re-auth, to make the device stale once more).
 */
export async function ageDevice(context: BrowserContext, minutes: number): Promise<void> {
  const sessionId = await deviceSessionId(context);
  psql(`update auth.mfa_amr_claims set updated_at = now() - interval '${minutes} minutes' where session_id = '${sessionId}'`);
  const { base, template, session } = await readSession(context);
  await writeSession(context, base, template, { ...session, expires_at: Math.floor(Date.now() / 1000) - 120 });
}

/** A fresh device of `user` whose session's password proof is 11 minutes old (the next D-11 action opens the re-auth dialog). */
export async function staleDevice(browser: Browser, user: JourneyUser): Promise<{ context: BrowserContext; page: Page; blocked: string[] }> {
  const device = await guardedContext(browser);
  await uiSignIn(device.page, user);
  // V2-13b forward-fix (CI 46584058891, two Pixel 7 retries): sign-in ends with router.replace + router.refresh, so /today may still be
  // loading when the URL matches. A live app page would then see the aged session below and refresh or sign out on its own, racing the
  // spec's next navigation (page.goto ERR_ABORTED; a re-auth dialog that never settles). Let it settle and leave it first: the spec's
  // own navigation is the only thing that touches the aged session.
  await device.page.waitForLoadState("networkidle");
  await device.page.goto("about:blank");
  await ageDevice(device.context, 11);
  return device;
}

/** The re-auth dialog must be open (the server refused the action for want of recent authentication); proves the password and waits for it to close. */
export async function completePasswordReauth(page: Page, password: string): Promise<void> {
  const dialog = page.locator("[data-reauth-dialog]");
  await expect(dialog, "the D-11 action asked for the password again").toBeVisible({ timeout: 20_000 });
  await expect(dialog).toContainText("This change needs your password again.");
  await dialog.locator("#reauth-password").fill(password);
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
}
