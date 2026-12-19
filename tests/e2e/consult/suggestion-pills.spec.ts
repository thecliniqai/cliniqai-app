/**
 * CLQ-27 (option B): the consult's quick-pick suggestions are drawn as suggestion pills, not as white tiles. The
 * `<button>` is a transparent hit area (32 px on a fine pointer, ≥ 44 px on touch); the visual pill inside it is 24 px
 * (28 px on touch), accent-subtle with a 1 px dashed accent-border edge and a "+". Selected: the tile-selected tokens
 * with a solid accent border, a check in place of the "+" and 600 weight; abnormal general signs keep the
 * finding-abnormal colours.
 *
 * desktop-chrome checks 1280 and 360 px itself (one consult per test), hover and focus at 1280, then axe (M0 tags) on the suggestion rows at 360, 768 and 1280; the
 * phone projects check their own viewport. Every check ends in a real outcome: the tapped complaint is in the
 * "Complaints added" list, the tapped investigation is pressed and saved to the visit's notes.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { run, seedPatient, seedVisit, testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { getAdminClient } from "../../helpers/supabase-admin";
import { tokenColor } from "../design/support/focus";

test.use({ storageState: storageStatePath("doctor") });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const INVESTIGATION = "Complete Blood Count (CBC)";

async function seedOpenConsult(label: string): Promise<string> {
  const { tenantA } = run();
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic Pills ${label} ${testTag()}`);
  return seedVisit({
    tenantId: tenantA.id,
    patientId: patient.id,
    doctorId: tenantA.users.doctor.id,
    createdBy: tenantA.users.receptionist.id,
    status: "in_consultation",
  });
}

async function openConsult(page: Page, visitId: string): Promise<void> {
  await page.goto(`/consultation/${visitId}`);
  await expect(page.getByLabel("History of Present Illness & Clinical Notes")).toBeVisible();
  await awaitHydrated(page);
}

async function notesRow(visitId: string): Promise<{ investigations: unknown; pallor: boolean }> {
  const { data, error } = await getAdminClient().from("clinical_notes").select("investigations_advised, specialty_data").eq("visit_id", visitId).maybeSingle();
  if (error) throw new Error(error.message);
  const specialty = (data?.specialty_data ?? {}) as { general_exam?: Record<string, boolean> };
  return { investigations: data?.investigations_advised ?? null, pallor: specialty.general_exam?.pallor === true };
}

/** The visit's notes hold the chosen investigation and Pallor: the saves have landed, so a navigation cannot race them. */
async function expectSaved(visitId: string): Promise<void> {
  await expect.poll(() => notesRow(visitId), { timeout: 12_000 }).toEqual({ investigations: [INVESTIGATION], pallor: true });
}

/** The first rendered complaint suggestion's exact name (ranking may differ with the clinic's history). */
async function complaintName(page: Page, nth: number): Promise<string> {
  const button = page.getByRole("group", { name: "Complaints", exact: true }).getByRole("button").nth(nth);
  await expect(button).toBeVisible();
  return (await button.getAttribute("aria-label")) ?? (await button.innerText()).trim();
}

interface PillStyle {
  height: number;
  background: string;
  borderStyle: string;
  borderColor: string;
  color: string;
  fontWeight: string;
  radius: number;
  plus: boolean;
  check: boolean;
}

/** The visual pill's computed look, and which glyph shows. */
async function pillStyle(button: Locator): Promise<PillStyle> {
  return button.locator("[data-suggestion-pill]").evaluate((el) => {
    const s = getComputedStyle(el);
    const svgs = [...el.querySelectorAll(":scope > svg")] as SVGElement[];
    const shown = (cls: string) => svgs.some((svg) => svg.classList.contains(cls) && getComputedStyle(svg).display !== "none");
    return {
      height: el.getBoundingClientRect().height,
      background: s.backgroundColor,
      borderStyle: s.borderTopStyle,
      borderColor: s.borderTopColor,
      color: s.color,
      fontWeight: s.fontWeight,
      radius: parseFloat(s.borderTopLeftRadius),
      plus: shown("lucide-plus"),
      check: shown("lucide-check"),
    };
  });
}

/** Wait out the 120 ms colour transition before reading a state. */
async function settledStyle(button: Locator, expected: Partial<PillStyle>): Promise<PillStyle> {
  await expect.poll(async () => {
    const s = await pillStyle(button);
    return Object.entries(expected).every(([k, v]) => s[k as keyof PillStyle] === v);
  }).toBe(true);
  return pillStyle(button);
}

/**
 * Sizes, resting and selected looks, and tap outcomes. `touch`: the 44 / 28 px sizes (a phone or ≤ 1023 px wide);
 * otherwise 32 / 24 px.
 */
async function checkPills(page: Page, visitId: string, touch: boolean, label: string): Promise<void> {
  const complaints = page.getByRole("group", { name: "Complaints", exact: true });
  const first = await complaintName(page, 0);
  const firstPill = complaints.getByRole("button", { name: first, exact: true });
  await expect(firstPill).toBeVisible();

  // Sizes: the visual pill and its hit area.
  const hit = (await firstPill.boundingBox())!;
  const resting = await pillStyle(firstPill);
  expect(resting.height, `pill height at ${label}`).toBeCloseTo(touch ? 28 : 24, 0);
  if (touch) expect(hit.height, `hit area at ${label}`).toBeGreaterThanOrEqual(44);
  else expect(hit.height, `hit area at ${label}`).toBeCloseTo(32, 0);
  expect(resting.radius, `fully rounded at ${label}`).toBeGreaterThanOrEqual(resting.height / 2);

  // The hit area is transparent; the resting pill is accent-subtle with a dashed accent-border edge, fg-secondary 500 and a "+".
  expect(await firstPill.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  expect(resting).toMatchObject({
    background: tokenColor("--color-accent-subtle"),
    borderStyle: "dashed",
    borderColor: tokenColor("--color-accent-border"),
    color: tokenColor("--color-fg-secondary"),
    fontWeight: "500",
    plus: true,
    check: false,
  });

  // A complaint tap adds it: it joins "Complaints added" and leaves the row.
  await firstPill.click();
  await expect(page.getByRole("list", { name: "Complaints added" }).getByRole("listitem").filter({ hasText: first })).toHaveCount(1);
  await expect(firstPill).toHaveCount(0);

  // An investigation tap selects it in place: solid accent border, accent text, 600 weight, a check instead of the "+".
  const tests = page.getByRole("group", { name: "Investigations advised" });
  const cbc = tests.getByRole("button", { name: INVESTIGATION, exact: true });
  await cbc.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  const before = await settledStyle(cbc, { borderStyle: "dashed" });
  expect(before).toMatchObject({ borderStyle: "dashed", borderColor: tokenColor("--color-accent-border"), plus: true, check: false });
  await cbc.click();
  await expect(cbc).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(0, 0);
  const selected = await settledStyle(cbc, { borderColor: tokenColor("--color-accent") });
  expect(selected).toMatchObject({
    background: tokenColor("--color-accent-subtle"),
    borderStyle: "solid",
    borderColor: tokenColor("--color-accent"),
    color: tokenColor("--color-accent-fg"),
    fontWeight: "600",
    plus: false,
    check: true,
  });
  // The suggestion and the selected look differ in edge (style and colour), text colour and weight.
  expect([selected.borderStyle, selected.borderColor, selected.color, selected.fontWeight]).not.toEqual([
    before.borderStyle,
    before.borderColor,
    before.color,
    before.fontWeight,
  ]);
  expect(selected.borderColor).not.toBe(before.borderColor);

  // An abnormal general sign selects in the finding-abnormal colours.
  const signs = page.getByRole("group", { name: "General signs" });
  const pallor = signs.getByRole("button", { name: "Pallor", exact: true });
  await pallor.scrollIntoViewIfNeeded();
  await pallor.click();
  await expect(pallor).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(0, 0);
  await settledStyle(pallor, {
    background: tokenColor("--color-finding-abnormal-bg"),
    borderColor: tokenColor("--color-finding-abnormal-border"),
    color: tokenColor("--color-finding-abnormal-fg"),
    borderStyle: "solid",
    check: true,
  });
  await expectSaved(visitId);
}

for (const width of [1280, 360]) {
  test(`CLQ-27: suggestion pills at ${width} px: sizes, resting and selected looks, and a tap adds the item`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chrome", "desktop-chrome sets each width itself");
    await page.setViewportSize({ width, height: 900 });
    const visitId = await seedOpenConsult(`w${width}`);
    await openConsult(page, visitId);
    await checkPills(page, visitId, width < 1024, `${width}px`);
  });
}

test("CLQ-27: hover and focus-visible are drawn on the visual pill (1280 px)", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "desktop-chrome sets the width itself");
  // Hover (fine pointer): accent-border fill, the edge turns solid, text fg; the secondary text turns fg-secondary.
  await page.setViewportSize({ width: 1280, height: 900 });
  const visitId = await seedOpenConsult("hover");
  await openConsult(page, visitId);
  const secondPill = page.getByRole("group", { name: "Complaints", exact: true }).getByRole("button", { name: await complaintName(page, 1), exact: true });
  await secondPill.hover();
  await settledStyle(secondPill, { background: tokenColor("--color-accent-border"), borderStyle: "solid", color: tokenColor("--color-fg") });
  const quick = page.getByRole("group", { name: "Quick OPD diagnoses" }).getByRole("button").first();
  await quick.scrollIntoViewIfNeeded();
  const code = quick.locator("small");
  await expect(code, "a quick OPD diagnosis shows its ICD code").toHaveCount(1);
  await page.mouse.move(0, 0);
  await expect.poll(() => code.evaluate((el) => getComputedStyle(el).color)).toBe(tokenColor("--color-fg-muted"));
  await quick.hover();
  await expect.poll(() => code.evaluate((el) => getComputedStyle(el).color)).toBe(tokenColor("--color-fg-secondary"));

  // Focus-visible: the ring and halo are drawn on the visual pill, not on the transparent hit area.
  // Keyboard focus (roving: the arrow key moves focus from the first pill to the second, so it is focus-visible).
  await page.mouse.move(0, 0);
  await page.getByRole("group", { name: "Complaints", exact: true }).getByRole("button").first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(secondPill).toBeFocused();
  const ring = await secondPill.locator("[data-suggestion-pill]").evaluate((el) => {
    const s = getComputedStyle(el);
    return { style: s.outlineStyle, width: parseFloat(s.outlineWidth), color: s.outlineColor, offset: parseFloat(s.outlineOffset), shadow: s.boxShadow };
  });
  expect(ring.style).toBe("solid");
  expect(ring.width).toBeGreaterThanOrEqual(2);
  expect(ring.color).toBe(tokenColor("--color-ring"));
  expect(ring.offset).toBeGreaterThan(0);
  expect(ring.shadow).toContain(tokenColor("--color-ring-halo"));
  expect(await secondPill.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
});

for (const width of [360, 768, 1280]) {
  test(`CLQ-27: the suggestion rows, resting and selected, are axe clean at ${width} px`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chrome", "desktop-chrome sets each width itself");
    await page.setViewportSize({ width, height: 900 });
    const visitId = await seedOpenConsult(`axe${width}`);
    await openConsult(page, visitId);
    // One selected item of each kind, so the selected looks are checked too.
    const cbc = page.getByRole("group", { name: "Investigations advised" }).getByRole("button", { name: INVESTIGATION, exact: true });
    await cbc.click();
    const pallor = page.getByRole("group", { name: "General signs" }).getByRole("button", { name: "Pallor", exact: true });
    await pallor.click();
    await page.mouse.move(0, 0);
    await expect(cbc).toHaveAttribute("aria-pressed", "true");
    await expect(pallor).toHaveAttribute("aria-pressed", "true");
    await expect.poll(async () => (await pillStyle(pallor)).borderColor).toBe(tokenColor("--color-finding-abnormal-border"));
    await expectSaved(visitId);
    const axe = await new AxeBuilder({ page })
      .withTags(TAGS)
      .include("[data-complaint-tiles]")
      .include("[data-exam-templates]")
      .include("[data-general-signs]")
      .include('[aria-label="Investigations advised"]')
      .include('[aria-label="Quick OPD diagnoses"]')
      .analyze();
    expect(axe.violations.map((v) => `${width}px ${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });
}

test("@golden CLQ-27: on a phone a suggestion pill is 28 px inside a 44 px target, and a tap adds the item", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === "desktop-chrome", "phone projects only");
  const visitId = await seedOpenConsult("phone");
  await openConsult(page, visitId);
  await checkPills(page, visitId, true, testInfo.project.name);
});
