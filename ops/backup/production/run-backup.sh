#!/usr/bin/env bash
# Production FT-02 backup entry point (V2-15 plan 15-04, 13C-P3; V2-13c D-5). Runs inside the CodeBuild projects of the
# production backup stack (ops/backup/production/stack.mjs; docs/ops/backup-restore.md, production section), around
# ops/backup/backup.sh, which does the dump, the Storage sync, the manifest, age encryption, the upload and the
# ops.backup_runs row exactly as for staging.
#
# What this wrapper adds:
#   1. On-demand requests (ops.backup_requests, migration 000190). BEFORE the dump it lists the pending requests
#      (requests-pending.sql: requested_at <= now(), so the dump that follows covers each of them). With
#      BACKUP_TRIGGER=requests and nothing pending it exits 0 without dumping. After an uploaded archive (backup.sh exit
#      0, or 3 = uploaded but the job runner is stale) it reports each listed request ok through
#      public.backup_request_report_system (requests-report.sql), whose single conditional UPDATE (status = 'pending')
#      is the atomic claim: the first report wins, a repeat changes nothing (idempotent across retried builds and the
#      two projects). A failed backup reports nothing: the requests stay pending and the next run retries them, and the
#      failed build alerts (EventBridge rule).
#   2. Task-role credentials. Production never uses static S3 keys: the CodeBuild service role's temporary credentials
#      (`aws configure export-credentials`) become BACKUP_S3_ACCESS_KEY_ID / _SECRET_ACCESS_KEY / _SESSION_TOKEN for
#      backup.sh's upload only. Static BACKUP_S3_* keys in the environment are refused.
#   3. The `clinicOS/Backup ArchivesUploaded` metric (Environment=production) after each uploaded archive: the stack's
#      missing-backup alarm fires when none arrives in 18 h. A failed publish fails the build (after reporting).
#
# Environment (set by the stack): BACKUP_ENV=production, BACKUP_TRIGGER=schedule|requests, DB_URL (+ PGPASSWORD,
# PGSSLMODE), BACKUP_S3_BUCKET, BACKUP_S3_PREFIX, BACKUP_S3_ENDPOINT, BACKUP_S3_REGION, BACKUP_S3_CHECKSUM,
# BACKUP_AGE_RECIPIENTS, STORAGE_S3_*; AGE_BIN optional. Logs never hold a URL, key, password or request payload: only
# step names, counts and the archive's object key (a UTC timestamp name).
#
# Exit codes: 0 ok (or nothing to do); 2 configuration refused; backup.sh's own code otherwise (3 = uploaded, runner
# stale); 1 = a step of this wrapper failed (pending list unreadable, an invalid id, credentials, a report failed).
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$(cd "$HERE/../../bin" && pwd)"
BACKUP_SH="$HERE/../backup.sh"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
refuse() { echo "run-backup: configuration refused: $*" >&2; exit 2; }
fail() { log "backup.requests failed step=$1"; exit 1; }

[[ "${BACKUP_ENV:-}" == "production" ]] || refuse "BACKUP_ENV must be production (staging runs backup.sh from backup.yml)"
case "${BACKUP_TRIGGER:-}" in
  schedule | requests) ;;
  *) refuse "BACKUP_TRIGGER must be schedule or requests" ;;
esac
[[ -n "${DB_URL:-}" ]] || refuse "DB_URL is not set"
for name in BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY BACKUP_S3_SESSION_TOKEN; do
  [[ -z "${!name:-}" ]] || refuse "$name is set: production uploads with the task role's temporary credentials only"
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp "$HERE/requests-pending.sql" "$HERE/requests-report.sql" "$WORK/"

psql_db() { PSQL_DB_URL="$DB_URL" PSQL_MOUNT="$WORK" "$BIN/psql-restricted.sh" -X -v ON_ERROR_STOP=1 -q "$@"; }

UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
KEY_RE='^[a-z0-9-]+/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\.tar\.age$'

# 1. Pending requests, listed before the dump starts.
psql_db -At -f "$WORK/requests-pending.sql" > "$WORK/pending.txt" 2> "$WORK/pending.err" || fail pending_list
ids=()
while IFS= read -r line; do
  [[ -z "$line" ]] && continue
  [[ "$line" =~ $UUID_RE ]] || fail pending_invalid_id
  ids+=("$line")
done < "$WORK/pending.txt"
log "backup.requests trigger=$BACKUP_TRIGGER pending=${#ids[@]}"
if [[ "$BACKUP_TRIGGER" == "requests" && ${#ids[@]} -eq 0 ]]; then
  log "backup.requests nothing_to_do"
  exit 0
fi

# 2. Task-role credentials for the upload (never printed).
aws configure export-credentials --format process > "$WORK/creds.json" 2> /dev/null || fail credentials
creds_line() { node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const v = c[process.argv[2]];
if (typeof v !== "string" || v === "") process.exit(1);
process.stdout.write(v);' "$WORK/creds.json" "$1"; }
BACKUP_S3_ACCESS_KEY_ID="$(creds_line AccessKeyId)" || fail credentials
BACKUP_S3_SECRET_ACCESS_KEY="$(creds_line SecretAccessKey)" || fail credentials
BACKUP_S3_SESSION_TOKEN="$(creds_line SessionToken)" || fail credentials
rm -f "$WORK/creds.json"
export BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY BACKUP_S3_SESSION_TOKEN

# 3. The backup itself (output passed through; backup.sh redacts URLs and never prints secrets).
set +e
bash "$BACKUP_SH" 2>&1 | tee "$WORK/backup.log"
rc=${PIPESTATUS[0]}
set -e

key="$(sed -n 's/^.* backup\.uploaded key=\([^[:space:]]*\)$/\1/p' "$WORK/backup.log" | tail -n 1)"
if [[ $rc -ne 0 && $rc -ne 3 ]] || [[ ! "$key" =~ $KEY_RE ]]; then
  log "backup.requests not_reported=${#ids[@]} (left pending; the next run retries them)"
  [[ $rc -ne 0 ]] && exit "$rc"
  fail uploaded_key_missing
fi

# 4. The uploaded-archive metric the missing-backup alarm watches (a request poll that finds nothing publishes none).
metric_ok=1
aws cloudwatch put-metric-data --namespace "clinicOS/Backup" --metric-name ArchivesUploaded \
  --dimensions "Environment=$BACKUP_ENV" --value 1 --unit Count > /dev/null 2>&1 || metric_ok=0
[[ $metric_ok -eq 1 ]] || log "backup.metric failed (the missing-backup alarm may fire; this build fails after reporting)"

# 5. Report every listed request ok (idempotent: a request already reported is left as it is).
reported=0
for id in ${ids[@]+"${ids[@]}"}; do
  psql_db -At -v request_id="$id" -v note="dump $key" -f "$WORK/requests-report.sql" > /dev/null 2>> "$WORK/report.err" \
    || fail report
  reported=$((reported + 1))
done
log "backup.requests reported=$reported key=$key"
[[ $rc -eq 0 && $metric_ok -eq 0 ]] && exit 1
exit "$rc"
