/**
 * Job kind `tenant.lifecycle` (V2-13c 13C-04; SUB-07, SUB §6.3 T9/T11/T12, §10.2 `tenant.archive` / `tenant.purge`; D-5). Enqueued
 * daily by pg_cron (`tenant-lifecycle`, dedupe per IST day) and by the portal's "Run lifecycle now". One run:
 *
 *   1. `prepare`: asks for an on-demand backup (ops.backup_requests) for every archive due within a day and queues the T9 − 7 days
 *      export. In the local tiers (development/test/e2e/ci) the fake backup reporter marks pending requests ok at once (D-5: the
 *      AWS backup task reports them on staging and production);
 *   2. `archive`: the tenant_archive retention rule (archived, derived data deleted) for due clinics with a fresh backup;
 *   3. `purge`: the tenant_purge retention rule, one bounded step at a time while time is left, for approved batches whose
 *      backup was reported after their dry run; the rule itself must be approved (V2-13 platform.approve_retention_rule);
 *   4. `notices`: "Data permanently deleted" to the owner address captured at the dry run, then the address is cleared.
 *
 * A rule that is not approved yet (RETENTION_NOT_APPROVED) is skipped, not retried. Nothing of a clinic's data is logged.
 */
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import { serverEnv } from "@/lib/env-server";
import { getEmailSender, type EmailSender } from "@/lib/email";
import { renderDataPurged } from "@/lib/email/templates/billing-notice";
import type { HandlerResult, JobContext, JobHandler } from "../types";

export const TENANT_LIFECYCLE_KIND = "tenant.lifecycle";
const MAX_MS = 50_000;
const PURGE_BUDGET_MS = 35_000;
const LOCAL_TIERS = new Set(["development", "test", "e2e", "ci"]);

type Db = JobContext["db"];

const NOTICES = z.array(
  z.object({ id: z.string().uuid(), email: z.string().email(), clinic_name: z.string(), purged_at: z.string(), rows: z.number(), objects: z.number() }),
);

export interface TenantLifecycleOptions {
  email?: () => EmailSender;
  /** The fake backup reporter (local tiers); defaults to the APP_ENV rule. */
  fakeBackups?: boolean;
}

async function step(db: Db, action: string, now: Date, extra: { limit?: number; ids?: string[] } = {}) {
  return db.rpc("tenant_lifecycle_system", {
    p_action: action,
    p_now: now.toISOString(),
    p_limit: (extra.limit ?? 500) as never,
    p_ids: (extra.ids ?? null) as never,
  });
}

const notApproved = (error: { message?: string } | null) => error?.message === "RETENTION_NOT_APPROVED";

export function createTenantLifecycleHandler(options: TenantLifecycleOptions = {}): JobHandler<Record<string, never>> {
  return {
    schema: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
    maxDurationMs: MAX_MS,
    async run(_job, _payload, ctx): Promise<HandlerResult> {
      const started = Date.now();
      const prepared = await step(ctx.db, "prepare", ctx.now());
      if (prepared.error) return { outcome: "retry", code: `lifecycle_prepare:${errorTag(prepared.error)}`.slice(0, 64) };
      const fake = options.fakeBackups ?? LOCAL_TIERS.has(serverEnv().APP_ENV);
      if (fake) {
        const pending = z.array(z.string().uuid()).safeParse((prepared.data as { pending_backups?: unknown })?.pending_backups);
        for (const id of pending.success ? pending.data : []) {
          await ctx.db.rpc("backup_request_report_system", { p_id: id, p_ok: true, p_note: "local fake reporter" });
        }
      }

      const archived = await step(ctx.db, "archive", ctx.now(), { limit: 20 });
      if (archived.error && !notApproved(archived.error)) {
        return { outcome: "retry", code: `lifecycle_archive:${errorTag(archived.error)}`.slice(0, 64) };
      }

      let purgeSteps = 0;
      while (Date.now() - started < PURGE_BUDGET_MS && !ctx.signal.aborted) {
        const purged = await step(ctx.db, "purge", ctx.now(), { limit: 500 });
        if (purged.error) {
          if (notApproved(purged.error)) break;
          return { outcome: "retry", code: `lifecycle_purge:${errorTag(purged.error)}`.slice(0, 64) };
        }
        purgeSteps += 1;
        if ((purged.data as { more?: unknown } | null)?.more !== true) break;
      }

      const listed = await step(ctx.db, "notices", ctx.now());
      const notices = NOTICES.safeParse(listed.data);
      const done: string[] = [];
      for (const n of notices.success ? notices.data : []) {
        try {
          const message = renderDataPurged({ clinicName: n.clinic_name, certificateId: n.id, rows: n.rows, objects: n.objects, purgedAt: n.purged_at });
          await (options.email ?? (() => getEmailSender()))().send({ to: n.email, ...message }, { signal: ctx.signal, idempotencyKey: `tenant-purged:${n.id}` });
          done.push(n.id);
        } catch (err) {
          log.warn({ event: "jobs.tenant_lifecycle.notice_failed", code: errorTag(err) });
        }
      }
      if (done.length > 0) await step(ctx.db, "noticed", ctx.now(), { ids: done });
      log.info({ event: "jobs.tenant_lifecycle.completed", count: purgeSteps });
      return { outcome: "done" };
    },
  };
}

export const TENANT_LIFECYCLE_HANDLERS = { [TENANT_LIFECYCLE_KIND]: createTenantLifecycleHandler() };
