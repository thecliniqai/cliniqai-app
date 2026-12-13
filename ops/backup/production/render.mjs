#!/usr/bin/env node
/**
 * Renders the production backup CloudFormation template (ops/backup/production/stack.mjs) with the embedded scripts
 * read from this checkout. The PO runs it in AWS CloudShell from a checkout of the release tag
 * (docs/ops/backup-restore.md, production section), then deploys the output. No AWS call, no network.
 *
 * Usage:
 *   node ops/backup/production/render.mjs --out <file.json> --params <params.json> --project-ref <ref> --account-id <id>
 *       write the deployable template (refuses > 51,200 bytes). V2-15 review R-1: the production project ref, the backup
 *       account id (hence the bucket), the S3 endpoint and the SHA-256 of AgeRecipients (read from the filled-in
 *       parameters file) are baked into the SHA-pinned buildspec; run-backup.sh refuses any environment that differs, and
 *       the template refuses another account or another AgeRecipients value. The repository holds placeholders only.
 *   node ops/backup/production/render.mjs --check                render in memory with placeholder pins (undeployable),
 *       print bytes and embedded digests
 *   node ops/backup/production/render.mjs --check-recipients     read ONE line from stdin: the AgeRecipients value
 * Exit: 0 ok; 1 refused (size, recipients); 2 usage.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EMBEDDED_PATHS,
  PINNED_PATH,
  PLACEHOLDER_PINS,
  TEMPLATE_MAX_BYTES,
  checkRecipients,
  pinsError,
  renderPinned,
  renderTemplate,
  sha256,
} from "./stack.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** @param {string} root */
export function readEmbeddedFiles(root = ROOT) {
  return Object.fromEntries(EMBEDDED_PATHS.map((p) => [p, fs.readFileSync(path.join(root, p), "utf8")]));
}

/**
 * @param {string[]} argv
 * @param {{ root?: string, stdin?: () => string, stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [deps]
 * @returns {number}
 */
export function main(argv, deps = {}) {
  const { root = ROOT, stdin = () => fs.readFileSync(0, "utf8"), stdout = process.stdout, stderr = process.stderr } = deps;
  const usage = "usage: render.mjs --out <file.json> --params <params.json> --project-ref <ref> --account-id <id> | --check | --check-recipients (one line on stdin)\n";
  const [cmd, value, ...rest] = argv;
  if (!["--out", "--check", "--check-recipients"].includes(cmd ?? "") || (cmd !== "--out" && rest.length > 0)) {
    stderr.write(usage);
    return 2;
  }
  if (cmd === "--check-recipients") {
    if (value !== undefined) {
      stderr.write("render: --check-recipients reads the value from stdin, never from an argument\n");
      return 2;
    }
    const r = checkRecipients(stdin().split("\n")[0]);
    if (!r.ok) {
      stderr.write(`render: AgeRecipients refused: ${r.error}\n`);
      return 1;
    }
    stdout.write(`render: AgeRecipients ok (${r.count} recipients)\n`);
    return 0;
  }
  let pins = PLACEHOLDER_PINS;
  if (cmd === "--out") {
    const flags = {};
    for (let i = 0; i < rest.length; i += 2) {
      if (!["--params", "--project-ref", "--account-id"].includes(rest[i]) || rest[i + 1] === undefined) {
        stderr.write(usage);
        return 2;
      }
      flags[rest[i]] = rest[i + 1];
    }
    if (!value || value.startsWith("--") || !flags["--params"] || !flags["--project-ref"] || !flags["--account-id"]) {
      stderr.write(usage);
      return 2;
    }
    let recipients;
    try {
      const params = JSON.parse(fs.readFileSync(flags["--params"], "utf8"));
      recipients = params.find((p) => p.ParameterKey === "AgeRecipients")?.ParameterValue;
    } catch {
      stderr.write("render: --params is not a readable CloudFormation parameters JSON file\n");
      return 1;
    }
    pins = { projectRef: flags["--project-ref"], accountId: flags["--account-id"], recipients };
    const err = pinsError(pins);
    if (err) {
      stderr.write(`render: refused: ${err}\n`);
      return 1;
    }
  }
  if (cmd === "--check" && value !== undefined) {
    stderr.write("usage: render.mjs --check\n");
    return 2;
  }
  const files = readEmbeddedFiles(root);
  const json = renderTemplate(files, pins);
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > TEMPLATE_MAX_BYTES) {
    stderr.write(`render: template is ${bytes} bytes, over the ${TEMPLATE_MAX_BYTES}-byte inline limit\n`);
    return 1;
  }
  if (cmd === "--out") fs.writeFileSync(value, json);
  stdout.write(`render: ${bytes} bytes${cmd === "--out" ? ` -> ${value}` : ""}\n`);
  for (const p of EMBEDDED_PATHS) stdout.write(`  ${sha256(files[p])}  ${p}\n`);
  stdout.write(`  ${sha256(renderPinned(pins))}  ${PINNED_PATH}${pins === PLACEHOLDER_PINS ? " (placeholder pins: not deployable)" : ""}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
