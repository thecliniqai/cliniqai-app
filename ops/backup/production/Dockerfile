# syntax=docker/dockerfile:1.10@sha256:865e5dd094beca432e8c0a1d5e1c465db5f998dca4e439981029b3b81fb39ed5
#
# Production backup image (environments plan C9; PO decision D6 2026-12-21: Google Cloud Storage asia-south1). Runs as
# the Cloud Run job `clinicos-backup` in the separate backup GCP project; built and pushed by the PO with
# `ops/backup/production/setup.sh build` (Cloud Shell, from the repository root; the build context is limited to the
# files allowed by Dockerfile.dockerignore, so nothing else of the checkout, never a .env file, enters the image).
#
# Contents, every one pinned by digest or SHA-256 (same values as ops/bin/pins.env; tests/ops/backup-gcs.spec.ts
# compares them):
#   - postgres:17.11 as the base: pg_dump, pg_dumpall and psql 17 (production is Postgres 17; pg_dump must not be older
#     than the server);
#   - the AWS CLI v2 from the pinned amazon/aws-cli image (Supabase Storage S3 source sync only);
#   - node from the pinned node:24 image (manifest step, target guard, GCS upload);
#   - age v1.3.2 and the Supabase CLI 2.120.0 release tarballs, checked against their published SHA-256;
#   - ops/backup/backup.sh with its ops/bin helpers, ops/backup/gcs-upload.mjs, ops/restore-drill/privileges.sql, this
#     directory's entrypoint and the target guard. No secret: the job gets its database URL and Storage key from Secret Manager at run time.
FROM --platform=linux/amd64 node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS node
FROM --platform=linux/amd64 amazon/aws-cli:2.39.3@sha256:d557b3524475d70dd3104cf44d96568ee3188897b73a6ece2b37aa50e1af362f AS awscli

FROM --platform=linux/amd64 postgres:17.11@sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f

ADD --checksum=sha256:cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10 \
    https://github.com/FiloSottile/age/releases/download/v1.3.2/age-v1.3.2-linux-amd64.tar.gz /tmp/age.tar.gz
ADD --checksum=sha256:7074584113aa00495beeac661c41fb09f1ddd0a483cd7333894b0d080086dc6e \
    https://github.com/supabase/cli/releases/download/v2.120.0/supabase_linux_amd64.tar.gz /tmp/supabase.tar.gz

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=awscli /usr/local/aws-cli /usr/local/aws-cli

RUN set -eux; \
    tar -xzf /tmp/age.tar.gz -C /tmp age/age age/age-keygen; \
    install -m 0755 /tmp/age/age /tmp/age/age-keygen /usr/local/bin/; \
    tar -xzf /tmp/supabase.tar.gz -C /tmp supabase; \
    install -m 0755 /tmp/supabase /usr/local/bin/supabase; \
    ln -s /usr/local/aws-cli/v2/current/bin/aws /usr/local/bin/aws; \
    rm -rf /tmp/age /tmp/age.tar.gz /tmp/supabase /tmp/supabase.tar.gz; \
    node --version; aws --version; age --version; supabase --version; pg_dump --version

WORKDIR /app
COPY ops/bin/pins.env ops/bin/psql-docker.sh ops/bin/psql-restricted.sh ops/bin/aws-docker.sh ops/bin/
COPY ops/backup/backup.sh ops/backup/gcs-upload.mjs ops/backup/
COPY ops/backup/production/entrypoint.sh ops/backup/production/
COPY ops/restore-drill/privileges.sql ops/restore-drill/
COPY scripts/staging/target-guard.mjs scripts/staging/

# Unprivileged; /tmp is the only writable place (Cloud Run's in-memory file system).
USER 10001:10001
ENV HOME=/tmp SUPABASE_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
ENTRYPOINT ["bash", "/app/ops/backup/production/entrypoint.sh"]
