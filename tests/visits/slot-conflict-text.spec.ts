/**
 * V2-07 07-04a G-4: the overbook dialog says WHY the slot is not free. The booking drawer passes `error.reason` (SLOT_TAKEN,
 * SLOT_OFF_DUTY, SLOT_BLOCKED) and the dialog's text comes from `overbookCauseText`, so each cause reads differently and an
 * unknown reason falls back to the taken-slot text. Pure data: no rendering needed.
 */
import { describe, expect, it } from "vitest";
import { SLOT_CONFLICT_REASONS, isSlotConflictReason, overbookCauseText, warningFlags, warningText } from "@/features/visits/slot-conflicts";

describe("overbookCauseText", () => {
  it("has its own title, headline, detail and question for each of the three causes", () => {
    const texts = SLOT_CONFLICT_REASONS.map((reason) => overbookCauseText(reason));
    for (const field of ["title", "headline", "question"] as const) {
      expect(new Set(texts.map((t) => t[field])).size, field).toBe(SLOT_CONFLICT_REASONS.length);
    }
    expect(new Set(texts.map((t) => t.detail("11:00 on 2031-03-04"))).size).toBe(SLOT_CONFLICT_REASONS.length);
  });

  it("names the cause: taken, outside the doctor's hours, blocked", () => {
    expect(overbookCauseText("SLOT_TAKEN").title).toBe("Slot Already Booked");
    expect(overbookCauseText("SLOT_OFF_DUTY").headline).toMatch(/outside the doctor's working hours/);
    expect(overbookCauseText("SLOT_OFF_DUTY").detail("11:00")).toContain("11:00");
    expect(overbookCauseText("SLOT_BLOCKED").headline).toMatch(/blocked/);
  });

  it("reads an unknown or missing reason as a taken slot, and every conflict reason is one the drawer treats as a conflict", () => {
    expect(overbookCauseText(undefined)).toBe(overbookCauseText("SLOT_TAKEN"));
    expect(overbookCauseText("SOMETHING_ELSE")).toBe(overbookCauseText("SLOT_TAKEN"));
    for (const reason of SLOT_CONFLICT_REASONS) expect(isSlotConflictReason(reason)).toBe(true);
  });
});

describe("warningText (CLQ-9: one combined warning before the confirm)", () => {
  const base = { doctor: "Dr. Synthetic", time: "11:00", date: "2031-03-04", hours: "10:00 am to 1:00 pm and 5:00 pm to 9:00 pm" };
  const none = { outside: false, blocked: false, booked: 0 };

  it("outside hours only: names the doctor and the day's hours, Book anyway / Move anyway", () => {
    const t = warningText({ ...base, ...none, outside: true, time: "15:00" }, "Book");
    expect(t.title).toBe("Outside Doctor's Hours");
    expect(t.lines).toEqual(["Outside Dr. Synthetic's hours (10:00 am to 1:00 pm and 5:00 pm to 9:00 pm)."]);
    expect(t.question).toBe("Book anyway?");
    expect(t.confirmLabel).toBe("Book anyway");
    expect(warningText({ ...base, ...none, outside: true }, "Move").confirmLabel).toBe("Move anyway");
  });

  it("taken only: the count and the time, Confirm overbooking", () => {
    const t = warningText({ ...base, ...none, booked: 2 }, "Book");
    expect(t.title).toBe("Slot Already Booked");
    expect(t.lines).toEqual(["2 appointments are already booked at 11:00 am."]);
    expect(t.confirmLabel).toBe("Confirm overbooking");
    expect(warningText({ ...base, ...none, booked: 1 }, "Book").lines).toEqual(["1 appointment is already booked at 11:00 am."]);
  });

  it("outside hours and taken: two lines (outside first), the taken title", () => {
    const t = warningText({ ...base, ...none, outside: true, booked: 1 }, "Book");
    expect(t.title).toBe("Slot Already Booked");
    expect(t.lines).toHaveLength(2);
    expect(t.lines[0]).toContain("Outside Dr. Synthetic's hours");
    expect(t.lines[1]).toBe("1 appointment is already booked at 11:00 am.");
  });

  it("blocked only: Doctor Unavailable, Book anyway / Move anyway", () => {
    const t = warningText({ ...base, ...none, blocked: true }, "Move");
    expect(t.title).toBe("Doctor Unavailable");
    expect(t.lines).toEqual(["A schedule block covers 11:00 am."]);
    expect(t.question).toBe("Move anyway?");
    expect(t.confirmLabel).toBe("Move anyway");
    expect(warningText({ ...base, ...none, blocked: true }, "Book").confirmLabel).toBe("Book anyway");
  });

  it("the confirm flags clear exactly the warned causes (G-1)", () => {
    expect(warningFlags({ ...base, outside: true, blocked: false, booked: 0 })).toEqual({ overbook: false, offDuty: true, block: false });
    expect(warningFlags({ ...base, outside: false, blocked: true, booked: 3 })).toEqual({ overbook: true, offDuty: false, block: true });
  });
});
