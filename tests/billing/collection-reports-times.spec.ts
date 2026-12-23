/**
 * CLQ-40: Billing & Reports printed the server's UTC clock ("10:10 AM" for a payment Collections showed at 3:40 pm IST). Every time on the screen is the
 * clinic's (IST): the same text whatever zone the server or the browser runs in. Synthetic data only; no database.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/features/billing/actions", () => ({ getReceiptView: vi.fn() }));
vi.mock("@/features/billing/reports-actions", () => ({}));

import { CollectionReportsView } from "@/components/billing/collection-reports-view";
import { ClinicTimeZoneProvider } from "@/lib/datetime/client";
import type { CollectionReportData } from "@/features/billing/reports-service";
import { clinicDateTextOrDash, clinicDateTimeText, clinicDayMonthText, clinicTimeText, clinicTimeWithSecondsText, NO_INSTANT } from "@/lib/datetime/format";

const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

// 10:10 UTC = 3:40 pm IST.
const AT = "2026-12-22T10:10:00.000Z";

function data(): CollectionReportData {
  return {
    dateRange: { start: "2026-12-22", end: "2026-12-22" },
    summary: { totalCollection: 500, cashTotal: 500, upiTotal: 0, cardTotal: 0, paymentsCount: 1, invoicesCount: 1, averageInvoiceValue: 500, outstandingReceivables: 0 },
    payments: [
      {
        id: "p1",
        kind: "payment",
        amount: 500,
        payment_method: "cash",
        reference_number: null,
        recorded_at: AT,
        invoice_id: "i1",
        invoice_number: "INV/2026-27/00001",
        invoice_status: "paid",
        patient_name: "Synthetic Patient",
        doctor_name: null,
      },
    ],
    listing: { listed: 1, total: 1, truncated: false },
  };
}

describe("clinic-zone time helpers", () => {
  it.each(["UTC", "America/New_York", "Asia/Kolkata", "Pacific/Kiritimati"])("read the instant in the clinic's zone whatever the process zone (%s)", (tz) => {
    process.env.TZ = tz;
    expect(clinicTimeText(AT, "Asia/Kolkata")).toBe("3:40 pm");
    expect(clinicDayMonthText(AT, "Asia/Kolkata")).toBe("22 Dec");
    expect(clinicDateTimeText(AT, "Asia/Kolkata")).toBe("22 Dec 2026, 3:40 pm");
    // Midnight and noon, and a time that is the next day in IST.
    expect(clinicTimeText("2026-12-22T18:30:00Z", "Asia/Kolkata")).toBe("12:00 am");
    expect(clinicDayMonthText("2026-12-22T18:30:00Z", "Asia/Kolkata")).toBe("23 Dec");
    expect(clinicTimeText("2026-12-22T06:30:00Z", "Asia/Kolkata")).toBe("12:00 pm");
  });
});

const Zone = ClinicTimeZoneProvider as React.FC<{ timeZone: string; children?: React.ReactNode }>;

describe("clinic-zone helpers never throw", () => {
  it("print a dash for a missing or unreadable instant, and seconds where a log needs them", () => {
    process.env.TZ = "UTC";
    for (const bad of ["", "not a date", "null"]) {
      expect(clinicTimeText(bad, "Asia/Kolkata")).toBe(NO_INSTANT);
      expect(clinicDateTimeText(bad, "Asia/Kolkata")).toBe(NO_INSTANT);
      expect(clinicDayMonthText(bad, "Asia/Kolkata")).toBe(NO_INSTANT);
    }
    expect(clinicDateTextOrDash(null, "Asia/Kolkata")).toBe(NO_INSTANT);
    expect(clinicDateTextOrDash(AT, "Asia/Kolkata")).toBe("22 Dec 2026");
    expect(clinicTimeWithSecondsText("2026-12-22T10:10:05Z", "Asia/Kolkata")).toBe("3:40:05 pm");
    expect(clinicTimeWithSecondsText("2026-12-22T18:30:09Z", "Asia/Kolkata")).toBe("12:00:09 am");
  });
});

describe("Billing & Reports", () => {
  it("lists the payment at its IST time on a UTC server", () => {
    process.env.TZ = "UTC";
    const html = renderToStaticMarkup(
      React.createElement(Zone, { timeZone: "Asia/Kolkata" }, React.createElement(CollectionReportsView, { initialData: data() })),
    );
    expect(html).toContain("22 Dec • 3:40 pm");
    expect(html).not.toMatch(/10:10/);
  });
});
