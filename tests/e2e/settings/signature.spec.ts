/**
 * CLQ-32 PR 1 in the browser: the doctor's own signature (Profile → My signature) and "Sign on my phone".
 *   1. Desktop: Upload a photo → the cleaned-up preview → "Use this signature" asks for the password (the session's proof is older
 *      than 10 minutes, D3) → the signature is active (row, write-once object, audit). axe on the card at 360 px, tablet and desktop.
 *   2. Pixel 7 / iPhone 15 (@golden): Draw on the full-screen pad → Save → "Use this signature" with the password → active.
 *   3. QR handoff (desktop): "Sign on my phone" → the token URL opened in a second, signed-out browser context shows only
 *      "Signature for Dr. <first name>" → Upload → "Signature sent"; the desktop preview appears (polling) → confirm with the password.
 *      The same link is then refused ("already used"); an expired link is refused (page and API).
 *   4. The owner of a clinic whose owner does not practise has no "My signature" card, and the doctor-only commands refuse them.
 *   5. CLQ-37: the owner of a clinic whose owner IS the practising doctor (the default) has the card and keeps their own signature.
 * Synthetic data only. 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { ageDevice } from "../support/reauth";
import { settleAnimations } from "../support/settle";
import { addMemberToTenant, seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { testTag } from "../support/m0-data";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

/** A clinic with an owner and a doctor named "Dr. Meera Synthetic". */
async function clinicWithDoctor(label: string) {
  const owner = await seedTenantWithOwner(`E2E Synthetic Signature ${label} ${testTag()}`);
  const doctor = await addMemberToTenant(owner.tenantId, "doctor");
  psql(`update public.memberships set full_name = 'Dr. Meera Synthetic' where user_id = '${doctor.userId}' and tenant_id = '${owner.tenantId}'`);
  return { owner, doctor };
}

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30_000 });
  await page.waitForLoadState("networkidle");
}

/** Signs in, then moves the session's password proof 11 minutes back (the next "Use this signature" asks for the password). */
async function signInStale(page: Page, email: string): Promise<void> {
  await signIn(page, email);
  await page.goto("about:blank");
  await ageDevice(page.context(), 11);
}

async function openProfile(page: Page): Promise<void> {
  await page.goto("/profile");
  await expect(page.locator("[data-my-signature]")).toBeVisible({ timeout: 20_000 });
  await awaitHydrated(page, "[data-signature-upload]");
}

/** A photo of a signature: grey paper with a dark blue scribble, made by the browser's canvas (PNG bytes). */
async function signaturePhoto(page: Page): Promise<Buffer> {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 500;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#d9d6cf";
    ctx.fillRect(0, 0, 900, 500);
    ctx.strokeStyle = "#1b2a6b";
    ctx.lineWidth = 9;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(150, 300);
    ctx.bezierCurveTo(250, 120, 330, 420, 430, 250);
    ctx.bezierCurveTo(520, 120, 600, 380, 760, 220);
    ctx.stroke();
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  return Buffer.from(base64, "base64");
}

/** "Use this signature": the re-auth dialog asks for the password; the right one makes the image active. */
async function confirmWithPassword(page: Page): Promise<void> {
  await page.locator("[data-signature-use]").click();
  const dialog = page.locator("[data-reauth-dialog]");
  await expect(dialog, "activation asks for the password (D3)").toBeVisible({ timeout: 20_000 });
  await expect(dialog).toContainText("This change needs your password again.");
  await dialog.locator("#reauth-password").fill(seededUserPassword());
  await dialog.getByRole("button", { name: "Confirm" }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await expect(page.locator("[data-signature-notice]")).toContainText("Signature saved", { timeout: 20_000 });
  await expect(page.locator("[data-signature-current] img")).toBeVisible({ timeout: 20_000 });
}

function activeSignature(tenantId: string, userId: string): string[] {
  return psql(
    `select s.version || '|' || s.source || '|' || s.width || 'x' || s.height || '|' ||
            (select count(*) from storage.objects o where o.bucket_id = 'doctor-signatures' and o.name = s.storage_path) || '|' ||
            (select count(*) from public.audit_logs a where a.entity_id = s.id and a.action = 'doctor_signature.activated')
       from public.doctor_signatures s where s.tenant_id = '${tenantId}' and s.user_id = '${userId}' and s.retired_at is null`,
  );
}

async function axeClean(page: Page, selector: string, label: string): Promise<void> {
  await settleAnimations(page);
  const axe = await new AxeBuilder({ page }).withTags(TAGS).include(selector).analyze();
  const blocking = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), label).toEqual([]);
}

test("CLQ-32 desktop: upload a photo, preview, confirm with the password; the card is axe-clean at 360, tablet and desktop", async ({ page, isMobile }) => {
  test.skip(isMobile, "the desktop card (Upload / Sign on my phone); phones draw (next test)");
  const { doctor } = await clinicWithDoctor("Upload");
  await signInStale(page, doctor.userEmail);
  await openProfile(page);
  await expect(page.locator("[data-signature-none]")).toBeVisible();
  await expect(page.locator("[data-signature-phone]")).toBeVisible();

  for (const [width, height] of [
    [360, 780],
    [820, 1180],
    [1280, 900],
  ] as const) {
    await page.setViewportSize({ width, height });
    await axeClean(page, "[data-my-signature]", `axe My signature at ${width}px`);
    const box = (await page.locator("[data-signature-upload]").boundingBox())!;
    expect(box.x + box.width, `Upload inside the viewport at ${width}px`).toBeLessThanOrEqual(width + 1);
  }

  await page.locator("[data-signature-file]").setInputFiles({ name: "signature.jpg", mimeType: "image/jpeg", buffer: await signaturePhoto(page) });
  await expect(page.locator("[data-signature-preview]"), "the cleaned-up preview").toBeVisible({ timeout: 20_000 });
  const pending = psql(`select source || '|' || (width <= 600 and height <= 200) from public.doctor_signature_pending where user_id = '${doctor.userId}'`);
  expect(pending, "staged as pending, fitted within 600 x 200").toEqual(["upload|true"]);
  expect(activeSignature(doctor.tenantId, doctor.userId), "a pending image is not active").toEqual([]);

  await confirmWithPassword(page);
  const [active] = activeSignature(doctor.tenantId, doctor.userId);
  expect(active, "v1 from the upload, its object stored, activation audited").toMatch(/^1\|upload\|\d+x\d+\|1\|1$/);

  // "Print my signature too" (D2), off by default.
  const toggle = page.getByRole("switch", { name: "Print my signature too" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(() => psql(`select print_signature from public.doctor_signature_settings where user_id = '${doctor.userId}'`), { timeout: 10_000 })
    .toEqual(["t"]);

  // Remove: the signature is retired (kept for signed prescriptions) and the removal audited.
  await page.locator("[data-signature-remove]").click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(page.locator("[data-signature-none]")).toBeVisible({ timeout: 20_000 });
  expect(activeSignature(doctor.tenantId, doctor.userId)).toEqual([]);
  expect(psql(`select count(*) from public.audit_logs where actor_id = '${doctor.userId}' and action = 'doctor_signature.removed'`)).toEqual(["1"]);
});

test("CLQ-32 phone: draw on the full-screen pad, save, confirm with the password @golden", async ({ page, isMobile }) => {
  test.skip(!isMobile, "phones and tablets draw; the desktop uploads or uses the QR code");
  const { doctor } = await clinicWithDoctor("Draw");
  await signInStale(page, doctor.userEmail);
  await openProfile(page);
  await expect(page.locator("[data-signature-phone]"), "no QR code on a phone").toHaveCount(0);

  await page.locator("[data-signature-draw]").click();
  const canvas = page.locator("[data-signature-canvas]");
  await expect(canvas).toBeVisible();
  await awaitHydrated(page, "[data-signature-pad-done]");
  await axeClean(page, "[role=dialog]", "axe signature pad");
  const box = (await canvas.boundingBox())!;
  const viewport = page.viewportSize()!;
  // Full-screen on a phone (either way up); a wide panel on a tablet, at least as wide as the stored signature (600 px).
  if (viewport.width < 640 || viewport.height <= 500) expect(box.width, "the pad fills the phone's width").toBeGreaterThan(viewport.width * 0.8);
  else expect(box.width, "the pad is a wide panel on a tablet").toBeGreaterThanOrEqual(600);
  // Two strokes, then Undo removes the second.
  const stroke = async (points: Array<[number, number]>) => {
    await page.mouse.move(box.x + box.width * points[0]![0], box.y + box.height * points[0]![1]);
    await page.mouse.down();
    for (const [x, y] of points.slice(1)) await page.mouse.move(box.x + box.width * x, box.y + box.height * y, { steps: 4 });
    await page.mouse.up();
  };
  await stroke([
    [0.15, 0.6],
    [0.3, 0.3],
    [0.45, 0.7],
    [0.6, 0.35],
    [0.8, 0.55],
  ]);
  await stroke([
    [0.2, 0.8],
    [0.8, 0.8],
  ]);
  await page.getByRole("button", { name: "Undo" }).click();
  await page.locator("[data-signature-pad-done]").click();
  await expect(page.locator("[data-signature-preview]")).toBeVisible({ timeout: 20_000 });
  expect(psql(`select source from public.doctor_signature_pending where user_id = '${doctor.userId}'`)).toEqual(["draw"]);

  await confirmWithPassword(page);
  expect(activeSignature(doctor.tenantId, doctor.userId)[0]).toMatch(/^1\|draw\|\d+x\d+\|1\|1$/);
});

test("CLQ-32 QR handoff: the phone page uploads with the one-time link, the desktop previews and confirms; the link is then used", async ({
  page,
  browser,
  isMobile,
}) => {
  test.skip(isMobile, "the QR code is the desktop's");
  const { doctor } = await clinicWithDoctor("QR");
  await signInStale(page, doctor.userEmail);
  await openProfile(page);
  await page.locator("[data-signature-phone]").click();
  const capture = page.locator("[data-signature-capture]");
  await expect(capture.getByRole("img", { name: /QR code/ })).toBeVisible({ timeout: 20_000 });
  const url = (await capture.getAttribute("data-capture-url"))!;
  expect(url).toMatch(/\/s\/[0-9a-f]{64}$/);
  const token = url.split("/s/")[1]!;
  expect(psql(`select count(*) from public.doctor_signature_captures where token_hash = public.share_token_hash('${token}')`), "hash stored").toEqual(["1"]);
  expect(psql(`select count(*) from public.doctor_signature_captures where token_hash = '${token}'`), "raw token not stored").toEqual(["0"]);

  // The phone: a separate, signed-out context.
  const phone = await browser.newContext({ storageState: { cookies: [], origins: [] }, viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
  try {
    const phonePage = await phone.newPage();
    await phonePage.goto(new URL(url).pathname);
    await expect(phonePage.getByRole("heading", { name: "Signature for Dr. Meera" })).toBeVisible();
    await expect(phonePage.locator("body"), "no clinic or other detail on the phone page").not.toContainText("E2E Synthetic Signature");
    await awaitHydrated(phonePage, "[data-signature-upload]");
    await axeClean(phonePage, "main", "axe phone signature page");
    await phonePage.locator("[data-signature-file]").setInputFiles({ name: "x.png", mimeType: "image/png", buffer: await signaturePhoto(phonePage) });
    await expect(phonePage.locator("[data-public-state=sent]")).toBeVisible({ timeout: 20_000 });
    expect(activeSignature(doctor.tenantId, doctor.userId), "a phone upload is never active by itself (D4)").toEqual([]);

    // The desktop shows it (2-second polling) and confirms it with the password.
    await expect(page.locator("[data-signature-preview]")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("[data-signature-pending]")).toContainText("Signed on your phone");
    await confirmWithPassword(page);
    expect(activeSignature(doctor.tenantId, doctor.userId)[0]).toMatch(/^1\|phone\|\d+x\d+\|1\|1$/);

    // The link is single use: page and API refuse it.
    await phonePage.goto(new URL(url).pathname);
    await expect(phonePage.locator("[data-public-state=used]")).toBeVisible();
    const again = await phone.request.post(`/api/s/${token}`, { data: Buffer.from("x"), headers: { "content-type": "image/png" } });
    expect(again.status(), "a reused token is refused").toBe(410);
  } finally {
    await phone.close();
  }
});

test("CLQ-32 an expired link is refused on the page and by the API; an unknown token is not found", async ({ page, isMobile }) => {
  test.skip(isMobile, "the QR code is the desktop's");
  const { doctor } = await clinicWithDoctor("Expired");
  await signIn(page, doctor.userEmail);
  await openProfile(page);
  await page.locator("[data-signature-phone]").click();
  const url = (await page.locator("[data-signature-capture]").getAttribute("data-capture-url", { timeout: 20_000 }))!;
  const token = url.split("/s/")[1]!;
  psql(
    `update public.doctor_signature_captures set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute' ` +
      `where token_hash = public.share_token_hash('${token}')`,
  );
  await page.context().clearCookies();
  await page.goto(`/s/${token}`);
  await expect(page.locator("[data-public-state=expired]")).toBeVisible();
  const expired = await page.request.post(`/api/s/${token}`, { data: Buffer.from("x"), headers: { "content-type": "image/png" } });
  expect(expired.status(), "an expired token is refused").toBe(410);
  expect(((await expired.json()) as { state?: string }).state).toBe("expired");

  const unknown = "ab".repeat(32);
  await page.goto(`/s/${unknown}`);
  await expect(page.locator("[data-public-state=invalid]")).toBeVisible();
  expect((await page.request.post(`/api/s/${unknown}`, { data: Buffer.from("x"), headers: { "content-type": "image/png" } })).status()).toBe(404);
  expect(psql(`select count(*) from public.doctor_signature_pending where user_id = '${doctor.userId}'`), "nothing staged").toEqual(["0"]);
});

test("CLQ-32 the owner cannot set a doctor's signature: no card, and the doctor-only command refuses them (D6)", async ({ page, isMobile }) => {
  test.skip(isMobile, "the role rule is the same on every device");
  const { owner, doctor } = await clinicWithDoctor("Owner");
  // CLQ-37: an owner who practises is a doctor of the clinic (next test); this clinic's owner does not.
  psql(`update public.tenants set owner_is_practicing_doctor = false where id = '${owner.tenantId}'`);
  await signIn(page, owner.userEmail);
  await page.goto("/profile");
  await expect(page.getByRole("heading", { name: /profile/i }).first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator("[data-my-signature]"), "no My signature card for a non-doctor").toHaveCount(0);
  // The owner's own session calling the doctor-only commands directly (PostgREST with the page's auth) is refused.
  const refused = await owner.client.rpc("start_signature_capture");
  expect(refused.error?.message).toBe("SIGNATURE_DOCTOR_ONLY");
  const stage = await owner.client.rpc("stage_doctor_signature", { p_png: "AAAA", p_source: "upload" });
  expect(stage.error?.message).toBe("SIGNATURE_DOCTOR_ONLY");
  const read = await owner.client.from("doctor_signature_pending").select("user_id");
  expect(read.data ?? [], "the owner reads no doctor's pending image").toEqual([]);
  expect(psql(`select count(*) from public.doctor_signature_pending where user_id = '${doctor.userId}'`)).toEqual(["0"]);
});

test("CLQ-37 an owner who is the clinic's practising doctor has My signature and keeps their own signature", async ({ page, isMobile }) => {
  test.skip(isMobile, "the role rule is the same on every device; phones draw (CLQ-32 phone test)");
  const { owner, doctor } = await clinicWithDoctor("Owner Doctor");
  expect(psql(`select coalesce(owner_is_practicing_doctor, true) from public.tenants where id = '${owner.tenantId}'`), "the default: the owner practises").toEqual(["t"]);
  await signInStale(page, owner.userEmail);
  await openProfile(page);
  await expect(page.locator("[data-signature-none]")).toBeVisible();
  await axeClean(page, "[data-my-signature]", "axe My signature (owner)");

  await page.locator("[data-signature-file]").setInputFiles({ name: "signature.jpg", mimeType: "image/jpeg", buffer: await signaturePhoto(page) });
  await expect(page.locator("[data-signature-preview]")).toBeVisible({ timeout: 20_000 });
  await confirmWithPassword(page);
  expect(activeSignature(owner.tenantId, owner.userId)[0], "the owner's own v1, object stored, activation audited").toMatch(/^1\|upload\|\d+x\d+\|1\|1$/);
  expect(activeSignature(doctor.tenantId, doctor.userId), "the doctor's signature is untouched").toEqual([]);
});
