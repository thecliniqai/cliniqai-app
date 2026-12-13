#!/usr/bin/env node
/**
 * Renders the production backup CloudFormation template (ops/backup/production/stack.mjs) with the embedded scripts
 * read from this checkout. The PO runs it in AWS CloudShell from a checkout of the release tag
 * (docs/ops/backup-restore.md, production section), then deploys the output. No AWS call, no network.
 *
 * Usage:
 *   node ops/backup/production/render.mjs --out <file.json>      write the template (refuses > 51,200 bytes)
 *   node ops/backup/production/render.mjs --check                render in memory, print bytes and embedded digests
 *   node ops/backup/production/render.mjs --check-recipients     read ONE line from stdin: the AgeRecipients value
 * Exit: 0 ok; 1 refused (size, recipients); 2 usage.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EMBEDDED_PATHS, TEMPLATE_MAX_BYTES, checkRecipients, renderTemplate, sha256 } from "./stack.mjs";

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
  const [cmd, value, ...rest] = argv;
  if (rest.length > 0 || !["--out", "--check", "--check-recipients"].includes(cmd ?? "")) {
    stderr.write("usage: render.mjs --out <file.json> | --check | --check-recipients (one line on stdin)\n");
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
  if (cmd === "--out" && !value) {
    stderr.write("usage: render.mjs --out <file.json>\n");
    return 2;
  }
  if (cmd === "--check" && value !== undefined) {
    stderr.write("usage: render.mjs --check\n");
    return 2;
  }
  const files = readEmbeddedFiles(root);
  const json = renderTemplate(files);
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > TEMPLATE_MAX_BYTES) {
    stderr.write(`render: template is ${bytes} bytes, over the ${TEMPLATE_MAX_BYTES}-byte inline limit\n`);
    return 1;
  }
  if (cmd === "--out") fs.writeFileSync(value, json);
  stdout.write(`render: ${bytes} bytes${cmd === "--out" ? ` -> ${value}` : ""}\n`);
  for (const p of EMBEDDED_PATHS) stdout.write(`  ${sha256(files[p])}  ${p}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
