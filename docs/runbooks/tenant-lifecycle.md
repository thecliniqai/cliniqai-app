# Runbook: tenant data lifecycle (export, archive, purge)

V2-13c plan 13C-03/13C-04 (SUB-06, SUB-07; SUBSCRIPTIONS_AND_PLANS §6.3-§6.6; roadmap R10). Run by the platform admin from
`/platform/lifecycle`; SQL is the fallback (connect as `postgres`, pass `p_actor => '<admin uuid>'`). Synthetic names in examples.

## States and timers

| Step | When | What happens | Who |
|---|---|---|---|
| Locked (T5-T7) | access ends | `expired`; billing, export and account pages only | automatic (billing tick) |
| Export | any time while trialing/active/past_due/expired/archived | owner: Settings → Plan & billing or the locked page → **Prepare export**; parts in the private `tenant-exports` bucket; download after re-authentication through a 15-minute link; deleted after 30 days | owner |
| T9 − 7 days | archive date − 7 days | an export is queued automatically if none was made in the last 14 days | `tenant.lifecycle` job |
| Archive (T9) | expiry + lock window (30 days) | after a backup reported ok in the last 2 days: `archived`; message history, AI call logs, outbound webhook deliveries and pending jobs deleted; API keys revoked; webhooks disabled; final export if none in 7 days | `tenant.lifecycle` job (rule `tenant_archive`) |
| Purge (T11) | expiry + 180 days, notices sent, export offered | only after a dry run, a fresh backup and the admin's approval of the batch | admin + `tenant.lifecycle` job (rule `tenant_purge`) |
| Owner deletion (T12) | owner request | access ends at once; provider subscription queued for cancel; archive at once; purge eligible after 7 days; still approved per batch | owner, then admin |

## One-time setup after deploy (PO)

1. Approve the two retention rules once (V2-13 machinery; two people: the proposer is the migration):
   `select platform.retention_dry_run_all(p_actor => '<admin>');` then for `tenant_archive` and `tenant_purge`:
   `select platform.approve_retention_rule('<rule>', '<dry run id>', 'reviewed: lifecycle rules', p_actor => '<admin>');`
   Until then the job skips archive and purge (RETENTION_NOT_APPROVED is logged, nothing is deleted).
2. The AWS backup task must honour `ops.backup_requests` (PO action 13C-P2): it lists pending requests, takes an on-demand
   FT-02 dump, and reports with `select public.backup_request_report_system('<request id>', true, 'dump <name>');` as the
   service role. Locally and in CI the job's fake reporter marks requests ok.

## Purge a batch

1. `/platform/lifecycle` → **Dry run purge**. The batch lists each clinic with its row count, files and bytes, whether the three
   pre-purge notices were sent and whether an export exists. A backup request is created for the batch.
2. Review the counts. Type `PURGE <n> CLINICS`, give a reason; if a clinic lacks notices or an export, give an override reason
   (recorded in the audit trail). **Approve purge**.
3. The batch waits until its backup is reported ok after the dry run. Then **Run lifecycle now** (or wait for the daily run):
   the job deletes the clinics' rows step by step (resumable), queues their files for deletion, writes the tombstone and the
   deletion certificate, and emails the owner "Data permanently deleted".
4. The certificates list shows each purged clinic with its counts and the backup note ("Copies may persist in encrypted backups
   for up to 30 days").

What survives (SUB §6.6): the `tenants` row (name and `purged_at` only), `tenant_subscriptions` (status `purged`),
`subscription_events`, `saas_invoices`, `saas_payments`, `platform_audit_log`, `deletion_certificates`. Their own retention rules
apply (V2-13 / 13b registry).

## Stop or undo

- A dry-run or approved batch can be cancelled from the page (**Cancel batch**). A running batch is not stopped halfway; if a purge
  must be stopped, suspend the rule: `select platform.suspend_retention_rule('tenant_purge', 'reason', p_actor => '<admin>');`.
- Re-purchase during the archive window restores the clinic at once (D-10); derived data stays deleted.
- A purge cannot be undone. Restoring from the pre-purge backup is a restore drill, not a product feature (`backup-restore.md`).

## Checks

```sql
select status, count(*) from public.purge_batches group by 1;
select count(*) from ops.backup_requests where status = 'pending';
select clinic_name, purged_at, storage_objects from public.deletion_certificates order by purged_at desc limit 5;
```
