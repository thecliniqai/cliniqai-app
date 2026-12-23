import "server-only";

import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/db/types";
import { publicEnv } from "@/lib/env";
import { serverEnv } from "@/lib/env-server";
import { log } from "@/lib/log";

/**
 * The one service-role client factory (V2-03 03-02, P1-34, ADR-0005 D2). The service role bypasses RLS, so it is
 * reachable only from the paths ADR-0005 allows (`lib/jobs/**` internals, `features/<domain>/system.ts`,
 * `app/api/{jobs,webhooks}/**`); the exception register is empty since V2-12A 12A-05 removed its last entry (`/api/v1`,
 * P1-37: one anon-granted definer RPC per endpoint). V2-04 04-03a deleted `lib/messaging/dispatcher.ts` and the `cron.dispatch_communications`
 * reason with its route; 04-03b deleted `lib/webhooks/outbox.ts`, the `/api/cron/webhooks` route and the `cron.webhooks`
 * reason; 04-03c dropped the `app/api/cron/**`, `lib/messaging/dispatcher.ts`, `lib/webhooks/**` register entries.
 * `app/api/auth/send-email/route.ts` reaches the service role only through `features/auth/system` (proposed A3).
 * 03-04 enforces that list in ESLint.
 *
 * Every call names a closed {@link SystemDbReason} and writes exactly one log line
 * `{ event: "db.system_acquired", reason, module }`: the reason and its owning module only, never tenant data or PHI.
 * A reason outside the closed set (a cast, `any`) throws before any client exists. Request-path code never falls back
 * to this client when its own client fails (ADR-0005 D2).
 */

/** Each reason a system client may be acquired for, mapped to the module that owns the call site. */
export const REASON_OWNER = {
  "webhook.messaging_inbound": "app/api/webhooks/messaging",
  // V2-13b 13B-01 (SUB §10.1): the Razorpay webhook records a verified event (and its sync job) after the signature check.
  "webhook.razorpay_inbound": "app/api/webhooks/razorpay",
  // V2-13b 13B-02 (D-4): the owner checkout actions store the created provider subscription and apply provider truth (after the
  // session, role and clinic checks in features/subscriptions/commands.ts).
  "billing.owner_checkout": "features/subscriptions/system",
  // V2-13c 13C-03 (D-7): the owner's export download signs a 15-minute URL for a part of the private tenant-exports bucket, after the
  // session, recent authentication and tenant_export_download checks in app/api/billing/export/[id]/route.ts.
  "billing.export_sign": "features/subscriptions/system",
  // V2-04 04-02: the job runner pass (`runJobs` in lib/jobs/internal/runner.ts claims and finishes jobs through it).
  "jobs.run": "app/api/jobs/run",
  "share.sign": "features/sharing/system",
  "share.receipt_pdf": "features/sharing/system",
  // CLQ-43: the `/r/<token>` page-1 preview reads the object the link would sign (the same checks), for the server-side rasteriser.
  "share.preview": "features/sharing/system",
  "share.reschedule_notify": "features/sharing/system",
  "billing.record_payment_system": "features/billing/system",
  // V2-04 04-03c (R-43, proposed ADR-0005 A3): the Send Email hook's shared webhook-id record, after the signature check.
  "auth.send_email_hook": "features/auth/system",
  // V2-05 05-07b (R-44, proposed ADR-0005 A4): invite acceptance creates or completes the invitee's account through the
  // Auth admin API and redeems the invitation for it, reached only through features/auth/invite-flows.ts after the
  // token, Turnstile, password-policy and Pwned Passwords checks.
  "auth.invite_accept": "features/auth/system",
  // V2-13c 13C-02 (D-14, proposed ADR-0005 A6): the platform portal's assisted TOTP reset deletes a clinic member's factors through
  // the Auth admin API, reached only through features/platform/actions.ts after the admin check and the audited
  // platform.reset_member_mfa_record RPC (which answers the factor ids).
  "platform.member_mfa_reset": "features/platform/system",
} as const satisfies Record<string, string>;

export type SystemDbReason = keyof typeof REASON_OWNER;
export type SystemDb = ReturnType<typeof createClient<Database>>;

export const SYSTEM_DB_EVENT = "db.system_acquired";

let cached: { url: string; key: string; client: SystemDb } | null = null;

export function isSystemDbReason(value: unknown): value is SystemDbReason {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(REASON_OWNER, value);
}

export function getSystemDb(reason: SystemDbReason): SystemDb {
  if (!isSystemDbReason(reason)) {
    throw new Error("getSystemDb: unknown reason");
  }

  const key = serverEnv().SUPABASE_SECRET_KEY;
  if (!key) {
    throw new Error("SUPABASE_SECRET_KEY is required for the system client");
  }
  const url = publicEnv.NEXT_PUBLIC_SUPABASE_URL;

  if (!cached || cached.url !== url || cached.key !== key) {
    cached = {
      url,
      key,
      client: createClient<Database>(url, key, {
        auth: { autoRefreshToken: false, persistSession: false },
      }),
    };
  }

  log.info({ event: SYSTEM_DB_EVENT, reason, module: REASON_OWNER[reason] });
  return cached.client;
}
