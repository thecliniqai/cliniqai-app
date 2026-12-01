# V2-13 DPDP lifecycle: summary

Merged as PR #42 (`f547b5513f7aa45d55487f27b65a66c65266c5ae`, CI 46528562511). Executor: Claude as CTO delegate. Gate G4: an isolated review (Sonnet), an adversarial review
(Opus), one fix round (13-05a), and the isolated reviewer's check of the dry-run report before the approval record. Decisions, review
triage and runs are in `13-NOTES.md`.

## What shipped

- **Tamper-evident audit (P2-11), migration 000176:**
  - `audit_logs`, `platform_audit_log` and `ops.audit_seals` refuse UPDATE, DELETE and TRUNCATE for every role, service_role included.
  - The only way through is `private.retention_execute`, which uses a per-transaction token.
  - Every row carries a hash, and each clinic and IST day gets a chained seal.
  - The nightly `audit.seal` job verifies the last 7 days; the `audit_seal_mismatch` alert is critical.
- **Retention registry (P1-17), migration 000177:**
  - 20 rules: the adopted schedule (DATA_HANDLING §5, V2-13 update).
  - Each rule is a private executor with one candidate set for both its dry run and its live run.
  - Rules are seeded dry_run.
  - The daily `retention.sweep` resumes run by run and claims rows with FOR UPDATE SKIP LOCKED.
  - The clinic's clinical retention is configurable from 3 to 10 years (default 7).
  - Minors are kept until age 21, and a patient is kept until 8 years after their newest invoice.
  - Housekeeping moved here from `ops.cleanup` and `ai_housekeeping` (12B FF-2).
- **Privacy requests and restriction (P1-11, P1-12 remainder), migration 000178:**
  - New permissions `privacy:request` and `privacy:decide`.
  - Requests carry a 30-day due date. The owner decides restrict, erase or reject; other request kinds are fulfilled or rejected.
  - A restricted patient is hidden from every role but the owner: 21 tables, child rows, storage objects and share links.
  - The restricted record is read-only and the patient is never messaged.
  - Restricted patients are excluded from API v1, webhooks, duplicate search and inbound replies.
  - Guardian consent applies for minors.
- **Purge execution, migration 000179:**
  - Approval comes from a dry run under 7 days old, by a platform admin who is not the proposer (`platform.approve_retention_rule`).
  - Rules can be suspended.
  - A live run that exceeds twice its approved count suspends its rule.
  - Erasure runs through the `privacy.execute` job, with a 24-hour cool-off when the owner both requested and decided it.
  - Storage objects go through the `ops.storage_deletions` queue and the `storage.delete` job.
  - Alerts for failed runs and stuck deletions.
  - 12A forward-fix: `api_key_usage_daily` is read-only for members.
- **Staff UI:**
  - The `/settings/privacy` register: overdue count, URL filters, decide dialog, retention setting.
  - On the record's Consent tab: the privacy card (record, withdraw, decide, lift) and the restricted banner.

## Evidence

- pgTAP: 108 files, 11916 tests (FLOOR 11916). New files: audit_tamper, retention_registry, privacy_requests, patient_restriction_rls,
  purge_execution, each with its fails-without proof.
- Vitest: `tests/privacy/lifecycle-jobs-db.spec.ts` covers two concurrent runners, the local Storage API, and the SKIP LOCKED fails-without.
- e2e: `tests/e2e/privacy/{restriction,erasure}.spec.ts` on desktop-chrome, pixel-7 and iphone-15, with axe at 360/820/1280.
- Dry-run report: `evidence/retention-dry-run.json` (all 20 rules match the synthetic fixture). The isolated reviewer answered
  "APPROVE THE HOUSEKEEPING RULES: yes".
- Approval record: `13-APPROVAL.md`, generated from the database rows (12 D-3 housekeeping rules approved on the local stack).

## Decisions for the PO (adopted by delegation; details in 13-NOTES)

- **C-1:** retention never rewrites a sealed clinical row. At the horizon only the identity is anonymised and the files are deleted.
- **D-13:** an erasure before the horizon keeps the patient's files under the clinical legal hold (PO action P-3).
- **D-15:** a tenant delete cascades that clinic's audit trail. This is an accepted residual until V2-13c (P-4).
- **D-18:** housekeeping runs only after the PO approves it in production (P-1).
- **D-30:** the new nav entry "Privacy" under Settings (P-5).

## Forward-fix items

- FF-1: overdue privacy requests on the owner's Today.
- FF-2: full-history seal verification in V2-14.
- FF-3: tenant purge and deletion certificate in V2-13c.
- FF-4: re-seal when a non-null column is added to audit_logs.
- FF-5: pin the share-link origin at send time (12A item).
