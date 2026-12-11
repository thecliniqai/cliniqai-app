/**
 * CLQ-16 review fixes in the reminder.scan handler (lib/jobs/internal/handlers/reminder-scan.ts), against a scripted RPC double (no
 * network, no database; the database side is tests/reminders/reminder-limit-db.spec.ts):
 *
 * - The "sent" mark after an emailed warning is checked: a failed mark is retried once (the warning then counts as sent and nothing is
 *   logged); a mark that fails twice, or finds no claim, is logged with codes and the clinic id only (no address, no clinic name).
 * - The owner warnings run before the producer batches and inside their own slice: a producer that uses the whole budget does not keep
 *   them from being sent, and no warning starts once the slice is spent.
 * Synthetic data only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage, EmailSender } from "@/lib/email";
import { log } from "@/lib/log";
import { createReminderScanHandler, sendReminderLimitWarnings } from "@/lib/jobs/internal/handlers/reminder-scan";
import type { JobContext } from "@/lib/jobs/internal/types";

const MONTH = "2026-12-01";
const tenant = (n: number) => `c1600000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const warningRow = (n: number) => ({
  tenant_id: tenant(n),
  threshold: 80,
  month: MONTH,
  sent: 8,
  limit: 10,
  owner_email: `synthetic-owner-${n}@example.test`,
  clinic_name: `Synthetic Clinic ${n}`,
});

type Reply = { data: unknown; error: { code: string; message: string } | null };
type Script = (name: string, args: Record<string, unknown>) => Reply;

/** A JobContext whose `db.rpc` answers from `script` and records every call in order. */
function fakeCtx(script: Script) {
  const calls: { name: string; action: string | null }[] = [];
  const db = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, action: (args.p_action as string | undefined) ?? null });
      const reply = script(name, args);
      return { abortSignal: () => Promise.resolve(reply) };
    },
  };
  const ctx: JobContext = { db: db as never, signal: new AbortController().signal, now: () => new Date("2026-12-11T10:00:00Z") };
  return { ctx, calls };
}

function recorder(onSend?: () => void): { sender: EmailSender; sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return {
    sent,
    sender: {
      provider: "mailpit",
      async send(message) {
        onSend?.();
        sent.push(message);
        return { providerMessageId: `synthetic-${sent.length}` };
      },
    },
  };
}

const ok = (data: unknown): Reply => ({ data, error: null });
const failure: Reply = { data: null, error: { code: "57014", message: "synthetic timeout" } };

afterEach(() => vi.restoreAllMocks());

describe("owner warning: the sent mark is checked", () => {
  it("a failed mark is retried once; when the retry succeeds nothing is logged", async () => {
    let sentCalls = 0;
    const { ctx, calls } = fakeCtx((_name, args) => {
      if (args.p_action === "list") return ok([warningRow(1)]);
      if (args.p_action === "claim") return ok(true);
      if (args.p_action === "sent") return ++sentCalls === 1 ? failure : ok(true);
      return ok(true);
    });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const mail = recorder();
    expect(await sendReminderLimitWarnings(ctx, () => mail.sender)).toBe(1);
    expect(calls.map((c) => c.action)).toEqual(["list", "claim", "sent", "sent"]);
    expect(mail.sent).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a mark that fails twice is logged with codes and the clinic id only; the claim is not released", async () => {
    const { ctx, calls } = fakeCtx((_name, args) => {
      if (args.p_action === "list") return ok([warningRow(2)]);
      if (args.p_action === "claim") return ok(true);
      if (args.p_action === "sent") return failure;
      return ok(true);
    });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const mail = recorder();
    expect(await sendReminderLimitWarnings(ctx, () => mail.sender)).toBe(1);
    expect(calls.map((c) => c.action)).toEqual(["list", "claim", "sent", "sent"]);
    expect(warn).toHaveBeenCalledTimes(1);
    const fields = warn.mock.calls[0][0];
    expect(fields).toEqual({ event: "jobs.reminder_limit_warnings.mark_sent_failed", code: expect.any(String), tenantId: tenant(2) });
    expect(JSON.stringify(fields)).not.toMatch(/synthetic-owner|Synthetic Clinic/);
  });

  it("a mark that finds no claim is logged too (reason claim_missing)", async () => {
    const { ctx } = fakeCtx((_name, args) => {
      if (args.p_action === "list") return ok([warningRow(3)]);
      if (args.p_action === "sent") return ok(false);
      return ok(true);
    });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    await sendReminderLimitWarnings(ctx, () => recorder().sender);
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      { event: "jobs.reminder_limit_warnings.mark_sent_failed", reason: "claim_missing", tenantId: tenant(3) },
    ]);
  });
});

describe("owner warnings are not starved by the producer", () => {
  it("they run before the batches, so a producer that spends the whole budget still leaves them sent", async () => {
    let now = 0;
    const order: string[] = [];
    const { ctx } = fakeCtx((name, args) => {
      if (name === "reminder_scan_system") {
        order.push("batch");
        now += 10_000; // every full batch takes 10 s: the budget is gone after two
        return ok({ seen: 2, queued: 2, skipped: 0 });
      }
      if (args.p_action === "list") return ok([warningRow(4)]);
      return ok(true);
    });
    vi.spyOn(log, "info").mockImplementation(() => {});
    const mail = recorder(() => order.push("email"));
    const handler = createReminderScanHandler({ batch: 2, clock: () => now, email: () => mail.sender });
    const result = await handler.run({} as never, {}, ctx);
    expect(result).toEqual({ outcome: "done" });
    expect(order).toEqual(["email", "batch", "batch"]);
    expect(mail.sent.map((m) => m.to)).toEqual(["synthetic-owner-4@example.test"]);
  });

  it("no warning starts once their slice is spent; the producer still runs", async () => {
    let now = 0;
    let batches = 0;
    const { ctx } = fakeCtx((name, args) => {
      if (name === "reminder_scan_system") {
        batches += 1;
        return ok({ seen: 0, queued: 0, skipped: 0 });
      }
      if (args.p_action === "list") return ok([warningRow(5), warningRow(6), warningRow(7)]);
      return ok(true);
    });
    vi.spyOn(log, "info").mockImplementation(() => {});
    // Each email takes 3 s; the slice is 4 s: the first two start (at 0 s and 3 s), the third (at 6 s) does not.
    const mail = recorder(() => {
      now += 3_000;
    });
    const handler = createReminderScanHandler({ clock: () => now, email: () => mail.sender, warningsBudgetMs: 4_000 });
    await handler.run({} as never, {}, ctx);
    expect(mail.sent.map((m) => m.to)).toEqual(["synthetic-owner-5@example.test", "synthetic-owner-6@example.test"]);
    expect(batches).toBe(1);
  });
});
