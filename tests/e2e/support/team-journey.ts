/**
 * V2-11 11-03: the staff invitation journey's steps (J-A2, journey 2): invite from the Team page, one pass of the jobs runner (the `email.invite` job
 * mints the token and sends through the e2e server's Mailpit sender), the link read from Mailpit, and the invitee's set-password on `/join`.
 * Synthetic addresses only (`@example.test`); the token is never printed.
 */
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect } from "../fixtures";
import { mintRunnerToken } from "@/lib/jobs/auth";
import { LOCAL_MAILPIT_API_URL } from "../../setup/test-env";
import { E2E_JOBS_RUNNER_SECRET } from "./app-env";

export type InviteRole = "doctor" | "nurse" | "receptionist" | "admin";

const ROLE_NAME: Record<InviteRole, string> = { admin: "Admin", doctor: "Doctor", nurse: "Nurse", receptionist: "Receptionist" };

/** Ticks the given roles in the invite sheet's (or the role editor's) "Roles" checkbox group (CLQ-19). */
export async function chooseRoles(scope: Locator, roles: readonly InviteRole[]): Promise<void> {
  const group = scope.getByRole("group", { name: /^Roles/ });
  for (const role of roles) await group.getByRole("checkbox", { name: ROLE_NAME[role], exact: true }).check();
}

/** Opens the Invite sheet on the Team page and sends an invitation for one or more roles (CLQ-19); waits for the confirmation toast. */
export async function inviteFromTeam(page: Page, email: string, roles: InviteRole | readonly InviteRole[]): Promise<void> {
  await page.getByRole("button", { name: "Invite staff" }).click();
  const sheet = page.locator("[data-invite-sheet]");
  await expect(sheet).toBeVisible();
  await sheet.getByLabel(/^Email/).fill(email);
  await chooseRoles(sheet, typeof roles === "string" ? [roles] : roles);
  await sheet.getByRole("button", { name: "Send invitation" }).click();
  await expect(page.getByText(`Invitation created for ${email}.`)).toBeVisible();
  await expect(page.locator("[data-invitation-row]").filter({ hasText: email })).toBeVisible();
}

/** One manual pass of `/api/jobs/run` (the e2e server's synthetic runner secret). */
export async function runJobsOnce(request: APIRequestContext): Promise<void> {
  const ran = await request.post("/api/jobs/run", {
    headers: { authorization: `Bearer ${mintRunnerToken(E2E_JOBS_RUNNER_SECRET)}` },
    data: { source: "manual" },
  });
  expect(ran.status()).toBe(200);
}

async function messagesTo(address: string): Promise<Array<{ ID: string }>> {
  const res = await fetch(`${LOCAL_MAILPIT_API_URL}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  expect(res.ok).toBe(true);
  return ((await res.json()) as { messages?: Array<{ ID: string }> }).messages ?? [];
}

/** Runs the jobs runner until the invitation email for `address` is in Mailpit, and returns its `/join?token=` path. */
export async function invitationLink(request: APIRequestContext, address: string, previous = 0): Promise<string> {
  await expect
    .poll(
      async () => {
        await runJobsOnce(request);
        return (await messagesTo(address)).length;
      },
      { timeout: 30_000, intervals: [500, 1_000, 2_000] },
    )
    .toBeGreaterThan(previous);
  const [newest] = await messagesTo(address);
  const res = await fetch(`${LOCAL_MAILPIT_API_URL}/api/v1/message/${newest.ID}`);
  const text = ((await res.json()) as { Text?: string }).Text ?? "";
  const token = /\/join\?token=([A-Za-z0-9_-]+)/.exec(text)?.[1];
  expect(token !== undefined, "the invitation email carries a /join link").toBe(true);
  return `/join?token=${token}`;
}

/** The new invitee sets a password on `/join` and sees the ready message. */
export async function joinWithPassword(page: Page, link: string, password: string): Promise<void> {
  await page.goto(link);
  await expect(page.getByRole("heading", { name: "Join your clinic" })).toBeVisible();
  await page.getByLabel("New password").fill(password);
  await page.getByLabel("Confirm password").fill(password);
  const submit = page.getByRole("button", { name: "Create account and join" });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByText("Your account is ready. Sign in with your new password.")).toBeVisible();
}
