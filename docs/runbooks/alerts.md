# Runbook: alerts and the alert drill

V2-15 plan 15-03. Roadmap section 17.1 "queue-lag and dead-letter alerts tested by a drill; lifecycle, reconcile and
retention jobs scheduled and their alerts tested". The drill tool is `scripts/ops/alert-drill.mjs`: `--local` fires
each drilled alert once and clears it on a local stack (`tests/ops/alert-drill.spec.ts` proves it from the database);
`--print` prints the production steps of section 3 and connects to nothing. Run production drills yourself (PO); agents
never run anything against production.

Alerts are rows of `ops.alert_rules` (migration 000039 and later), evaluated by `ops.evaluate_alerts()` every 5 minutes
(pg_cron `ops-evaluate-alerts`): an alert opens in `ops.alerts` when its rule fires, sends one `alert.notify` e-mail per
cooldown, and resolves after two clean evaluations.

## 1. The alerts

| Alert | Fires when | First look | Likely fix |
|---|---|---|---|
| `queue_lag` (rule `queue_lag`; also `queue_oldest_due`) | p95 claim lag of jobs claimed in the last 15 min over 120 s (5+ samples); `queue_oldest_due`: a due job waiting over 5 min | `docs/runbooks/jobs.md` (runner, Vault secret, pg_cron) | check the runner secret pair, the `jobs` cron row, Vercel function errors |
| `dead_letter` (rule `dead_letter`) | a job (not `alert.notify`) died, a message was dead-lettered or a webhook delivery failed in the last 15 min | the dead-letter count and reason codes (no payloads) | fix the provider issue, requeue through the documented RPC, never edit rows |
| backup failure (rule `backup_stale`) | the latest `ops.backup_runs` row failed, or no ok run within 13 h | production: the SNS e-mail "clinicOS production backup FAILED…" or the "no archive in 18 h" CloudWatch alarm (staging: the GitHub issue); `docs/ops/backup-restore.md` §5 | SSM parameters, bucket, age recipients; start an on-demand CodeBuild run |
| heartbeat (FT-03, rule `heartbeat_gap`) | the database keep-alive row is older than its window (420 min) | `ops` heartbeat table | the free project may have paused: unpause in the dashboard, check pg_cron |
| quota (FT-04, rules `quota_critical`, `quota_upgrade_trigger`) | database size, Storage, egress or MAU nears the Free limit | Supabase usage page, `docs/runbooks/free-tier-upgrade.md` triggers | purge, or upgrade early per the triggers |
| billing divergence (rule `billing_divergence`) | the reconcile job corrected a provider/local divergence in the last 24 h (`billing_internal.reconcile_findings` kind `divergence`) | the reconcile findings (counts only) | `docs/runbooks/razorpay-live.md` section 8 |
| `debit_without_gstin` (rule `debit_without_gstin`) | a provider debit (trial end, `funded_until` or period end) is due within 5 days, not comped past it, while `platform_settings.supplier_gstin` is NULL | `docs/runbooks/subscriptions-sql.md#gstin-slip` | `docs/runbooks/uat-slip.md`, refund `uat_tester` |
| lifecycle / retention (rules `runner_stale`, `retention_run_failed`) | the job runner made no ok pass in 5 min, or a retention run failed | `cron.job_run_details` summary (counts) | `docs/runbooks/jobs.md` |

Alerts reach the PO at `OPS_ALERT_EMAIL` (required in production, 15-01) and as GitHub issues for the backup
workflow. Use a mailbox the PO reads daily; test it (section 2).

## 2. Delivery test (once, before UAT)

Send the ops test alert (the `OPS_ALERT_EMAIL` path in `docs/runbooks/error-sink.md`); the message must arrive within five
minutes and must contain only ids and counts. Record the time received.

## 3. Drill (production, PO; `node scripts/ops/alert-drill.mjs --print`)

`--print` gives, for each drilled alert in this order (queue_lag, dead_letter, backup failure, billing divergence,
debit_without_gstin), with at most one open at a time:

1. A precondition query (the rule with its configured parameters must return `f`; `t` means the alert is real: handle
   it, do not drill).
2. The insert of the drill's own synthetic rows, each marked: `ops.jobs` of kind `drill.alert_drill` (dedupe
   `alert-drill:<rule>:*`), an `ops.backup_runs` failed row with `error_code = 'alert_drill'`, a
   `billing_internal.reconcile_findings` row with `details.source = 'alert_drill'`. No clinic data is read or changed.
3. Wait for the next evaluation (up to 5 minutes) and confirm the alert e-mail arrives (subject ending `<SEVERITY> <rule>`).
4. The delete of exactly those rows; the alert resolves within 10 minutes (two clean evaluations).
5. Record the alert name, time fired, time cleared.

`debit_without_gstin` is checked differently in production: its condition needs a clinic with a due debit, and no clinic
is ever created in production, so `--print` gives a `begin ... rollback` block that plants a synthetic clinic, runs the
rule and rolls everything back. Expected `t` while no GSTIN is set (UAT), `f` after G7. Its e-mail path is the same as
the other four.

Heartbeat, quota and lifecycle/retention are not planted by the drill: they are covered by FT-03/FT-04 checks
(`tests/ops/heartbeat-quota-db.spec.ts`) and by section 2's delivery test.

Local rehearsal: `node scripts/ops/alert-drill.mjs --local` against your local stack (it `docker exec`s into the
stack named by `supabase/config.toml`, takes no URL or key, pauses the `ops-evaluate-alerts` and `jobs-kick` cron jobs for
the run and restores them, deletes its synthetic rows and its alerts' `alert.notify` jobs; the resolved alerts stay as
history). Exit 0 = every alert fired and cleared. Other rules are evaluated too, so an unrelated real local condition
(for example `queue_oldest_due` on a stack with no job runner) may open its own alert during the run.

## 4. Verify block (paste back)

```
alert | fired at (IST) | cleared at (IST)
queue_lag | |
dead_letter | |
backup failure | |
billing divergence | |
debit_without_gstin (rolled-back rule check) | t/f |
heartbeat (FT-03 check) | |
quota (FT-04 check) | |
lifecycle/retention missed job | |
ops test e-mail received: yes/no, minutes
(ids and times only; never paste e-mail bodies, addresses or secrets)
```

## 5. After the drill

Drill rows are deleted; the alert history is kept. Repeat the drill after any change to alert thresholds and at each
monthly restore drill (V2-16).
