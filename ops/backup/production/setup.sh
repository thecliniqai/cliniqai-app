#!/usr/bin/env bash
# Production backup on Google Cloud: the gcloud commands the PO runs, as code (environments plan C9; PO decision D6
# 2026-12-21: Google Cloud Storage asia-south1, in a separate GCP project used only for backups; no AWS).
#
# Run by the PO in Google Cloud Shell, in a fresh clone of this repository at the reviewed `main` commit, with the
# backup project selected. Claude never runs it and never sees a value: every secret is typed at a hidden prompt and
# goes straight into Secret Manager over stdin (never in argv, a file or the shell history).
#
#   PROJECT_ID=<backup project id> ops/backup/production/setup.sh <step>
#
# Steps (each is safe to repeat; `all` runs apis..alerts in order):
#   apis            enable Cloud Run, Cloud Scheduler, Secret Manager, Artifact Registry, Cloud Storage, Monitoring
#   bucket          the backup bucket in asia-south1: uniform access, public access prevention, 30-day retention policy
#                   (no object can be deleted or replaced for 30 days, not even by the job), lifecycle delete at 31 days
#   accounts        two service accounts: the job's (`clinicos-backup-job`: create objects in that bucket only) and the
#                   scheduler's (`clinicos-backup-scheduler`: start that one job only); no project-wide role
#   secrets         three Secret Manager secrets (stored in asia-south1 only), values typed at hidden prompts; the job's
#                   account may read exactly these three
#   build           build the image from this checkout (clean tree required) and push it to Artifact Registry
#   deploy          create or update the Cloud Run job from the image just built (pinned by digest)
#   schedule        Cloud Scheduler: 02:00 and 14:00 Asia/Kolkata
#   alerts          e-mail channel to ALERT_EMAIL + two alert policies (a failed run; no successful run in 14 h)
#   run             one backup now, waiting for the result (before a production migration: docs/runbooks/production-migrate.md §5)
#   drill-fail      the failed-run drill: one execution with FORCE_FAIL=1 (exits 64 before any connection) -> alert e-mail
#   lock-retention  IRREVERSIBLE: lock the bucket's 30-day retention policy (after the first restore drill passed)
#   status          the last executions and the bucket's settings (names, sizes and times only)
#
# Variables (none is a secret):
#   PROJECT_ID (required)        the backup project's id
#   REGION                       asia-south1 (the only accepted value: D6)
#   BUCKET                       default "<PROJECT_ID>-prod-backups"
#   ALERT_EMAIL                  alerts: the ops inbox address
#   SUPABASE_PROJECT_REF_PRODUCTION, SUPABASE_PROJECT_REF_STAGING, SUPABASE_PROJECT_REF_DEMO   deploy: the 20-character
#                                refs (the job's target guard refuses a URL of staging or demo)
#   STORAGE_S3_REGION            deploy: the region shown in production Supabase > Storage > S3 Connection
#   BACKUP_AGE_RECIPIENTS        deploy: the two age1... PUBLIC keys (primary, break-glass), comma separated
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"

JOB=clinicos-backup
JOB_SA_NAME=clinicos-backup-job
SCHED_SA_NAME=clinicos-backup-scheduler
SCHEDULE_NAME=clinicos-backup-twice-daily
SCHEDULE_CRON="0 2,14 * * *"
SCHEDULE_TZ="Asia/Kolkata"
AR_REPO=clinicos-backup
RETENTION=30d
# Secret Manager secret -> the job's environment variable it becomes.
SECRETS=(clinicos-prod-backup-db-url clinicos-prod-storage-s3-key-id clinicos-prod-storage-s3-secret)
SECRET_VARS=(PRODUCTION_BACKUP_DB_URL STORAGE_S3_KEY_ID STORAGE_S3_SECRET)

die() { echo "setup: $*" >&2; exit 2; }
say() { printf '\n== %s\n' "$*"; }

STEP="${1:-}"
[[ -n "$STEP" && $# -eq 1 ]] || die "usage: PROJECT_ID=<id> ops/backup/production/setup.sh <apis|bucket|accounts|secrets|build|deploy|schedule|alerts|all|run|drill-fail|lock-retention|status>"
PROJECT_ID="${PROJECT_ID:-}"
[[ "$PROJECT_ID" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || die "PROJECT_ID must be the backup project's id"
REGION="${REGION:-asia-south1}"
[[ "$REGION" == "asia-south1" ]] || die "REGION must be asia-south1 (decision D6: backups stay in Mumbai)"
BUCKET="${BUCKET:-${PROJECT_ID}-prod-backups}"
[[ "$BUCKET" =~ ^[a-z0-9][a-z0-9_-]{1,61}[a-z0-9]$ ]] || die "BUCKET is not a valid bucket name"
JOB_SA="${JOB_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
SCHED_SA="${SCHED_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
IMAGE_REPO="${REGION}-docker.pkg.dev/${PROJECT_ID}/${AR_REPO}/backup"

gc() { gcloud --project "$PROJECT_ID" --quiet "$@"; }
quiet() { "$@" > /dev/null 2>&1; }

step_apis() {
  say "APIs"
  gc services enable run.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com \
    artifactregistry.googleapis.com storage.googleapis.com monitoring.googleapis.com iam.googleapis.com
}

step_bucket() {
  say "Bucket gs://$BUCKET ($REGION)"
  if ! quiet gc storage buckets describe "gs://$BUCKET"; then
    gc storage buckets create "gs://$BUCKET" --location "$REGION" --default-storage-class STANDARD \
      --uniform-bucket-level-access --public-access-prevention
  fi
  gc storage buckets update "gs://$BUCKET" --retention-period "$RETENTION" --lifecycle-file "$HERE/lifecycle.json"
}

step_accounts() {
  say "Service accounts (no project-wide role)"
  quiet gc iam service-accounts describe "$JOB_SA" ||
    gc iam service-accounts create "$JOB_SA_NAME" --display-name "clinicOS production backup job (writes archives only)"
  quiet gc iam service-accounts describe "$SCHED_SA" ||
    gc iam service-accounts create "$SCHED_SA_NAME" --display-name "clinicOS production backup scheduler (starts the job only)"
  # Create objects in the backup bucket only: no read, no list, no delete, no overwrite.
  gc storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$JOB_SA" --role roles/storage.objectCreator
}

# The database URL must be the Session pooler (port 5432, IPv4): Cloud Run has no IPv6 route to the direct host and
# the transaction pooler (6543) does not support pg_dump. Checked without printing anything of the value.
db_url_problem() {
  local v="$1"
  [[ "$v" =~ ^postgres(ql)?://postgres\.[a-z0-9]{20}:[^@]+@aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com:5432/postgres$ ]] && return 1
  echo "that does not look like the production Session pooler URL (postgresql://postgres.<ref>:<password>@aws-N-<region>.pooler.supabase.com:5432/postgres)"
}

step_secrets() {
  say "Secrets (stored in $REGION only; typed values are hidden and never printed)"
  local i name var value problem
  for i in "${!SECRETS[@]}"; do
    name="${SECRETS[$i]}"
    var="${SECRET_VARS[$i]}"
    quiet gc secrets describe "$name" ||
      gc secrets create "$name" --replication-policy user-managed --locations "$REGION"
    if [[ "${SKIP_SECRET_VALUES:-}" != "1" ]]; then
      read -rsp "Paste the value for $var (Enter = keep the current version): " value
      echo
      if [[ -n "$value" ]]; then
        if [[ "$var" == "PRODUCTION_BACKUP_DB_URL" ]] && problem="$(db_url_problem "$value")"; then
          value=""
          die "$var: $problem; nothing stored"
        fi
        printf '%s' "$value" | gc secrets versions add "$name" --data-file=-
      fi
      value=""
    fi
    gc secrets add-iam-policy-binding "$name" --member "serviceAccount:$JOB_SA" --role roles/secretmanager.secretAccessor
  done
}

step_build() {
  say "Image (from this checkout; clean tree required)"
  [[ -z "$(git -C "$REPO" status --porcelain)" ]] || die "the checkout has local changes; build only a reviewed commit"
  git -C "$REPO" fetch --quiet origin main
  git -C "$REPO" merge-base --is-ancestor HEAD origin/main || die "HEAD is not on origin/main; build only a reviewed main commit"
  local sha
  sha="$(git -C "$REPO" rev-parse HEAD)"
  quiet gc artifacts repositories describe "$AR_REPO" --location "$REGION" ||
    gc artifacts repositories create "$AR_REPO" --repository-format docker --location "$REGION" \
      --description "clinicOS production backup image"
  gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet
  (cd "$REPO" && docker build --platform linux/amd64 -f ops/backup/production/Dockerfile -t "$IMAGE_REPO:$sha" .)
  docker push "$IMAGE_REPO:$sha"
  echo "image: $IMAGE_REPO:$sha (commit $sha)"
}

image_digest() {
  local sha
  sha="$(git -C "$REPO" rev-parse HEAD)"
  gc artifacts docker images describe "$IMAGE_REPO:$sha" --format 'value(image_summary.digest)'
}

step_deploy() {
  say "Cloud Run job $JOB"
  local ref
  for ref in SUPABASE_PROJECT_REF_PRODUCTION SUPABASE_PROJECT_REF_STAGING SUPABASE_PROJECT_REF_DEMO; do
    [[ "${!ref:-}" =~ ^[a-z0-9]{20}$ ]] || die "$ref must be the 20-character project ref"
  done
  [[ -n "${STORAGE_S3_REGION:-}" && "$STORAGE_S3_REGION" =~ ^[a-z0-9-]+$ ]] || die "STORAGE_S3_REGION is not set"
  local recipients=0 r
  for r in $(printf '%s' "${BACKUP_AGE_RECIPIENTS:-}" | tr ',' ' '); do
    [[ "$r" =~ ^age1[02-9ac-hj-np-z]{58}$ ]] || die "BACKUP_AGE_RECIPIENTS must hold age1... PUBLIC keys only"
    recipients=$((recipients + 1))
  done
  [[ $recipients -ge 2 ]] || die "BACKUP_AGE_RECIPIENTS needs two age1... public keys (primary, break-glass), comma separated"
  local digest
  digest="$(image_digest)"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "no image for this commit: run the build step first"
  local envfile secrets_arg="" i
  # Plain variables only (refs, bucket, PUBLIC keys): no secret in this file.
  envfile="$(mktemp)"
  cat > "$envfile" <<YAML
BACKUP_GCS_BUCKET: "$BUCKET"
BACKUP_AGE_RECIPIENTS: "$(printf '%s' "$BACKUP_AGE_RECIPIENTS" | tr ' ' ',')"
STORAGE_S3_REGION: "$STORAGE_S3_REGION"
SUPABASE_PROJECT_REF_PRODUCTION: "$SUPABASE_PROJECT_REF_PRODUCTION"
SUPABASE_PROJECT_REF_STAGING: "$SUPABASE_PROJECT_REF_STAGING"
SUPABASE_PROJECT_REF_DEMO: "$SUPABASE_PROJECT_REF_DEMO"
YAML
  for i in "${!SECRETS[@]}"; do
    secrets_arg+="${secrets_arg:+,}${SECRET_VARS[$i]}=${SECRETS[$i]}:latest"
  done
  gc run jobs deploy "$JOB" --region "$REGION" --image "$IMAGE_REPO@$digest" --service-account "$JOB_SA" \
    --tasks 1 --parallelism 1 --max-retries 1 --task-timeout 3600s --cpu 2 --memory 4Gi \
    --env-vars-file "$envfile" --set-secrets "$secrets_arg" \
    --labels app=clinicos,purpose=production-backup
  rm -f "$envfile"
}

step_schedule() {
  say "Schedule $SCHEDULE_CRON $SCHEDULE_TZ"
  # jobsExecutor: run the job as configured, never with overrides (env overrides would expose the job's secrets).
  gc run jobs add-iam-policy-binding "$JOB" --region "$REGION" --member "serviceAccount:$SCHED_SA" --role roles/run.jobsExecutor
  local verb=create
  quiet gc scheduler jobs describe "$SCHEDULE_NAME" --location "$REGION" && verb=update
  gc scheduler jobs "$verb" http "$SCHEDULE_NAME" --location "$REGION" \
    --schedule "$SCHEDULE_CRON" --time-zone "$SCHEDULE_TZ" --http-method POST \
    --uri "https://run.googleapis.com/v2/projects/${PROJECT_ID}/locations/${REGION}/jobs/${JOB}:run" \
    --oauth-service-account-email "$SCHED_SA" --oauth-token-scope "https://www.googleapis.com/auth/cloud-platform" \
    --attempt-deadline 180s --max-retry-attempts 2 --min-backoff 300s
}

step_alerts() {
  say "Alerts to the ops inbox"
  [[ "${ALERT_EMAIL:-}" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || die "ALERT_EMAIL must be the ops inbox address"
  local channel policy file
  channel="$(gc beta monitoring channels list --filter "type=\"email\" AND labels.email_address=\"$ALERT_EMAIL\"" --format 'value(name)' | head -n 1)"
  if [[ -z "$channel" ]]; then
    channel="$(gc beta monitoring channels create --type email --display-name "clinicOS ops inbox" \
      --channel-labels "email_address=$ALERT_EMAIL" --format 'value(name)')"
  fi
  [[ "$channel" =~ ^projects/[^/]+/notificationChannels/[0-9]+$ ]] || die "could not create the e-mail notification channel"
  for policy in execution-failed no-success; do
    file="$(mktemp)"
    sed -e "s#__CHANNEL__#$channel#g" -e "s#__JOB__#$JOB#g" "$HERE/monitoring/$policy.json" > "$file"
    local name
    name="$(sed -n 's/^  "displayName": "\(.*\)",$/\1/p' "$file")"
    if [[ -n "$(gc alpha monitoring policies list --filter "displayName=\"$name\"" --format 'value(name)')" ]]; then
      echo "alert policy exists, NOT updated: $name (edit it in Console > Monitoring > Alerting if monitoring/$policy.json changed)"
    else
      gc alpha monitoring policies create --policy-from-file "$file"
    fi
    rm -f "$file"
  done
}

step_run() {
  say "Backup now (waits for the result)"
  gc run jobs execute "$JOB" --region "$REGION" --wait
}

step_drill_fail() {
  say "Failed-run drill: FORCE_FAIL=1, exits 64 before any connection; the alert e-mail must arrive"
  gc run jobs execute "$JOB" --region "$REGION" --update-env-vars FORCE_FAIL=1 --wait || true
}

step_lock_retention() {
  say "LOCK the 30-day retention policy of gs://$BUCKET (IRREVERSIBLE)"
  echo "After locking, the policy can never be shortened or removed, and the bucket cannot be deleted while it holds"
  echo "an archive younger than 30 days. Do this only after the first restore drill passed."
  local answer
  read -rp "Type LOCK to continue: " answer
  [[ "$answer" == "LOCK" ]] || die "not locked"
  gc storage buckets update "gs://$BUCKET" --lock-retention-period
}

step_status() {
  say "Status"
  gc run jobs executions list --job "$JOB" --region "$REGION" --limit 6
  gc storage buckets describe "gs://$BUCKET" --format 'yaml(location,retention_policy,lifecycle_config,public_access_prevention,uniform_bucket_level_access)'
  gc storage ls --long "gs://$BUCKET/production/" | tail -n 6
}

case "$STEP" in
  apis) step_apis ;;
  bucket) step_bucket ;;
  accounts) step_accounts ;;
  secrets) step_secrets ;;
  build) step_build ;;
  deploy) step_deploy ;;
  schedule) step_schedule ;;
  alerts) step_alerts ;;
  all) step_apis; step_bucket; step_accounts; step_secrets; step_build; step_deploy; step_schedule; step_alerts ;;
  run) step_run ;;
  drill-fail) step_drill_fail ;;
  lock-retention) step_lock_retention ;;
  status) step_status ;;
  *) die "unknown step: $STEP" ;;
esac
