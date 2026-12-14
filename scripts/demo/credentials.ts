/**
 * CLQ-20: where the demo logins' passwords live. Never in the repository, never on stdout: a mode-600 file in a
 * mode-700 directory outside the checkout (default `~/.clinicos-demo/<target>-logins.tsv`).
 *
 * Passwords: derived from DEMO_PASSWORD_SECRET when it is set (HMAC-SHA256 per login, stable across daily resets, so
 * marketing's password manager stays valid), else reused from an existing credentials file, else random.
 */
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLINICS, staffEmail, type ClinicSpec } from "./clinics";

export const MIN_PASSWORD_SECRET = 32;

/** The credentials file for `target`; refuses any path inside `repoRoot`. */
export function credentialsPath(target: string, given: string | null, repoRoot: string, home = os.homedir()): string {
  const file = path.resolve(given ?? path.join(home, ".clinicos-demo", `${target}-logins.tsv`));
  const real = (p: string): string => {
    // Resolve symlinks on the nearest existing ancestor, so a link into the checkout is caught too.
    let dir = p;
    const tail: string[] = [];
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
      tail.unshift(path.basename(dir));
      dir = path.dirname(dir);
    }
    return path.join(fs.realpathSync(dir), ...tail);
  };
  const rel = path.relative(real(path.resolve(repoRoot)), real(file));
  const outside = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if (!outside) throw new Error("the credentials file must be outside the repository");
  return file;
}

export function derivePassword(secret: string, email: string): string {
  return `Dm-${createHmac("sha256", secret).update(email).digest("base64url").slice(0, 22)}9!`;
}

function readExisting(file: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const [email, password] = line.split("\t");
    if (email && password && email.includes("@") && !email.startsWith("#")) out.set(email, password);
  }
  return out;
}

export function passwordsFor(file: string, secret: string | undefined, clinics: readonly ClinicSpec[] = CLINICS): Map<string, string> {
  const s = secret ?? "";
  if (s !== "" && s.length < MIN_PASSWORD_SECRET) throw new Error(`DEMO_PASSWORD_SECRET must be at least ${MIN_PASSWORD_SECRET} characters`);
  const existing = readExisting(file);
  const out = new Map<string, string>();
  for (const c of clinics) {
    for (const st of c.staff) {
      const email = staffEmail(c, st);
      out.set(email, s ? derivePassword(s, email) : (existing.get(email) ?? `Dm-${randomBytes(16).toString("base64url")}9!`));
    }
  }
  return out;
}

/** Writes the file atomically with mode 600 (directory 700). */
export function writeCredentials(file: string, rows: { email: string; password: string; clinic: string; name: string; roles: string[] }[]): void {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } else if ((fs.statSync(dir).mode & 0o077) !== 0) {
    // An existing directory is never changed: one that others can read or enter is refused.
    throw new Error("the credentials file's directory is accessible to other users; use a private (mode 700) directory");
  }
  const lines = ["# email\tpassword\tclinic\tname\troles  (CLQ-20 demo logins; synthetic data only; never commit or paste in a ticket)"];
  for (const r of rows) lines.push([r.email, r.password, r.clinic, r.name, r.roles.join("+")].join("\t"));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${lines.join("\n")}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}
