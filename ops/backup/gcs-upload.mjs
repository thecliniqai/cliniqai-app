#!/usr/bin/env node
/**
 * Create-only upload of one encrypted backup archive to Google Cloud Storage (environments plan C9; PO decision D6
 * 2026-12-21: production backups in GCS asia-south1, in a separate GCP project). Called by ops/backup/backup.sh with
 * BACKUP_TARGET=gcs inside the production Cloud Run job (ops/backup/production/), never on a GitHub runner.
 *
 *   1. An OAuth access token for the job's own service account comes from the metadata server (Cloud Run). No key file,
 *      no HMAC key, no secret in the environment; the account holds only roles/storage.objectCreator on the bucket.
 *   2. JSON API simple upload (`uploadType=media`) streamed from the file with an exact Content-Length, and
 *      `ifGenerationMatch=0`: GCS refuses the request if an object of that name exists, so an archive is never replaced
 *      (the bucket's retention policy forbids deleting or replacing it as well).
 *   3. The object resource GCS returns must name the same bucket and key, the same size and the MD5 computed here.
 *
 * Prints one line (`gcs-upload: ok ...` or the refusal); never the token. No dependency: Node built-ins only.
 *
 * Usage: node ops/backup/gcs-upload.mjs --bucket <bucket> --key <prefix/yyyy-mm-ddTHHMMSSZ.tar.age> --file <path>
 * Exit 0 = uploaded and verified, 1 = upload or verification failed, 2 = usage.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";

export const METADATA_TOKEN_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
export const GCS_UPLOAD_BASE = "https://storage.googleapis.com";
/** GCS bucket names (no dots: the backup bucket never needs a domain-named bucket). */
export const BUCKET = /^[a-z0-9][a-z0-9_-]{1,61}[a-z0-9]$/;
/** The object key rule of ops.backup_runs.object_key (migration 000032). */
export const OBJECT_KEY = /^[a-z0-9-]+\/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\.tar\.age$/;

/** @returns {{ ok: true, bucket: string, key: string, file: string } | { ok: false, problem: string }} */
export function parseArgs(argv) {
  const out = { bucket: "", key: "", file: "" };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!["--bucket", "--key", "--file"].includes(flag) || value === undefined) {
      return { ok: false, problem: "usage: gcs-upload.mjs --bucket <bucket> --key <key> --file <path>" };
    }
    out[flag.slice(2)] = value;
  }
  if (!BUCKET.test(out.bucket)) return { ok: false, problem: "--bucket is not a valid bucket name" };
  if (!OBJECT_KEY.test(out.key)) return { ok: false, problem: "--key must look like <prefix>/<yyyy-mm-ddTHHMMSSZ>.tar.age" };
  if (!out.file) return { ok: false, problem: "--file is required" };
  return { ok: true, ...out };
}

/** The JSON API simple-upload URL with the create-only precondition. */
export function uploadUrl(bucket, key, base = GCS_UPLOAD_BASE) {
  const q = new URLSearchParams({ uploadType: "media", ifGenerationMatch: "0", name: key });
  return `${base}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${q.toString()}`;
}

/** Base64 MD5 (GCS's `md5Hash` format) and byte size of a file, streamed. */
export async function fileDigest(file) {
  const hash = createHash("md5");
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { md5: hash.digest("base64"), size };
}

/**
 * Problems with the object resource GCS returned for the upload (empty = verified).
 * @param {unknown} object
 * @param {{ bucket: string, key: string, md5: string, size: number }} expected
 */
export function verifyObject(object, expected) {
  const o = /** @type {Record<string, unknown>} */ (object && typeof object === "object" ? object : {});
  const problems = [];
  if (o.bucket !== expected.bucket) problems.push("the response names another bucket");
  if (o.name !== expected.key) problems.push("the response names another object");
  if (String(o.size) !== String(expected.size)) problems.push("the stored size differs from the local file");
  if (o.md5Hash !== expected.md5) problems.push("the stored MD5 differs from the local file");
  return problems;
}

/** Access token of the job's service account from the metadata server. */
export async function metadataToken(fetchImpl = fetch, url = METADATA_TOKEN_URL) {
  const res = await fetchImpl(url, { headers: { "Metadata-Flavor": "Google" } });
  if (!res.ok) throw new Error(`metadata server answered ${res.status} (is this the Cloud Run job?)`);
  const body = await res.json();
  if (typeof body?.access_token !== "string" || body.access_token.length < 20) throw new Error("metadata server returned no access token");
  return body.access_token;
}

/** Streams the file to `url` with an exact Content-Length; resolves `{ status, body }`. */
export function putFile(url, file, size, token) {
  const target = new URL(url);
  const lib = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      target,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(size),
        },
        timeout: 30 * 60 * 1000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("upload timed out")));
    req.on("error", reject);
    fs.createReadStream(file).on("error", reject).pipe(req);
  });
}

/** GCS's error message from a JSON error body, without anything that looks like a credential. */
function errorMessage(body) {
  try {
    const m = JSON.parse(body)?.error?.message;
    if (typeof m === "string") return m.replace(/ya29\.[A-Za-z0-9._-]+/g, "<token>").slice(0, 200);
  } catch {
    /* not JSON */
  }
  return "no error message";
}

/**
 * @param {{ argv: string[], fetchImpl?: typeof fetch, tokenUrl?: string, uploadBase?: string }} options
 * @returns {Promise<{ exitCode: number, line: string }>}
 */
export async function runUpload({ argv, fetchImpl = fetch, tokenUrl = METADATA_TOKEN_URL, uploadBase = GCS_UPLOAD_BASE }) {
  const args = parseArgs(argv);
  if (!args.ok) return { exitCode: 2, line: `gcs-upload: ${args.problem}` };
  if (!fs.existsSync(args.file)) return { exitCode: 2, line: "gcs-upload: --file does not exist" };
  const { md5, size } = await fileDigest(args.file);
  let token;
  try {
    token = await metadataToken(fetchImpl, tokenUrl);
  } catch (e) {
    return { exitCode: 1, line: `gcs-upload: ${e instanceof Error ? e.message : "token request failed"}` };
  }
  let res;
  try {
    res = await putFile(uploadUrl(args.bucket, args.key, uploadBase), args.file, size, token);
  } catch (e) {
    return { exitCode: 1, line: `gcs-upload: upload failed (${e instanceof Error ? e.message : "network error"})` };
  }
  if (res.status === 412) return { exitCode: 1, line: "gcs-upload: refused: an object with this key already exists (never replaced)" };
  if (res.status < 200 || res.status > 299) {
    return { exitCode: 1, line: `gcs-upload: upload failed (HTTP ${res.status}: ${errorMessage(res.body)})` };
  }
  let object;
  try {
    object = JSON.parse(res.body);
  } catch {
    return { exitCode: 1, line: "gcs-upload: the upload response is not JSON" };
  }
  const problems = verifyObject(object, { bucket: args.bucket, key: args.key, md5, size });
  if (problems.length) return { exitCode: 1, line: `gcs-upload: verification failed: ${problems.join("; ")}` };
  return { exitCode: 0, line: `gcs-upload: ok key=${args.key} bytes=${size} md5=verified` };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { exitCode, line } = await runUpload({ argv: process.argv.slice(2) });
  (exitCode === 0 ? console.log : console.error)(line);
  process.exit(exitCode);
}
