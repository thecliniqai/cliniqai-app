/**
 * The job handler registry (V2-04 04-02). `/api/jobs/run` claims exactly the kinds returned here, so a kind without a
 * handler is never claimed by a deployment that cannot run it. Later plans add their kinds (04-03a `message.send`,
 * 04-03b `webhook.deliver`, 04-03c, 04-04 `alert.notify`). Drill kinds are included only when `JOBS_DRILL_ENABLED` is true (R-32).
 */
import { serverEnv } from "@/lib/env-server";
import { ALERT_NOTIFY_HANDLERS } from "./handlers/alert-notify";
import { AUDIT_SEAL_HANDLERS } from "./handlers/audit-seal";
import { BILLING_HOUSEKEEPING_HANDLERS } from "./handlers/billing-housekeeping";
import { BILLING_LIFECYCLE_HANDLERS } from "./handlers/billing-lifecycle";
import { BILLING_REFUND_HANDLERS } from "./handlers/billing-refund";
import { BILLING_SYNC_HANDLERS } from "./handlers/billing-sync";
import { DRILL_HANDLERS } from "./handlers/drill";
import { EMAIL_INVITE_HANDLERS } from "./handlers/email-invite";
import { MESSAGE_REPLY_UNMATCHED_HANDLERS } from "./handlers/message-reply-unmatched";
import { MESSAGE_SEND_HANDLERS } from "./handlers/message-send";
import { PRIVACY_EXECUTE_HANDLERS } from "./handlers/privacy-execute";
import { REMINDER_SCAN_HANDLERS } from "./handlers/reminder-scan";
import { RETENTION_SWEEP_HANDLERS } from "./handlers/retention-sweep";
import { STORAGE_DELETE_HANDLERS } from "./handlers/storage-delete";
import { TENANT_EXPORT_HANDLERS } from "./handlers/tenant-export";
import { TENANT_LIFECYCLE_HANDLERS } from "./handlers/tenant-lifecycle";
import { WEBHOOK_DELIVER_HANDLERS } from "./handlers/webhook-deliver";
import type { HandlerMap } from "./types";

/**
 * The production handlers. 04-03a: `message.send`; 04-03b: `webhook.deliver`; 04-03c: `message.reply_unmatched`;
 * 04-04: `alert.notify`; V2-05 05-07b: `email.invite`; V2-12A 12A-04: `reminder.scan`; V2-13: `audit.seal`, `retention.sweep`,
 * `privacy.execute`, `storage.delete`; V2-13b: `billing.sync_subscription`, `billing.housekeeping`, `billing.tick`, `billing.reconcile`,
 * `billing.notify`; 13B-07: `billing.refund`, `billing.sync_refund`; V2-13c: `tenant.export`, `tenant.lifecycle`.
 */
const PRODUCTION_HANDLERS: HandlerMap = {
  ...ALERT_NOTIFY_HANDLERS,
  ...AUDIT_SEAL_HANDLERS,
  ...BILLING_HOUSEKEEPING_HANDLERS,
  ...BILLING_LIFECYCLE_HANDLERS,
  ...BILLING_REFUND_HANDLERS,
  ...BILLING_SYNC_HANDLERS,
  ...EMAIL_INVITE_HANDLERS,
  ...MESSAGE_SEND_HANDLERS,
  ...MESSAGE_REPLY_UNMATCHED_HANDLERS,
  ...PRIVACY_EXECUTE_HANDLERS,
  ...REMINDER_SCAN_HANDLERS,
  ...RETENTION_SWEEP_HANDLERS,
  ...STORAGE_DELETE_HANDLERS,
  ...TENANT_EXPORT_HANDLERS,
  ...TENANT_LIFECYCLE_HANDLERS,
  ...WEBHOOK_DELIVER_HANDLERS,
};

export function getJobHandlers(): HandlerMap {
  return {
    ...PRODUCTION_HANDLERS,
    ...(serverEnv().JOBS_DRILL_ENABLED ? DRILL_HANDLERS : {}),
  };
}
