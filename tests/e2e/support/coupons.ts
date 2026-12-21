/**
 * V2-13b 13B-06/13B-07 e2e helpers (Fake provider, local stack): an incomplete clinic whose owner lands on /onboarding/billing with a
 * saved billing profile, synthetic coupon campaigns and codes made at run time (never key-shaped literals), a platform admin for the
 * SQL actor rule, and axe at the three widths. Synthetic data only.
 */
import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect } from "../fixtures";
import { psql } from "../../helpers/sql";
import { seedTenantWithOwner, seededUserPassword, type SeededTenant } from "../../helpers/tenants";
import { settleAnimations } from "./settle";
import { testTag } from "./m0-data";

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

export async function axeClean(page: Page, where: string): Promise<void> {
  await settleAnimations(page);
  const result = await new AxeBuilder({ page }).withTags(TAGS).include("main").analyze();
  const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe ${where}`).toEqual([]);
}

/** axe at 360, 820 and 1280 px (the plan's widths), then back to the project's viewport. */
export async function axeAtWidths(page: Page, where: string): Promise<void> {
  const original = page.viewportSize();
  for (const width of [360, 820, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await axeClean(page, `${where} @${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${where} @${width}: no horizontal scroll`).toBe(true);
  }
  if (original) await page.setViewportSize(original);
}

/** D-10: code-less checkout needs open signup and a (synthetic) supplier GSTIN; the e2e lane's own stack. */
export function openSignup(): void {
  psql("update public.platform_settings set public_signup_open = true, supplier_gstin = coalesce(supplier_gstin, '29AAACC1206D1ZC'), supplier_state = coalesce(supplier_state, '29')");
}

/** A run-unique code (letters and digits), e.g. FREE-3F9A01. */
export function runCode(prefix: string): string {
  return `${prefix}${randomBytes(4).toString("hex").toUpperCase()}`;
}

/** A coupon campaign (SQL, as postgres) applicable to the Standard plan; returns its id. */
export function seedCoupon(spec: { name: string; purpose: string; kind: string; extra?: string; values?: string; firstOnly?: boolean }): string {
  const cols = spec.extra ? `, ${spec.extra}` : "";
  const vals = spec.values ? `, ${spec.values}` : "";
  const [id] = psql(
    `insert into billing_internal.coupons (name, purpose, kind, valid_from, valid_to, first_subscription_only${cols}) ` +
      `values ('${spec.name}', '${spec.purpose}', '${spec.kind}', now() - interval '1 day', now() + interval '60 days', ${spec.firstOnly ?? true}${vals}) returning id`,
  );
  psql(`insert into billing_internal.coupon_applicability (coupon_id, plan_id) select '${id}', p.id from public.plans p where p.code = 'standard'`);
  return id;
}

export function seedCode(couponId: string, code: string, assignedEmail?: string): void {
  psql(
    `insert into billing_internal.coupon_codes (coupon_id, code, assigned_email) values ('${couponId}', '${code}', ${assignedEmail ? `'${assignedEmail.toLowerCase()}'` : "null"})`,
  );
}

/** An incomplete clinic with a saved billing profile (Karnataka, intra-state), its owner signed in on /onboarding/billing. */
export async function onboardingOwner(page: Page, label: string): Promise<SeededTenant> {
  const owner = await seedTenantWithOwner(`E2E Synthetic Coupon ${label} ${testTag()}`, { subscription: false });
  psql(`insert into public.billing_profiles (tenant_id, legal_name, state_code) values ('${owner.tenantId}', 'Synthetic Coupon Clinic Pvt Ltd', '29')`);
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(owner.userEmail);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
  await page.waitForURL((u) => u.pathname === "/onboarding/billing", { timeout: 30_000 });
  return owner;
}

/** CLQ-13: the onboarding offer-code field is folded behind "Have an offer code?"; opens it (after hydration). */
export async function openOfferCode(page: Page): Promise<void> {
  const toggle = page.getByRole("button", { name: "Have an offer code?" });
  await expect(toggle).toBeVisible();
  await expect(async () => {
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await expect(page.getByLabel(/^Offer code/)).toBeVisible({ timeout: 1_000 });
  }).toPass();
}

/** A platform admin for the SQL actor rule (§8.1), created once per call; returns its user id. */
export function platformAdmin(userId: string): string {
  psql(`insert into public.platform_admins (user_id, granted_by) values ('${userId}', '${userId}') on conflict do nothing`);
  return userId;
}

export function subRow(tenantId: string): { status: string; trialEnd: string; fundedUntil: string | null; fundedBy: string | null; sub: string } {
  const [line] = psql(
    `select status || '|' || coalesce(to_char(trial_end at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '') || '|' || ` +
      `coalesce(to_char(funded_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), '') || '|' || coalesce(funded_by, '') || '|' || ` +
      `coalesce(provider_subscription_id, '') from public.tenant_subscriptions where tenant_id = '${tenantId}'`,
  );
  const [status, trialEnd, fundedUntil, fundedBy, sub] = line.split("|");
  return { status, trialEnd, fundedUntil: fundedUntil || null, fundedBy: fundedBy || null, sub };
}

export function redemptionStatus(tenantId: string): string {
  return psql(`select coalesce(string_agg(status, ',' order by reserved_at), '') from billing_internal.coupon_redemptions where tenant_id = '${tenantId}'`)[0] ?? "";
}
