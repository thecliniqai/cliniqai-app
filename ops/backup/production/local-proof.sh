#!/usr/bin/env bash
# Local proof of the production backup image (C9), LOCAL STACK ONLY, synthetic data. Agents and the PO may run it.
#
# Builds ops/backup/production/Dockerfile, then runs the image's native path (OPS_NATIVE_TOOLS=1: the image's
# pg_dump/psql 17, AWS CLI, age and Supabase CLI, no Docker inside) with BACKUP_ENV=local against the local Supabase
# stack, the local Storage S3 endpoint standing in for the bucket (the GCS upload itself is covered by
# tests/ops/backup-gcs.spec.ts). Then it decrypts the archive with a throwaway key and compares its roles.sql and
# schema.sql byte for byte with what the Docker path (`supabase db dump --local`) writes. Prints PASS or FAIL.
#
# Cleans up on every exit: the stand-in bucket, the `local` ops.backup_runs rows of this run (prefix c9proof/), the
# throwaway keys and every plaintext. Never touches a hosted project: every URL is 127.0.0.1.
#
# Usage: ops/backup/production/local-proof.sh        (primary local stack running; Docker; run from anywhere)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
IMG=clinicos-backup-local-proof:latest
BUCKET=c9-proof-target
PREFIX=c9proof/
WORK="$(mktemp -d)"
chmod 0777 "$WORK"

STATUS="$(cd "$REPO" && npx supabase status -o env 2> /dev/null)"
val() { printf '%s\n' "$STATUS" | sed -n "s/^$1=\"\\(.*\\)\"$/\\1/p"; }
S3_URL="$(val STORAGE_S3_URL)"
S3_KEY="$(val S3_PROTOCOL_ACCESS_KEY_ID)"
S3_SECRET="$(val S3_PROTOCOL_ACCESS_KEY_SECRET)"
S3_REGION="$(val S3_PROTOCOL_REGION)"
[[ "$S3_URL" == http://127.0.0.1:* && -n "$S3_KEY" && -n "$S3_SECRET" ]] || { echo "local-proof: the local stack is not running" >&2; exit 2; }
DB_URL=postgresql://postgres@127.0.0.1:54322/postgres

run_img() { docker run --rm --network host -u "$(id -u):$(id -g)" -v "$WORK:/out" -e HOME=/tmp "$@"; }
aws_local() {
  run_img -e OPS_NATIVE_TOOLS=1 -e AWS_ACCESS_KEY_ID="$S3_KEY" -e AWS_SECRET_ACCESS_KEY="$S3_SECRET" -e AWS_REGION="$S3_REGION" \
    -e AWS_REQUEST_CHECKSUM_CALCULATION=when_required -e AWS_RESPONSE_CHECKSUM_VALIDATION=when_required \
    --entrypoint bash "$IMG" /app/ops/bin/aws-docker.sh "$@" --endpoint-url "$S3_URL"
}
psql_local() { run_img -e PGPASSWORD=postgres --entrypoint psql "$IMG" "$DB_URL" -X -qAt "$@"; }

cleanup() {
  aws_local s3 rm "s3://$BUCKET" --recursive > /dev/null 2>&1 || true
  aws_local s3 rb "s3://$BUCKET" > /dev/null 2>&1 || true
  psql_local -c "delete from ops.backup_runs where environment = 'local' and (object_key like '${PREFIX}%' or (status = 'failed' and started_at > now() - interval '2 hours'))" > /dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "local-proof: building the image"
docker build -q -f "$REPO/ops/backup/production/Dockerfile" -t "$IMG" "$REPO" > /dev/null

run_img --entrypoint sh "$IMG" -c 'cd /out && age-keygen -o k1 2> /dev/null && age-keygen -o k2 2> /dev/null'
R1="$(grep -o 'age1[0-9a-z]*' "$WORK/k1")"
R2="$(grep -o 'age1[0-9a-z]*' "$WORK/k2")"
aws_local s3 mb "s3://$BUCKET" > /dev/null

echo "local-proof: backup.sh in the image (native tools, BACKUP_ENV=local)"
run_img -e OPS_NATIVE_TOOLS=1 -e BACKUP_ENV=local -e BACKUP_TARGET=s3 -e DB_URL="$DB_URL" -e PGPASSWORD=postgres \
  -e BACKUP_AGE_RECIPIENTS="$R1,$R2" -e BACKUP_S3_BUCKET="$BUCKET" -e BACKUP_S3_PREFIX="$PREFIX" \
  -e BACKUP_S3_ENDPOINT="$S3_URL" -e BACKUP_S3_ACCESS_KEY_ID="$S3_KEY" -e BACKUP_S3_SECRET_ACCESS_KEY="$S3_SECRET" \
  -e STORAGE_S3_ENDPOINT="$S3_URL" -e STORAGE_S3_REGION="$S3_REGION" -e STORAGE_S3_KEY_ID="$S3_KEY" -e STORAGE_S3_SECRET="$S3_SECRET" \
  -e SUPABASE_BIN=/usr/local/bin/supabase -e AGE_BIN=/usr/local/bin/age \
  --entrypoint bash "$IMG" /app/ops/backup/backup.sh

KEY="$(aws_local s3 ls "s3://$BUCKET/$PREFIX" | awk '{print $4}' | tail -n 1)"
[[ -n "$KEY" ]] || { echo "local-proof: FAIL no archive uploaded" >&2; exit 1; }
aws_local s3 cp "s3://$BUCKET/$PREFIX$KEY" /out/archive.tar.age > /dev/null
run_img --entrypoint sh "$IMG" -c 'cd /out && mkdir x && age -d -i k2 archive.tar.age | tar -xf - -C x'
for f in roles.sql schema.sql data.sql history_schema.sql history_data.sql storage_policies.sql privileges.txt manifest.json; do
  [[ -s "$WORK/x/$f" ]] || { echo "local-proof: FAIL $f missing or empty in the archive" >&2; exit 1; }
done
row="$(psql_local -c "select status from ops.backup_runs where object_key = '$PREFIX$KEY'")"
[[ "$row" == "ok" ]] || { echo "local-proof: FAIL no ok ops.backup_runs row" >&2; exit 1; }

(cd "$REPO" && npx supabase db dump --local -f "$WORK/docker-schema.sql" > /dev/null 2>&1)
(cd "$REPO" && npx supabase db dump --local --role-only -f "$WORK/docker-roles.sql" > /dev/null 2>&1)
cmp -s "$WORK/docker-schema.sql" "$WORK/x/schema.sql" || { echo "local-proof: FAIL schema.sql differs from the Docker path" >&2; exit 1; }
cmp -s "$WORK/docker-roles.sql" "$WORK/x/roles.sql" || { echo "local-proof: FAIL roles.sql differs from the Docker path" >&2; exit 1; }
echo "local-proof: PASS archive $PREFIX$KEY decrypted; 8 parts present; ops.backup_runs ok; roles.sql and schema.sql identical to the Docker path"
