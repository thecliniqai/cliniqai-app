#!/usr/bin/env bash
# Production backup job entrypoint (environments plan C9; PO decision D6 2026-12-21: Google Cloud Storage asia-south1,
# separate GCP project). Runs inside the Cloud Run job `clinicos-backup` (ops/backup/production/setup.sh), never on a
# GitHub-hosted runner: this repository and its Actions logs are public.
#
# Environment of the job (setup.sh `deploy`):
#   secrets (Secret Manager, mounted as variables; values never printed):
#     PRODUCTION_BACKUP_DB_URL   Supabase **Session pooler** URL for postgres.<ref> (port 5432, IPv4), with password
#     STORAGE_S3_KEY_ID / STORAGE_S3_SECRET   production Supabase Storage S3 access key (read for the Storage sync)
#   plain variables (no secret):
#     BACKUP_GCS_BUCKET, BACKUP_AGE_RECIPIENTS (two age1... PUBLIC keys, comma separated), STORAGE_S3_REGION,
#     SUPABASE_PROJECT_REF_PRODUCTION, SUPABASE_PROJECT_REF_STAGING, SUPABASE_PROJECT_REF_DEMO
#   FORCE_FAIL=1 (only as an execution override) = the failed-run drill: exit 64 before any connection.
#
# 1. scripts/staging/target-guard.mjs --env production: the URL must be the production project (not staging's or
#    demo's ref, no loopback/IP/query re-targeting); it is re-serialised with TLS required and without its password,
#    and the password goes to PGPASSWORD (never in any argv). The raw URL variable is then removed.
# 2. ops/backup/backup.sh with BACKUP_ENV=production, BACKUP_TARGET=gcs, OPS_NATIVE_TOOLS=1 (image's pg_dump/psql 17,
#    AWS CLI, age, Supabase CLI): dump + Storage sync -> manifest -> age to every recipient -> create-only GCS upload ->
#    counts-only ops.backup_runs row (status, size, duration, digest, counts; no row data, no object names).
# Exit: backup.sh's code (0 ok; 2 configuration refused; 3 uploaded but the job runner is stale; 64 drill; other =
# failed step). Any non-zero exit fails the execution, which the Cloud Monitoring alert policy emails to the ops inbox.
set -euo pipefail
umask 077
cd /app

export SUPABASE_PROJECT_REF_PRODUCTION SUPABASE_PROJECT_REF_STAGING SUPABASE_PROJECT_REF_DEMO
node scripts/staging/target-guard.mjs --env production --var PRODUCTION_BACKUP_DB_URL
DB_URL="$(node scripts/staging/target-guard.mjs --env production --var PRODUCTION_BACKUP_DB_URL --print-db-url --no-password)"
PGPASSWORD="$(node scripts/staging/target-guard.mjs --env production --var PRODUCTION_BACKUP_DB_URL --print-pgpassword)"
unset PRODUCTION_BACKUP_DB_URL
export DB_URL PGPASSWORD

[[ "${SUPABASE_PROJECT_REF_PRODUCTION:-}" =~ ^[a-z0-9]{20}$ ]] || { echo "backup: SUPABASE_PROJECT_REF_PRODUCTION is not a project ref" >&2; exit 2; }
export STORAGE_S3_ENDPOINT="https://${SUPABASE_PROJECT_REF_PRODUCTION}.storage.supabase.co/storage/v1/s3"
export BACKUP_ENV=production BACKUP_TARGET=gcs BACKUP_S3_PREFIX=production/ OPS_NATIVE_TOOLS=1 PGSSLMODE=require
export SUPABASE_BIN=/usr/local/bin/supabase AGE_BIN=/usr/local/bin/age HOME=/tmp

exec bash ops/backup/backup.sh
