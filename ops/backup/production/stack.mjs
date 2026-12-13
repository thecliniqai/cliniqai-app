/**
 * Production FT-02 backup stack as code (V2-15 plan 15-04, 13C-P3; roadmap FT-02 / PO-23(h); CTO-1; rulings R-3, R-4,
 * R-14, R-30 re-decided at go-live). Builds ONE CloudFormation template (JSON) that the PO deploys from AWS CloudShell
 * in `ap-south-1` (docs/ops/backup-restore.md, production section). No AWS call happens here and nothing in this file
 * names a real account, bucket, key or ARN: every account-specific value is a CloudFormation pseudo parameter
 * (`${AWS::AccountId}`, `${AWS::Region}`) or a stack parameter the PO fills at deploy time.
 *
 * What the template creates (the design reviewed in V2-04 04-05a, now with object lock and on-demand requests):
 *   - S3 bucket `clinicos-production-backup-<account>`: versioning, Object Lock (default retention COMPLIANCE 30 days),
 *     SSE-S3 default encryption (the archive is already age-encrypted to two recipients, R-3; SSE-KMS would add a key
 *     and a kms:Decrypt grant for multipart uploads without adding confidentiality), all four Block Public Access
 *     flags, BucketOwnerEnforced, lifecycle: current versions expire after 30 days, noncurrent versions 1 day later
 *     (after their lock has run out), expired delete markers and incomplete uploads removed; TLS-only bucket policy;
 *     retained when the stack is deleted.
 *   - Write-only task role (CodeBuild service role): s3:PutObject under `production/` only (no Get, List, Delete,
 *     retention or legal-hold action; the bucket policy also denies it every other S3 action), ssm:GetParameters on
 *     `/clinicos/production/backup/*`, its own log group, cloudwatch:PutMetricData in the `clinicOS/Backup` namespace.
 *   - One CodeBuild project (concurrent build limit 1) running the embedded scripts (ops/backup/backup.sh through
 *     ops/backup/production/run-backup.sh). BACKUP_TRIGGER=schedule by default; the request poll overrides it to
 *     `requests` (no pending ops.backup_requests row = no dump, exit 0).
 *   - EventBridge Scheduler: 02:00 and 14:00 Asia/Kolkata (twice daily, RPO 12 h, R-4) and the request poll
 *     (default hourly), both through the universal `codebuild:startBuild` target, flexible window off, 2 retries.
 *   - Alerts to an SNS topic with an email subscription (the ops inbox): an EventBridge rule (FAILED / TIMED_OUT /
 *     STOPPED builds) and a CloudWatch alarm on the custom metric `clinicOS/Backup ArchivesUploaded` (published by
 *     run-backup.sh after each uploaded archive): no archive in 18 h alarms. The metric, not SucceededBuilds, because a
 *     request poll that finds nothing also succeeds.
 *   - Restore reader role: assumable only by IAM identities of this account with MFA; s3:GetObject/GetObjectVersion and
 *     listing on the bucket, nothing else. The G6 drill and a real restore download with it (never the writer).
 *   - Pre-migrate writer user (no access key created here): s3:PutObject on `pre-migrate/*` only, for the on-demand dump
 *     that production-migrate.yml takes on a GitHub runner with static Environment secrets; denied every other S3 action
 *     by the bucket policy, like the task role.
 *
 * The scripts are embedded in the buildspec gzip+base64 with their SHA-256 (verified with `sha256sum -c` in the build),
 * so the build needs no repository access and runs exactly the reviewed bytes of the release tag the PO rendered from.
 */
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/** age X25519 recipient: `age1` + 58 bech32 characters (same rule as ops/backup/backup.sh). */
export const AGE_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;
/** CloudFormation AllowedPattern: two or more recipients, comma separated, no spaces. */
export const AGE_RECIPIENTS_PATTERN = "^age1[02-9ac-hj-np-z]{58}(,age1[02-9ac-hj-np-z]{58})+$";

export const REGION = "ap-south-1";
export const ENVIRONMENT = "production";
export const PREFIX = `${ENVIRONMENT}/`;
/** Prefix of the on-demand dump that production-migrate.yml takes before applying migrations (lane C1, GitHub Actions). */
export const PRE_MIGRATE_PREFIX = "pre-migrate/";
export const NAME = `clinicos-${ENVIRONMENT}-backup`;
export const SCHEDULE_EXPRESSION = "cron(0 2,14 * * ? *)";
export const SCHEDULE_TIMEZONE = "Asia/Kolkata";
export const DEFAULT_REQUEST_POLL = "rate(1 hour)";
export const DEFAULT_RETENTION_DAYS = 30;
export const FAILURE_STATUSES = ["FAILED", "TIMED_OUT", "STOPPED"];
export const METRIC_NAMESPACE = "clinicOS/Backup";
export const METRIC_NAME = "ArchivesUploaded";
export const SSM_PATH = `/clinicos/${ENVIRONMENT}/backup/`;
/** Environment variable -> SSM parameter name under SSM_PATH (SecureString; the PO creates them, values never in git). */
export const SSM_PARAMETERS = {
  DB_URL: "db_url",
  PGPASSWORD: "db_password",
  STORAGE_S3_ENDPOINT: "storage_s3_endpoint",
  STORAGE_S3_REGION: "storage_s3_region",
  STORAGE_S3_KEY_ID: "storage_s3_key_id",
  STORAGE_S3_SECRET: "storage_s3_secret",
};
/** CloudFormation's limit for a template passed inline (`aws cloudformation deploy --template-file` without --s3-bucket). */
export const TEMPLATE_MAX_BYTES = 51_200;

/** The repository files the build needs, by their path in the repository (the buildspec recreates the same paths). */
export const EMBEDDED_PATHS = [
  "ops/bin/pins.env",
  "ops/bin/install-age.sh",
  "ops/bin/aws-docker.sh",
  "ops/bin/psql-docker.sh",
  "ops/bin/psql-restricted.sh",
  "ops/backup/backup.sh",
  "ops/backup/production/run-backup.sh",
  "ops/backup/production/requests-pending.sql",
  "ops/backup/production/requests-report.sql",
];

const sub = (s) => ({ "Fn::Sub": s });
const ref = (name) => ({ Ref: name });
const getAtt = (resource, attr) => ({ "Fn::GetAtt": [resource, attr] });

export function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Deterministic buildspec: each file recreated from gzip+base64 (Node's gzip header carries no timestamp), its SHA-256
 * checked against the value computed at render time, then the backup wrapper runs.
 * @param {Record<string, string>} files repository path -> file content (every EMBEDDED_PATHS entry)
 */
export function buildspec(files) {
  for (const p of EMBEDDED_PATHS) {
    if (typeof files[p] !== "string") throw new Error(`buildspec: missing embedded file ${p}`);
  }
  const install = ["set -euo pipefail", "mkdir -p ops/bin ops/backup/production"];
  const sums = [];
  for (const p of EMBEDDED_PATHS) {
    const b64 = gzipSync(Buffer.from(files[p], "utf8"), { level: 9 }).toString("base64");
    install.push(`printf '%s' '${b64}' | base64 -d | gunzip > ${p}`);
    sums.push(`${sha256(files[p])}  ${p}`);
  }
  install.push(`printf '%s\\n' ${sums.map((s) => `'${s}'`).join(" ")} | sha256sum -c --quiet -`);
  install.push("chmod 0755 ops/bin/*.sh ops/backup/backup.sh ops/backup/production/run-backup.sh");
  install.push('OPS_BIN_DIR="$PWD/.cache/ops-bin" bash ops/bin/install-age.sh > /dev/null');
  const lines = [
    "version: 0.2",
    "env:",
    "  shell: bash",
    "phases:",
    "  install:",
    "    runtime-versions:",
    "      nodejs: 22",
    "    commands:",
    `      - ${JSON.stringify(install.join("\n"))}`,
    "  build:",
    "    commands:",
    `      - ${JSON.stringify('AGE_BIN="$PWD/.cache/ops-bin/age" bash ops/backup/production/run-backup.sh')}`,
  ];
  return lines.join("\n") + "\n";
}

function codeBuildProject(files) {
  const parameterStoreVars = Object.entries(SSM_PARAMETERS).map(([name, param]) => ({
    Name: name,
    Type: "PARAMETER_STORE",
    Value: `${SSM_PATH}${param}`,
  }));
  return {
    Type: "AWS::CodeBuild::Project",
    Properties: {
      Name: NAME,
      Description:
        "FT-02 production backup: Supabase dump + Storage sync, age-encrypted, uploaded to the backup bucket; reports pending ops.backup_requests (13C D-5).",
      ServiceRole: getAtt("BackupWriterRole", "Arn"),
      Artifacts: { Type: "NO_ARTIFACTS" },
      Source: { Type: "NO_SOURCE", BuildSpec: buildspec(files) },
      ConcurrentBuildLimit: 1,
      TimeoutInMinutes: 60,
      QueuedTimeoutInMinutes: 60,
      Environment: {
        Type: "LINUX_CONTAINER",
        ComputeType: "BUILD_GENERAL1_SMALL",
        Image: "aws/codebuild/amazonlinux-x86_64-standard:5.0",
        // Docker is needed: every psql and S3 call uses the digest-pinned images (ops/bin/pins.env), and the Supabase
        // CLI runs pg_dump in a container.
        PrivilegedMode: true,
        EnvironmentVariables: [
          { Name: "BACKUP_ENV", Type: "PLAINTEXT", Value: ENVIRONMENT },
          { Name: "BACKUP_TRIGGER", Type: "PLAINTEXT", Value: "schedule" },
          { Name: "BACKUP_S3_BUCKET", Type: "PLAINTEXT", Value: ref("BackupBucket") },
          { Name: "BACKUP_S3_PREFIX", Type: "PLAINTEXT", Value: PREFIX },
          { Name: "BACKUP_S3_ENDPOINT", Type: "PLAINTEXT", Value: sub("https://s3.${AWS::Region}.amazonaws.com") },
          { Name: "BACKUP_S3_REGION", Type: "PLAINTEXT", Value: ref("AWS::Region") },
          // S3 Object Lock buckets want an integrity checksum on PutObject (handoff: backup.sh BACKUP_S3_CHECKSUM).
          { Name: "BACKUP_S3_CHECKSUM", Type: "PLAINTEXT", Value: "when_supported" },
          { Name: "BACKUP_AGE_RECIPIENTS", Type: "PLAINTEXT", Value: ref("AgeRecipients") },
          { Name: "PGSSLMODE", Type: "PLAINTEXT", Value: "require" },
          ...parameterStoreVars,
        ],
      },
      LogsConfig: { CloudWatchLogs: { Status: "ENABLED", GroupName: ref("BuildLogGroup") } },
    },
  };
}

function schedule(name, description, expression, timezone, trigger) {
  const input = { ProjectName: "${Project}" };
  if (trigger !== "schedule") {
    input.EnvironmentVariablesOverride = [{ Name: "BACKUP_TRIGGER", Value: trigger, Type: "PLAINTEXT" }];
  }
  const props = {
    Name: name,
    Description: description,
    ScheduleExpression: expression,
    FlexibleTimeWindow: { Mode: "OFF" },
    State: "ENABLED",
    Target: {
      // Universal target: the StartBuild API call, with the project name as its input.
      Arn: "arn:aws:scheduler:::aws-sdk:codebuild:startBuild",
      RoleArn: getAtt("SchedulerRole", "Arn"),
      Input: { "Fn::Sub": [JSON.stringify(input), { Project: ref("BackupProject") }] },
      RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 3600 },
    },
  };
  if (timezone) props.ScheduleExpressionTimezone = timezone;
  return { Type: "AWS::Scheduler::Schedule", Properties: props };
}

/**
 * @param {Record<string, string>} files repository path -> content for every EMBEDDED_PATHS entry
 * @returns {Record<string, unknown>} the CloudFormation template object
 */
export function buildTemplate(files) {
  const bucketArn = getAtt("BackupBucket", "Arn");
  const objectsUnder = (suffix) => ({ "Fn::Join": ["", [bucketArn, suffix]] });
  const projectArn = getAtt("BackupProject", "Arn");
  const logGroupArn = getAtt("BuildLogGroup", "Arn");
  const accountRoot = sub("arn:${AWS::Partition}:iam::${AWS::AccountId}:root");
  const serviceTrust = (service) => ({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Service: service },
        Action: "sts:AssumeRole",
        Condition: { StringEquals: { "aws:SourceAccount": ref("AWS::AccountId") } },
      },
    ],
  });

  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description:
      "clinicOS production FT-02 backup (V2-15 15-04): age-encrypted Supabase dump + Storage sync twice a day and on request to a versioned, object-locked S3 bucket in ap-south-1. Generated by ops/backup/production/render.mjs; do not edit by hand.",
    Parameters: {
      AgeRecipients: {
        Type: "String",
        AllowedPattern: AGE_RECIPIENTS_PATTERN,
        Description:
          "Two or more age1... PUBLIC recipients, comma separated (production primary, production break-glass; R-3). Never a private key.",
      },
      AlertEmail: {
        Type: "String",
        AllowedPattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
        Description: "Monitored ops inbox for backup failure and missing-backup emails.",
      },
      ObjectLockMode: {
        Type: "String",
        AllowedValues: ["COMPLIANCE", "GOVERNANCE"],
        Default: "COMPLIANCE",
        Description: "Default retention mode. COMPLIANCE: no identity (root included) can delete a version before it expires.",
      },
      RetentionDays: {
        Type: "Number",
        MinValue: 30,
        MaxValue: 35,
        Default: DEFAULT_RETENTION_DAYS,
        Description: "Object Lock default retention and lifecycle expiry in days (FT-02: 30).",
      },
      RequestPollExpression: {
        Type: "String",
        Default: DEFAULT_REQUEST_POLL,
        AllowedPattern: "^rate\\((15 minutes|30 minutes|1 hour|2 hours|3 hours|6 hours)\\)$",
        Description: "How often the requests project checks ops.backup_requests (no pending request = no dump).",
      },
    },
    Rules: {
      MumbaiOnly: {
        Assertions: [
          {
            Assert: { "Fn::Equals": [ref("AWS::Region"), REGION] },
            AssertDescription: "Deploy this stack in ap-south-1 (Mumbai) only (FT-02 residency).",
          },
        ],
      },
    },
    Resources: {
      BackupBucket: {
        Type: "AWS::S3::Bucket",
        DeletionPolicy: "Retain",
        UpdateReplacePolicy: "Retain",
        Properties: {
          BucketName: sub(`${NAME}-\${AWS::AccountId}`),
          VersioningConfiguration: { Status: "Enabled" },
          ObjectLockEnabled: true,
          ObjectLockConfiguration: {
            ObjectLockEnabled: "Enabled",
            Rule: { DefaultRetention: { Mode: ref("ObjectLockMode"), Days: ref("RetentionDays") } },
          },
          BucketEncryption: {
            ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }],
          },
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            BlockPublicPolicy: true,
            IgnorePublicAcls: true,
            RestrictPublicBuckets: true,
          },
          OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
          // Separate rules: S3 refuses ExpirationInDays and ExpiredObjectDeleteMarker in one rule.
          LifecycleConfiguration: {
            Rules: [
              {
                Id: "expire-after-retention",
                Status: "Enabled",
                ExpirationInDays: ref("RetentionDays"),
                NoncurrentVersionExpiration: { NoncurrentDays: 1 },
                AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
              },
              { Id: "remove-expired-delete-markers", Status: "Enabled", ExpiredObjectDeleteMarker: true },
            ],
          },
        },
      },
      BackupBucketPolicy: {
        Type: "AWS::S3::BucketPolicy",
        Properties: {
          Bucket: ref("BackupBucket"),
          PolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "DenyInsecureTransport",
                Effect: "Deny",
                Principal: "*",
                Action: "s3:*",
                Resource: [bucketArn, objectsUnder("/*")],
                Condition: { Bool: { "aws:SecureTransport": "false" } },
              },
              {
                Sid: "WriterNeverReadsDeletesOrChangesRetention",
                Effect: "Deny",
                Principal: { AWS: [getAtt("BackupWriterRole", "Arn"), getAtt("PreMigrateWriterUser", "Arn")] },
                NotAction: ["s3:PutObject"],
                Resource: [bucketArn, objectsUnder("/*")],
              },
            ],
          },
        },
      },
      AlertTopic: {
        Type: "AWS::SNS::Topic",
        Properties: { TopicName: `${NAME}-alerts`, DisplayName: "clinicOS production backup" },
      },
      AlertTopicPolicy: {
        Type: "AWS::SNS::TopicPolicy",
        Properties: {
          Topics: [ref("AlertTopic")],
          PolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Sid: "EventBridgeAndCloudWatchPublish",
                Effect: "Allow",
                Principal: { Service: ["events.amazonaws.com", "cloudwatch.amazonaws.com"] },
                Action: "sns:Publish",
                Resource: ref("AlertTopic"),
                Condition: { StringEquals: { "aws:SourceAccount": ref("AWS::AccountId") } },
              },
            ],
          },
        },
      },
      AlertSubscription: {
        Type: "AWS::SNS::Subscription",
        Properties: { TopicArn: ref("AlertTopic"), Protocol: "email", Endpoint: ref("AlertEmail") },
      },
      BuildLogGroup: {
        Type: "AWS::Logs::LogGroup",
        Properties: { LogGroupName: `/aws/codebuild/${NAME}`, RetentionInDays: 365 },
      },
      BackupWriterRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          RoleName: `${NAME}-writer`,
          AssumeRolePolicyDocument: serviceTrust("codebuild.amazonaws.com"),
          Policies: [
            {
              PolicyName: "backup-writer",
              PolicyDocument: {
                Version: "2012-10-17",
                Statement: [
                  {
                    Sid: "PutArchivesUnderTheProductionPrefixOnly",
                    Effect: "Allow",
                    Action: ["s3:PutObject"],
                    Resource: objectsUnder(`/${PREFIX}*`),
                  },
                  {
                    Sid: "ReadBackupParameters",
                    Effect: "Allow",
                    Action: ["ssm:GetParameters"],
                    Resource: sub(`arn:\${AWS::Partition}:ssm:\${AWS::Region}:\${AWS::AccountId}:parameter${SSM_PATH}*`),
                  },
                  {
                    Sid: "PublishTheArchivesUploadedMetric",
                    Effect: "Allow",
                    Action: ["cloudwatch:PutMetricData"],
                    Resource: "*",
                    Condition: { StringEquals: { "cloudwatch:namespace": METRIC_NAMESPACE } },
                  },
                  {
                    Sid: "WriteBuildLogs",
                    Effect: "Allow",
                    Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
                    Resource: [logGroupArn, { "Fn::Join": ["", [logGroupArn, ":*"]] }],
                  },
                ],
              },
            },
          ],
        },
      },
      BackupProject: codeBuildProject(files),
      SchedulerRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          RoleName: `${NAME}-scheduler`,
          AssumeRolePolicyDocument: serviceTrust("scheduler.amazonaws.com"),
          Policies: [
            {
              PolicyName: "start-backup-builds",
              PolicyDocument: {
                Version: "2012-10-17",
                Statement: [{ Effect: "Allow", Action: ["codebuild:StartBuild"], Resource: projectArn }],
              },
            },
          ],
        },
      },
      BackupSchedule: schedule(
        NAME,
        "FT-02: production backup at 02:00 and 14:00 India time.",
        SCHEDULE_EXPRESSION,
        SCHEDULE_TIMEZONE,
        "schedule",
      ),
      RequestsSchedule: schedule(
        `${NAME}-requests`,
        "FT-02: check ops.backup_requests (archive / purge, 13C D-5) and dump when one is pending.",
        ref("RequestPollExpression"),
        null,
        "requests",
      ),
      BuildFailureRule: {
        Type: "AWS::Events::Rule",
        Properties: {
          Name: `${NAME}-failed`,
          Description: "Email when a production backup build fails, times out or is stopped.",
          State: "ENABLED",
          EventPattern: {
            source: ["aws.codebuild"],
            "detail-type": ["CodeBuild Build State Change"],
            detail: { "build-status": [...FAILURE_STATUSES], "project-name": [ref("BackupProject")] },
          },
          Targets: [
            {
              Id: "backup-failure-email",
              Arn: ref("AlertTopic"),
              InputTransformer: {
                InputPathsMap: { project: "$.detail.project-name", build: "$.detail.build-id", status: "$.detail.build-status" },
                InputTemplate: '"clinicOS production backup <status>: project <project>, build <build>. Runbook: docs/ops/backup-restore.md (production)."',
              },
            },
          ],
        },
      },
      MissingBackupAlarm: {
        Type: "AWS::CloudWatch::Alarm",
        Properties: {
          AlarmName: `${NAME}-missing`,
          AlarmDescription: "No production backup archive uploaded in 18 hours (schedule not firing, or every run failing).",
          Namespace: METRIC_NAMESPACE,
          MetricName: METRIC_NAME,
          Dimensions: [{ Name: "Environment", Value: ENVIRONMENT }],
          Statistic: "Sum",
          Period: 21600,
          EvaluationPeriods: 3,
          DatapointsToAlarm: 3,
          Threshold: 1,
          ComparisonOperator: "LessThanThreshold",
          TreatMissingData: "breaching",
          AlarmActions: [ref("AlertTopic")],
        },
      },
      RestoreReaderRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          RoleName: `${NAME}-restore-reader`,
          MaxSessionDuration: 3600,
          AssumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Principal: { AWS: accountRoot },
                Action: "sts:AssumeRole",
                Condition: { Bool: { "aws:MultiFactorAuthPresent": "true" } },
              },
            ],
          },
          Policies: [
            {
              PolicyName: "backup-restore-read-only",
              PolicyDocument: {
                Version: "2012-10-17",
                Statement: [
                  {
                    Sid: "ListArchivesAndVersions",
                    Effect: "Allow",
                    Action: ["s3:ListBucket", "s3:ListBucketVersions", "s3:GetBucketVersioning", "s3:GetBucketObjectLockConfiguration"],
                    Resource: bucketArn,
                  },
                  {
                    Sid: "DownloadArchives",
                    Effect: "Allow",
                    Action: ["s3:GetObject", "s3:GetObjectVersion", "s3:GetObjectRetention"],
                    Resource: [objectsUnder(`/${PREFIX}*`), objectsUnder(`/${PRE_MIGRATE_PREFIX}*`)],
                  },
                ],
              },
            },
          ],
        },
      },
      // The pre-migrate dump (production-migrate.yml runs ops/backup/backup.sh on a GitHub runner with static Environment
      // secrets) cannot use the CodeBuild role. A separate IAM user, write-only like the role, limited to pre-migrate/*.
      // No access key is created here (a key in a template or its outputs would be a secret in CloudFormation): the PO
      // creates one in the IAM console and stores it only in the GitHub `production` Environment.
      PreMigrateWriterUser: {
        Type: "AWS::IAM::User",
        Properties: {
          UserName: `${NAME}-pre-migrate-writer`,
          Policies: [
            {
              PolicyName: "pre-migrate-writer",
              PolicyDocument: {
                Version: "2012-10-17",
                Statement: [
                  {
                    Sid: "PutPreMigrateArchivesOnly",
                    Effect: "Allow",
                    Action: ["s3:PutObject"],
                    Resource: objectsUnder(`/${PRE_MIGRATE_PREFIX}*`),
                  },
                ],
              },
            },
          ],
        },
      },
    },
    Outputs: {
      BucketName: { Value: ref("BackupBucket") },
      BackupProjectName: { Value: ref("BackupProject") },
      RestoreReaderRoleArn: { Value: getAtt("RestoreReaderRole", "Arn") },
      PreMigrateWriterUserName: { Value: ref("PreMigrateWriterUser") },
      AlertTopicArn: { Value: ref("AlertTopic") },
    },
  };
}

/** Rendered JSON, deterministic (one-space indent, as in 04-05a). */
export function renderTemplate(files) {
  return JSON.stringify(buildTemplate(files), null, 1) + "\n";
}

/**
 * Checks a recipients line the way the template parameter will (two or more distinct age1... keys, comma separated).
 * @param {string} line
 * @returns {{ ok: true, count: number } | { ok: false, error: string }}
 */
export function checkRecipients(line) {
  const parts = String(line ?? "").trim().split(",");
  if (parts.some((p) => !AGE_RECIPIENT.test(p))) {
    return { ok: false, error: "every entry must be an age1... public key (comma separated, no spaces); never a private key" };
  }
  if (new Set(parts).size < 2) return { ok: false, error: "at least two distinct recipients (primary + break-glass, R-3)" };
  return { ok: true, count: parts.length };
}
