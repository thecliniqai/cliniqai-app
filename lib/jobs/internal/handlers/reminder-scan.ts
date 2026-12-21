/**
 * Job kind `reminder.scan` (V2-12A 12A-04; P1-14, PO-8, D-7). One tenant-less job per 5-minute slot, enqueued by pg_cron
 * (`reminder-scan` → `ops.enqueue_reminder_scan()`, migration 000162) with an empty payload and dedupe key
 * `reminder-scan:<slot>`, so a late or repeated tick never adds a second scan.
 *
 * Calls `reminder_scan_system(p_now, 200)` (service role) in batches until a batch comes back short (nothing else is due)
 * or the scan's time budget is spent. Each batch is one transaction of `private.produce_appointment_reminders`: it
 * inserts the reminder rows (unique per visit, window and appointment time, so concurrent scans make one row) and queues
 * the WhatsApp messages through the governed writer; the `message.send` jobs those rows create do the sending.
 * `p_now` is the runner's clock (`ctx.now()`), which the specs move to a chosen instant (time travel).
 *
 * Budget: the runner starts a job only while its bound plus margins fits in the pass (25 s, run-config.ts), so the bound is
 * 20 s and a new batch starts only in the first 18 s. Work left over is picked up by the next slot's scan: a window stays
 * due for 30 minutes. A failed RPC retries the job (2 attempts) with a fixed code; nothing here logs patient data.
 *
 * CLQ-16 (PO 2026-12-11): the owner warnings run first, inside their own slice (REMINDER_WARNINGS_BUDGET_MS of the bound), so a long
 * producer run can never starve them; the batches then get the rest of the budget (leftover reminders are picked up by the next slot, a
 * warning not started by the next scan). `reminder_limit_warnings_system('list')` names the clinics at 80 % (below the limit) or 100 % of
 * this month's appointment-reminder limit whose warning is not sent yet; each is claimed first (the (clinic, month, threshold) row is the
 * dedupe, so two scans never both send), emailed to the clinic's active owner, then marked sent (retried once; a mark that still fails is
 * logged with codes only, and the claim turns claimable again after 30 minutes, the email's idempotency key keeping a provider-side
 * duplicate out); a failed send releases the claim, so the next scan (5 minutes later) tries again. A warning never fails or retries the
 * scan itself. The email carries counts and the clinic name only.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import { getEmailSender, type EmailSender } from "@/lib/email";
import { renderReminderLimitNotice } from "@/lib/email/templates/reminder-limit-notice";
import type { HandlerResult, JobContext, JobHandler } from "../types";

export const REMINDER_SCAN_KIND = "reminder.scan";
/** Visits per producer call (12A-04 plan: batches of 200). */
export const REMINDER_SCAN_BATCH = 200;
/** The handler's bound; must leave the runner's margins inside its 25 s pass. */
export const REMINDER_SCAN_MAX_MS = 20_000;
/** No batch starts after this much of the bound is spent. */
export const REMINDER_SCAN_BUDGET_MS = 18_000;
/** The owner warnings' slice at the start of the scan: no warning starts after this much of the bound is spent. */
export const REMINDER_WARNINGS_BUDGET_MS = 4_000;

const EMPTY = z.object({}).strict();
type Payload = z.infer<typeof EMPTY>;

const BATCH_RESULT = z.object({
  seen: z.number().int().min(0),
  queued: z.number().int().min(0),
  skipped: z.number().int().min(0),
});

export interface ReminderScanOptions {
  batch?: number;
  budgetMs?: number;
  /** Wall clock for the budget (tests); the scan instant itself is `ctx.now()`. */
  clock?: () => number;
  /** The owner-warning sender (tests pass a recording one); the configured sender otherwise. */
  email?: () => EmailSender;
  /** The owner warnings' slice (tests). */
  warningsBudgetMs?: number;
}

export interface WarningOptions {
  /** Wall clock for the slice (tests). */
  clock?: () => number;
  /** No new warning starts once this much time has passed since the call (no bound when omitted). */
  budgetMs?: number;
}

const WARNINGS = z.array(
  z.object({
    tenant_id: z.string().uuid(),
    threshold: z.union([z.literal(80), z.literal(100)]),
    month: z.string().regex(/^\d{4}-\d{2}-01$/),
    sent: z.number().int().min(0),
    limit: z.number().int().min(0),
    owner_email: z.string().nullable(),
    clinic_name: z.string().nullable(),
  }),
);

/** CLQ-16: claim, send and mark each due owner warning; returns how many were sent. Never throws. */
export async function sendReminderLimitWarnings(
  ctx: JobContext,
  emailOf: () => EmailSender,
  options: WarningOptions = {},
): Promise<number> {
  const clock = options.clock ?? (() => Date.now());
  const started = clock();
  const budgetMs = options.budgetMs ?? Number.POSITIVE_INFINITY;
  const at = ctx.now().toISOString();
  const call = (action: string, row?: { tenant_id: string; month: string; threshold: number }) =>
    ctx.db
      .rpc("reminder_limit_warnings_system", {
        p_action: action,
        p_tenant: (row?.tenant_id ?? null) as never,
        p_month: (row?.month ?? null) as never,
        p_threshold: (row?.threshold ?? null) as never,
        p_now: at,
      })
      .abortSignal(ctx.signal);
  const listed = await call("list");
  if (listed.error) {
    log.warn({ event: "jobs.reminder_limit_warnings.list_failed", code: errorTag(listed.error) });
    return 0;
  }
  const rows = WARNINGS.safeParse(listed.data);
  if (!rows.success) {
    log.warn({ event: "jobs.reminder_limit_warnings.bad_list" });
    return 0;
  }
  let sent = 0;
  for (const row of rows.data) {
    if (ctx.signal.aborted || clock() - started >= budgetMs) break;
    if (!row.owner_email) continue;
    const claimed = await call("claim", row);
    if (claimed.error || claimed.data !== true) continue;
    try {
      const message = renderReminderLimitNotice({
        threshold: row.threshold,
        clinicName: row.clinic_name ?? "Your clinic",
        month: row.month,
        sent: row.sent,
        limit: row.limit,
      });
      await emailOf().send(
        { to: row.owner_email, ...message },
        { signal: ctx.signal, idempotencyKey: `reminder-limit:${row.tenant_id}:${row.month}:${row.threshold}` },
      );
      sent += 1;
    } catch (err) {
      log.warn({ event: "jobs.reminder_limit_warnings.send_failed", code: errorTag(err) });
      await call("release", row);
      continue;
    }
    // The email went: record it. One retry; a mark that still fails is logged (codes and the clinic id only) and the stale claim is
    // retried after 30 minutes, where the idempotency key keeps the provider from sending the same email twice.
    let marked = await call("sent", row);
    if (marked.error) marked = await call("sent", row);
    if (marked.error) {
      log.warn({ event: "jobs.reminder_limit_warnings.mark_sent_failed", code: errorTag(marked.error), tenantId: row.tenant_id });
    } else if (marked.data !== true) {
      // The claim was gone (released, or taken over after 30 minutes): nothing was marked; say so instead of passing silently.
      log.warn({ event: "jobs.reminder_limit_warnings.mark_sent_failed", reason: "claim_missing", tenantId: row.tenant_id });
    }
  }
  return sent;
}

export function createReminderScanHandler(options: ReminderScanOptions = {}): JobHandler<Payload> {
  const batch = options.batch ?? REMINDER_SCAN_BATCH;
  const budgetMs = options.budgetMs ?? REMINDER_SCAN_BUDGET_MS;
  const clock = options.clock ?? (() => Date.now());
  const emailOf = options.email ?? (() => getEmailSender());
  const warningsBudgetMs = options.warningsBudgetMs ?? REMINDER_WARNINGS_BUDGET_MS;
  return {
    schema: EMPTY,
    maxDurationMs: REMINDER_SCAN_MAX_MS,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const started = clock();
      const totals = { queued: 0 };
      // CLQ-16 review fix: the owner warnings first, inside their own slice, so the producer loop can never starve them.
      const warned = ctx.signal.aborted ? 0 : await sendReminderLimitWarnings(ctx, emailOf, { clock, budgetMs: warningsBudgetMs });
      for (;;) {
        if (ctx.signal.aborted) break;
        const { data, error } = await ctx.db
          .rpc("reminder_scan_system", { p_now: ctx.now().toISOString(), p_limit: batch })
          .abortSignal(ctx.signal);
        if (error) {
          return { outcome: "retry", code: `reminder_scan_failed:${errorTag(error)}`.slice(0, 64) };
        }
        const parsed = BATCH_RESULT.safeParse(data);
        if (!parsed.success) return { outcome: "retry", code: "reminder_scan_bad_result" };
        totals.queued += parsed.data.queued;
        // A short batch: nothing else is due now.
        if (parsed.data.seen < batch) break;
        if (clock() - started >= budgetMs) break;
      }
      log.info({ event: "jobs.reminder_scan.completed", count: totals.queued, durationMs: clock() - started });
      if (warned > 0) log.info({ event: "jobs.reminder_limit_warnings.sent", count: warned });
      return { outcome: "done" };
    },
  };
}

export const REMINDER_SCAN_HANDLERS = {
  [REMINDER_SCAN_KIND]: createReminderScanHandler() as JobHandler<unknown>,
};
