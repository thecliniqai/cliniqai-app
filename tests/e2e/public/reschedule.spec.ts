/**
 * `/reschedule/<token>` (V2-11 11-05, M4.7; T-11-09): the patient's self-service reschedule link on the V2-06 parts, signed out.
 * - every state at 320, 360, 820 and 1280 px (desktop Chromium; the phone projects at their own width), axe 0 serious/critical, no horizontal
 *   scroll: invalid (no call), not found, closed (a cancelled visit), clinic unavailable (nothing of the clinic or the doctor), the choose state
 *   (clinic, doctor, current time, slots; never the patient), then success: a slot is confirmed, the visit moved (database checked), and the
 *   used link answers "can no longer be used";
 * - the page response is `no-store` with no `Set-Cookie`.
 * The run's clinic and doctor (their shifts give the slots) for the live cases; a clinic of the spec's own for clinic-unavailable. 0 retries.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedTenantSubscription, seedTenantWithOwner } from "../../helpers/tenants";
import { freeBookingDate, istInstant, run, seedPatient, seedVisit, testTag, visitById } from "../support/m0-data";
import { asNewVisitor, expectPublicHeaders, expectPublicPageClean, newToken, PER_TEST_ADDRESS, widthsFor } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });
// V2-11 11-07: one synthetic client address per test (support.ts PER_TEST_ADDRESS); the state loops take a new one per visit.
test.use(PER_TEST_ADDRESS);

const card = (page: Page, state: string) => page.locator(`[data-public-state="${state}"]`);

async function bookedWithToken(label: string): Promise<{ visitId: string; patientName: string; token: string; at: string }> {
  const { tenantA } = run();
  const date = await freeBookingDate(tenantA.id, tenantA.users.doctor.id);
  const patientName = `E2E Synthetic ${label} ${testTag()}`;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, patientName);
  const visitId = await seedVisit({
    tenantId: tenantA.id,
    patientId: patient.id,
    doctorId: tenantA.users.doctor.id,
    createdBy: tenantA.users.owner.id,
    status: "booked",
    originType: "scheduled",
    scheduledAt: istInstant(date, "10:00"),
  });
  const { data: token, error } = await getAdminClient().rpc("create_reschedule_token", { p_visit_id: visitId });
  if (error || typeof token !== "string") throw new Error(`reschedule token failed: ${error?.code}`);
  return { visitId, patientName, token, at: istInstant(date, "10:00") };
}

/** The choose state is loaded: the current time and either the slots or the "no slots" note. */
async function chooseStateLoaded(page: Page): Promise<void> {
  await expect(page.locator("[data-current-time]")).toBeVisible();
  await expect(page.locator("#reschedule-time ~ div button, [data-no-slots]").first()).toBeVisible();
}

test("every state of /reschedule at 320, 360, 820 and 1280 px; a slot is confirmed and the used link refuses", async ({ page, request }, testInfo) => {
  test.setTimeout(300_000);
  const live = await bookedWithToken("Reschedule");
  const closed = await bookedWithToken("RescheduleClosed");
  await getAdminClient().from("visits").update({ status: "cancelled" }).eq("id", closed.visitId).throwOnError();

  // A clinic of this spec's own, expired after its link was made.
  const other = await seedTenantWithOwner(`E2E Synthetic Reschedule Locked ${testTag()}`);
  const otherPatient = await seedPatient(other.tenantId, other.userId, `E2E Synthetic Locked Patient ${testTag()}`);
  const otherVisit = await seedVisit({
    tenantId: other.tenantId,
    patientId: otherPatient.id,
    doctorId: other.userId,
    createdBy: other.userId,
    status: "booked",
    originType: "scheduled",
    scheduledAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
  });
  const { data: lockedToken, error: lockErr } = await getAdminClient().rpc("create_reschedule_token", { p_visit_id: otherVisit });
  if (lockErr || typeof lockedToken !== "string") throw new Error(`locked token failed: ${lockErr?.code}`);
  await seedTenantSubscription(other.tenantId, { status: "expired" });

  const { tenantA } = run();
  const states: Array<{ label: string; path: string; check: () => Promise<void> }> = [
    {
      label: "invalid",
      path: "/reschedule/not-a-token",
      check: async () => expect(card(page, "invalid").getByRole("heading", { level: 1 })).toHaveText("This link is not valid"),
    },
    {
      label: "not_found",
      path: `/reschedule/${newToken()}`,
      check: async () => expect(card(page, "not_found").getByRole("heading", { level: 1 })).toHaveText("Link not found"),
    },
    {
      label: "closed",
      path: `/reschedule/${closed.token}`,
      check: async () => {
        await expect(card(page, "closed")).toContainText("already cancelled");
        await expect(page.locator("body")).not.toContainText(closed.patientName);
      },
    },
    {
      label: "clinic_unavailable",
      path: `/reschedule/${lockedToken}`,
      check: async () => {
        await expect(card(page, "clinic_unavailable").getByRole("heading", { level: 1 })).toHaveText("This clinic's online services are unavailable.");
        await expect(page.locator("body")).not.toContainText(other.tenantName);
        await expect(page.locator("body")).not.toContainText(otherPatient.phone);
      },
    },
    {
      label: "choose",
      path: `/reschedule/${live.token}`,
      check: async () => {
        await chooseStateLoaded(page);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(tenantA.name);
        await expect(page.locator("[data-current-time]")).toContainText("10:00 am");
        await expect(page.locator("body")).not.toContainText(live.patientName);
      },
    },
  ];
  for (const size of widthsFor(testInfo.project.name)) {
    if (size) await page.setViewportSize(size);
    for (const s of states) {
      await asNewVisitor(page);
      await page.goto(s.path);
      await s.check();
      await expectPublicPageClean(page, testInfo, `reschedule-${s.label}`);
    }
  }

  // Success: the first date with a free slot, its first slot, Confirm.
  await page.goto(`/reschedule/${live.token}`);
  await chooseStateLoaded(page);
  const dates = page.locator("#reschedule-date ~ div button");
  const slots = page.locator("#reschedule-time ~ div button");
  for (let i = 0; i < 5 && (await slots.count()) === 0; i++) {
    await dates.nth(i).click();
    await expect(dates.nth(i)).toHaveAttribute("aria-pressed", "true");
    await chooseStateLoaded(page);
  }
  const slot = slots.first();
  await slot.click();
  await expect(slot).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Confirm new time" }).click();
  const done = card(page, "done");
  await expect(done.getByRole("heading", { level: 1 })).toHaveText("Appointment rescheduled");
  await expectPublicPageClean(page, testInfo, "reschedule-done");
  const moved = await visitById(live.visitId);
  expect(moved?.status).toBe("booked");
  expect(new Date(moved!.scheduled_at!).toISOString(), "the visit moved").not.toBe(live.at);

  // The link is single use.
  await page.goto(`/reschedule/${live.token}`);
  await expect(card(page, "gone").getByRole("heading", { level: 1 })).toHaveText("This link can no longer be used");
  await expectPublicPageClean(page, testInfo, "reschedule-gone");

  await expectPublicHeaders(request, `/reschedule/${closed.token}`);
  await expectPublicHeaders(request, "/reschedule/not-a-token");
});
