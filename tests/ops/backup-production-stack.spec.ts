/**
 * V2-15 15-04 (FT-02 production; 13C-P3; CTO-1): the production backup CloudFormation template rendered by
 * ops/backup/production/render.mjs from this checkout. Asserts the security properties on the rendered JSON, the way
 * CloudFormation will read it: Mumbai only; a versioned, object-locked, non-public, TLS-only bucket with 30-day
 * retention; a task role that can only PutObject under production/ (and a bucket policy denying it everything else); the
 * twice-daily India-time schedule and the request poll; failure and missing-archive alerts; an MFA-only restore reader;
 * no account id, ARN, bucket name or key in the template; embedded scripts byte-identical to the repository files and
 * checked in the build; the inline size limit. No AWS call.
 */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { main, readEmbeddedFiles } from "../../ops/backup/production/render.mjs";
import {
  BUILD_CONTROL_ACTIONS,
  EMBEDDED_PATHS,
  PINNED_PATH,
  TEMPLATE_MAX_BYTES,
  buildTemplate,
  checkRecipients,
  renderTemplate,
} from "../../ops/backup/production/stack.mjs";

const ROOT = path.resolve(__dirname, "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backup-prod-stack-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const files = readEmbeddedFiles(ROOT);
const rendered = renderTemplate(files);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const t: any = JSON.parse(rendered);
const R = t.Resources;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const statements = (doc: any) => doc.Statement as any[];

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const recipient = () => "age1" + Array.from(randomBytes(58), (b) => BECH32[b % 32]).join("");

describe("rendered template", () => {
  it("is deterministic and within the inline deploy limit", () => {
    expect(renderTemplate(readEmbeddedFiles(ROOT))).toBe(rendered);
    expect(Buffer.byteLength(rendered)).toBeLessThanOrEqual(TEMPLATE_MAX_BYTES);
  });

  it("refuses to deploy outside ap-south-1", () => {
    expect(t.Rules.MumbaiOnly.Assertions[0].Assert).toEqual({ "Fn::Equals": [{ Ref: "AWS::Region" }, "ap-south-1"] });
  });

  it("names no account id, ARN with an account, bucket or access key: account values are pseudo parameters", () => {
    expect(rendered).not.toMatch(/\b\d{12}\b/);
    expect(rendered).not.toMatch(/arn:aws:[a-z0-9-]+:[a-z0-9-]*:\d+/);
    expect(rendered).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(rendered).not.toMatch(/AGE-SECRET-KEY-/);
    expect(R.BackupBucket.Properties.BucketName).toEqual({ "Fn::Sub": "clinicos-production-backup-${AWS::AccountId}" });
  });
});

describe("bucket", () => {
  const b = R.BackupBucket;
  it("is versioned, object-locked (default COMPLIANCE, RetentionDays) and retained", () => {
    expect(b.DeletionPolicy).toBe("Retain");
    expect(b.Properties.VersioningConfiguration).toEqual({ Status: "Enabled" });
    expect(b.Properties.ObjectLockEnabled).toBe(true);
    expect(b.Properties.ObjectLockConfiguration).toEqual({
      ObjectLockEnabled: "Enabled",
      Rule: { DefaultRetention: { Mode: { Ref: "ObjectLockMode" }, Days: { Ref: "RetentionDays" } } },
    });
    expect(t.Parameters.ObjectLockMode.Default).toBe("COMPLIANCE");
    expect(t.Parameters.RetentionDays).toMatchObject({ Default: 30, MinValue: 30 });
  });

  it("blocks all public access, enforces bucket ownership and encrypts at rest", () => {
    expect(b.Properties.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
    expect(b.Properties.OwnershipControls.Rules).toEqual([{ ObjectOwnership: "BucketOwnerEnforced" }]);
    expect(b.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm).toBe("AES256");
  });

  it("expires current versions at the retention age and noncurrent versions a day later", () => {
    const [expire, markers] = b.Properties.LifecycleConfiguration.Rules;
    expect(expire).toMatchObject({ Status: "Enabled", ExpirationInDays: { Ref: "RetentionDays" }, NoncurrentVersionExpiration: { NoncurrentDays: 1 } });
    expect(markers).toEqual({ Id: "remove-expired-delete-markers", Status: "Enabled", ExpiredObjectDeleteMarker: true });
  });

  it("denies plain HTTP for everyone and every action but PutObject for the writer", () => {
    const st = statements(R.BackupBucketPolicy.Properties.PolicyDocument);
    expect(st.find((s) => s.Sid === "DenyInsecureTransport")).toMatchObject({ Effect: "Deny", Principal: "*", Action: "s3:*", Condition: { Bool: { "aws:SecureTransport": "false" } } });
    expect(st.find((s) => s.Sid === "WriterNeverReadsDeletesOrChangesRetention")).toMatchObject({
      Effect: "Deny",
      Principal: { AWS: [{ "Fn::GetAtt": ["BackupWriterRole", "Arn"] }, { "Fn::GetAtt": ["PreMigrateWriterUser", "Arn"] }] },
      NotAction: ["s3:PutObject"],
    });
  });
});

describe("write-only task role", () => {
  const role = R.BackupWriterRole.Properties;
  const st = statements(role.Policies[0].PolicyDocument);
  it("is assumable by CodeBuild of this account only", () => {
    expect(statements(role.AssumeRolePolicyDocument)).toEqual([
      { Effect: "Allow", Principal: { Service: "codebuild.amazonaws.com" }, Action: "sts:AssumeRole", Condition: { StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } } } },
    ]);
  });

  it("has exactly one S3 action, s3:PutObject, on production/* only", () => {
    const s3 = st.flatMap((s) => s.Action).filter((a: string) => a.startsWith("s3:"));
    expect(s3).toEqual(["s3:PutObject"]);
    expect(st.find((s) => s.Sid === "PutArchivesUnderTheProductionPrefixOnly").Resource).toEqual({
      "Fn::Join": ["", [{ "Fn::GetAtt": ["BackupBucket", "Arn"] }, "/production/*"]],
    });
  });

  it("reads only its SSM path, writes only its log group, publishes only its metric namespace; no wildcard action", () => {
    const allow = st.filter((s) => s.Effect === "Allow");
    expect(allow.flatMap((s) => s.Action).sort()).toEqual(["cloudwatch:PutMetricData", "logs:CreateLogStream", "logs:PutLogEvents", "s3:PutObject", "ssm:GetParameters"]);
    expect(st.find((s) => s.Sid === "ReadBackupParameters").Resource).toEqual({
      "Fn::Sub": "arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter/clinicos/production/backup/*",
    });
    expect(st.find((s) => s.Sid === "PublishTheArchivesUploadedMetric").Condition).toEqual({ StringEquals: { "cloudwatch:namespace": "clinicOS/Backup" } });
    expect(allow.flatMap((s) => s.Action).some((a: string) => a.includes("*"))).toBe(false);
    // The only "*" resource (PutMetricData has no resource ARN) is pinned by its namespace condition.
    expect(allow.filter((s) => s.Resource === "*").every((s) => s.Condition)).toBe(true);
  });
});

describe("build project and schedules", () => {
  const p = R.BackupProject.Properties;
  const env = Object.fromEntries(p.Environment.EnvironmentVariables.map((v: { Name: string; Type: string; Value: unknown }) => [v.Name, v]));

  it("runs one build at a time with the production environment and SSM-held secrets", () => {
    expect(p.ConcurrentBuildLimit).toBe(1);
    expect(p.ServiceRole).toEqual({ "Fn::GetAtt": ["BackupWriterRole", "Arn"] });
    expect(env.BACKUP_ENV.Value).toBe("production");
    expect(env.BACKUP_TRIGGER.Value).toBe("schedule");
    expect(env.BACKUP_S3_PREFIX.Value).toBe("production/");
    expect(env.BACKUP_S3_ENDPOINT.Value).toEqual({ "Fn::Sub": "https://s3.${AWS::Region}.amazonaws.com" });
    for (const name of ["DB_URL", "PGPASSWORD", "STORAGE_S3_KEY_ID", "STORAGE_S3_SECRET", "STORAGE_S3_ENDPOINT", "STORAGE_S3_REGION"]) {
      expect(env[name].Type).toBe("PARAMETER_STORE");
      expect(env[name].Value).toMatch(/^\/clinicos\/production\/backup\/[a-z0-9_]+$/);
    }
    // No static S3 key anywhere: the wrapper uses the task role's temporary credentials.
    expect(Object.keys(env).filter((k) => /ACCESS_KEY|SECRET_ACCESS/.test(k))).toEqual([]);
  });

  it("starts the backup at 02:00 and 14:00 India time and polls requests with the trigger overridden", () => {
    const s = R.BackupSchedule.Properties;
    expect(s).toMatchObject({ ScheduleExpression: "cron(0 2,14 * * ? *)", ScheduleExpressionTimezone: "Asia/Kolkata", FlexibleTimeWindow: { Mode: "OFF" }, State: "ENABLED" });
    expect(s.Target.Arn).toBe("arn:aws:scheduler:::aws-sdk:codebuild:startBuild");
    expect(JSON.parse(s.Target.Input["Fn::Sub"][0])).toEqual({ ProjectName: "${Project}" });
    const q = R.RequestsSchedule.Properties;
    expect(q.ScheduleExpression).toEqual({ Ref: "RequestPollExpression" });
    expect(JSON.parse(q.Target.Input["Fn::Sub"][0])).toEqual({
      ProjectName: "${Project}",
      EnvironmentVariablesOverride: [{ Name: "BACKUP_TRIGGER", Value: "requests", Type: "PLAINTEXT" }],
    });
    expect(statements(R.SchedulerRole.Properties.Policies[0].PolicyDocument)).toEqual([
      { Effect: "Allow", Action: ["codebuild:StartBuild"], Resource: { "Fn::GetAtt": ["BackupProject", "Arn"] } },
    ]);
  });

  it("alerts on a failed, timed-out or stopped build and on 18 h without an uploaded archive", () => {
    expect(R.BuildFailureRule.Properties.EventPattern.detail["build-status"]).toEqual(["FAILED", "TIMED_OUT", "STOPPED"]);
    expect(R.BuildFailureRule.Properties.Targets[0].Arn).toEqual({ Ref: "AlertTopic" });
    expect(R.MissingBackupAlarm.Properties).toMatchObject({
      Namespace: "clinicOS/Backup",
      MetricName: "ArchivesUploaded",
      Dimensions: [{ Name: "Environment", Value: "production" }],
      Period: 21600,
      EvaluationPeriods: 3,
      Threshold: 1,
      ComparisonOperator: "LessThanThreshold",
      TreatMissingData: "breaching",
    });
  });
});

describe("pre-migrate writer user (production-migrate.yml dump)", () => {
  const user = R.PreMigrateWriterUser;
  it("can only PutObject under pre-migrate/, has no access key in the template, and the bucket policy denies it the rest", () => {
    expect(user.Type).toBe("AWS::IAM::User");
    const st = statements(user.Properties.Policies[0].PolicyDocument);
    expect(st.filter((s) => s.Effect === "Allow")).toEqual([
      {
        Sid: "PutPreMigrateArchivesOnly",
        Effect: "Allow",
        Action: ["s3:PutObject"],
        Resource: { "Fn::Join": ["", [{ "Fn::GetAtt": ["BackupBucket", "Arn"] }, "/pre-migrate/*"]] },
      },
    ]);
    expect(Object.values(R).some((r) => (r as { Type: string }).Type === "AWS::IAM::AccessKey")).toBe(false);
    const deny = statements(R.BackupBucketPolicy.Properties.PolicyDocument).find((s) => s.Sid === "WriterNeverReadsDeletesOrChangesRetention");
    expect(deny.Principal.AWS).toContainEqual({ "Fn::GetAtt": ["PreMigrateWriterUser", "Arn"] });
  });
});

describe("StartBuild restricted (V2-15 review R-1)", () => {
  it("the writer role, the restore reader and the pre-migrate user are explicitly denied starting, retrying or changing the build", () => {
    const docs = [
      R.BackupWriterRole.Properties.Policies[0].PolicyDocument,
      R.RestoreReaderRole.Properties.Policies[0].PolicyDocument,
      R.PreMigrateWriterUser.Properties.Policies[0].PolicyDocument,
    ];
    for (const d of docs) {
      expect(statements(d)).toContainEqual({
        Sid: "NeverStartOrChangeTheBackupBuild",
        Effect: "Deny",
        Action: [...BUILD_CONTROL_ACTIONS],
        Resource: { "Fn::Sub": "arn:${AWS::Partition}:codebuild:${AWS::Region}:${AWS::AccountId}:project/clinicos-production-backup" },
      });
    }
    expect(R.BackupProject.Properties.Name).toBe("clinicos-production-backup");
    expect(BUILD_CONTROL_ACTIONS).toEqual(expect.arrayContaining(["codebuild:StartBuild", "codebuild:StartBuildBatch", "codebuild:RetryBuild", "codebuild:UpdateProject"]));
  });

  it("no principal in the template is allowed a CodeBuild action except the scheduler role (StartBuild on the project only)", () => {
    const allowsCodebuild: string[] = [];
    for (const [name, r] of Object.entries(R) as [string, { Properties?: { Policies?: { PolicyDocument: unknown }[] } }][]) {
      for (const pol of r.Properties?.Policies ?? []) {
        for (const st of statements(pol.PolicyDocument)) {
          if (st.Effect === "Allow" && [].concat(st.Action).some((a: string) => a.startsWith("codebuild:"))) allowsCodebuild.push(name);
        }
      }
    }
    expect(allowsCodebuild).toEqual(["SchedulerRole"]);
  });
});

describe("render-time pins (V2-15 review R-1)", () => {
  const pins = { projectRef: "abcdefghijklmnopqrst", accountId: "123456789012", recipients: `${recipient()},${recipient()}` };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pinned: any = JSON.parse(renderTemplate(files, pins));
  const install = (tpl: typeof pinned): string => {
    const line = (tpl.Resources.BackupProject.Properties.Source.BuildSpec as string).split("\n").find((l) => l.includes("base64 -d"));
    return JSON.parse(line!.replace(/^\s*- /, ""));
  };
  const pinnedEnv = (tpl: typeof pinned): string => {
    const m = /printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d \| gunzip > ops\/backup\/production\/pinned\.env/.exec(install(tpl));
    return gunzipSync(Buffer.from(m![1], "base64")).toString("utf8");
  };

  it("bakes the project ref, the bucket, the endpoint and the recipients digest into the buildspec, checked by SHA-256", () => {
    const env = pinnedEnv(pinned);
    expect(env).toContain("PINNED_PROJECT_REF=abcdefghijklmnopqrst\n");
    expect(env).toContain("PINNED_BUCKET=clinicos-production-backup-123456789012\n");
    expect(env).toContain("PINNED_ENDPOINT=https://s3.ap-south-1.amazonaws.com\n");
    expect(env).toContain(`PINNED_RECIPIENTS_SHA256=${createHash("sha256").update(pins.recipients).digest("hex")}\n`);
    expect(install(pinned)).toContain(`'${createHash("sha256").update(env).digest("hex")}  ${PINNED_PATH}'`);
    expect(Buffer.byteLength(renderTemplate(files, pins))).toBeLessThanOrEqual(TEMPLATE_MAX_BYTES);
  });

  it("refuses to deploy in another account or with other AgeRecipients; the repository render is undeployable", () => {
    expect(pinned.Rules.PinnedAtRender.Assertions.map((a: { Assert: unknown }) => a.Assert)).toEqual([
      { "Fn::Equals": [{ Ref: "AWS::AccountId" }, "123456789012"] },
      { "Fn::Equals": [{ Ref: "AgeRecipients" }, pins.recipients] },
    ]);
    expect(t.Rules.PinnedAtRender.Assertions[0].Assert).toEqual({ "Fn::Equals": [{ Ref: "AWS::AccountId" }, "REPLACE-WITH-BACKUP-ACCOUNT-ID"] });
    expect(pinnedEnv(t)).toContain("PINNED_PROJECT_REF=REPLACE-WITH-PRODUCTION-PROJECT-REF");
  });
});

describe("restore reader role", () => {
  const role = R.RestoreReaderRole.Properties;
  it("needs MFA and can only list and download archives", () => {
    expect(statements(role.AssumeRolePolicyDocument)[0].Condition).toEqual({ Bool: { "aws:MultiFactorAuthPresent": "true" } });
    const actions = statements(role.Policies[0].PolicyDocument).filter((s) => s.Effect === "Allow").flatMap((s) => s.Action);
    expect(actions.every((a: string) => /^s3:(List|Get)/.test(a))).toBe(true);
    expect(actions).toContain("s3:GetObjectVersion");
  });
});

describe("embedded scripts", () => {
  const install: string = (() => {
    const spec = R.BackupProject.Properties.Source.BuildSpec as string;
    const line = spec.split("\n").find((l) => l.includes("base64 -d"));
    return JSON.parse(line!.replace(/^\s*- /, ""));
  })();

  it("embeds every listed file byte-identical to the repository and checks its SHA-256 in the build", () => {
    for (const p of EMBEDDED_PATHS) {
      const m = new RegExp(`printf '%s' '([A-Za-z0-9+/=]+)' \\| base64 -d \\| gunzip > ${p.replace(/[./]/g, "\\$&")}`).exec(install);
      expect(m, p).not.toBeNull();
      const content = gunzipSync(Buffer.from(m![1], "base64")).toString("utf8");
      expect(content).toBe(fs.readFileSync(path.join(ROOT, p), "utf8"));
      expect(install).toContain(`'${createHash("sha256").update(content).digest("hex")}  ${p}'`);
    }
    expect(install).toMatch(/\| sha256sum -c --quiet -/);
  });

  it("the decode step recreates the files with a real shell (gunzip + sha256sum -c pass)", () => {
    const dir = path.join(tmp, "build");
    fs.mkdirSync(dir);
    // Only the decode and checksum lines (no age download): the build's first commands up to the checksum.
    const lines = install.split("\n");
    const upto = lines.findIndex((l) => l.includes("sha256sum -c"));
    execFileSync("bash", ["-c", lines.slice(0, upto + 1).join("\n")], { cwd: dir, stdio: "pipe" });
    for (const p of EMBEDDED_PATHS) expect(fs.readFileSync(path.join(dir, p), "utf8")).toBe(fs.readFileSync(path.join(ROOT, p), "utf8"));
  });

  it("a changed embedded byte fails the build's checksum", () => {
    const dir = path.join(tmp, "tampered");
    fs.mkdirSync(dir);
    const lines = install.split("\n");
    const upto = lines.findIndex((l) => l.includes("sha256sum -c"));
    expect(upto).toBeGreaterThan(0);
    const body = lines.slice(0, upto).join("\n") + "\nprintf '#' >> ops/backup/backup.sh\n" + lines[upto];
    const r = spawnSync("bash", ["-c", body], { cwd: dir, encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("ops/backup/backup.sh: FAILED");
  });

  it("buildTemplate refuses a missing embedded file", () => {
    const partial: Record<string, string> = { ...files };
    delete partial["ops/backup/backup.sh"];
    expect(() => buildTemplate(partial)).toThrow(/missing embedded file ops\/backup\/backup.sh/);
  });
});

describe("render.mjs CLI", () => {
  const sink = () => {
    let text = "";
    return { write: (s: string) => ((text += s), true), get text() { return text; } };
  };

  it("--out renders with the PO's pins (params file, ref, account) and --check with placeholders", () => {
    const out = path.join(tmp, "stack.json");
    const params = path.join(tmp, "params.json");
    const recipients = `${recipient()},${recipient()}`;
    fs.writeFileSync(params, JSON.stringify([{ ParameterKey: "AgeRecipients", ParameterValue: recipients }]));
    const so = sink();
    expect(main(["--out", out, "--params", params, "--project-ref", "abcdefghijklmnopqrst", "--account-id", "123456789012"], { root: ROOT, stdout: so, stderr: sink() })).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toBe(renderTemplate(files, { projectRef: "abcdefghijklmnopqrst", accountId: "123456789012", recipients }));
    const check = sink();
    expect(main(["--check"], { root: ROOT, stdout: check, stderr: sink() })).toBe(0);
    expect(check.text).toContain(`render: ${Buffer.byteLength(rendered)} bytes`);
    expect(check.text).toContain("placeholder pins: not deployable");
  });

  it("--out refuses missing pins, a bad ref or account id, and the repository's placeholder parameters file", () => {
    const out = path.join(tmp, "refused.json");
    const params = path.join(tmp, "params-ok.json");
    fs.writeFileSync(params, JSON.stringify([{ ParameterKey: "AgeRecipients", ParameterValue: `${recipient()},${recipient()}` }]));
    const cases: [string[], number, string][] = [
      [["--out", out], 2, "usage"],
      [["--out", out, "--params", params, "--project-ref", "abcdefghijklmnopqrst"], 2, "usage"],
      [["--out", out, "--params", params, "--project-ref", "short", "--account-id", "123456789012"], 1, "project ref"],
      [["--out", out, "--params", params, "--project-ref", "abcdefghijklmnopqrst", "--account-id", "12345"], 1, "account id"],
      [["--out", out, "--params", path.join(ROOT, "ops/backup/production/parameters.example.json"), "--project-ref", "abcdefghijklmnopqrst", "--account-id", "123456789012"], 1, "AgeRecipients"],
      [["--out", out, "--params", path.join(tmp, "missing.json"), "--project-ref", "abcdefghijklmnopqrst", "--account-id", "123456789012"], 1, "parameters JSON"],
    ];
    for (const [argv, code, msg] of cases) {
      const err = sink();
      expect(main(argv, { root: ROOT, stdout: sink(), stderr: err })).toBe(code);
      expect(err.text).toContain(msg);
    }
    expect(fs.existsSync(out)).toBe(false);
  });

  it("--check-recipients accepts two distinct public keys from stdin and refuses one, a duplicate, a private key or an argument", () => {
    const a = recipient();
    const b = recipient();
    expect(main(["--check-recipients"], { root: ROOT, stdin: () => `${a},${b}\n`, stdout: sink(), stderr: sink() })).toBe(0);
    for (const line of [a, `${a},${a}`, `${a}, ${b}`, "AGE-SECRET-KEY-1" + "Q".repeat(58)]) {
      const err = sink();
      expect(main(["--check-recipients"], { root: ROOT, stdin: () => line, stdout: sink(), stderr: err })).toBe(1);
      expect(err.text).toContain("AgeRecipients refused");
    }
    expect(main(["--check-recipients", `${a},${b}`], { root: ROOT, stdout: sink(), stderr: sink() })).toBe(2);
    expect(checkRecipients(`${a},${b}`)).toEqual({ ok: true, count: 2 });
  });

  it("refuses unknown usage", () => {
    expect(main([], { root: ROOT, stdout: sink(), stderr: sink() })).toBe(2);
    expect(main(["--out"], { root: ROOT, stdout: sink(), stderr: sink() })).toBe(2);
    expect(main(["--check", "x"], { root: ROOT, stdout: sink(), stderr: sink() })).toBe(2);
  });
});
