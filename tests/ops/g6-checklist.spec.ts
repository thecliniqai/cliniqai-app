/**
 * G6 checklist generator (V2-15 15-06; scripts/prod/g6-checklist.mjs).
 * - Every line of the roadmap's §17.1 maps to a rule (none "unmapped"), including the amended X1 (Resend) and X2 (/api/v1 per clinic) lines.
 * - The AI/Vertex line is "N/A unless scribe on" and not a blocker by default; --scribe-on makes it a PO action. The /api/v1 vendor DPA is
 *   N/A unless --api-v1-on. The legal pages line is "D2 pending (PO)".
 * - The output lists the PO actions in order (each with a runbook and a verify command), separately from the code-proved lines (CI link) and
 *   the N/A lines. A code line with an open PO part stays open.
 * - The readiness checker's JSON ({line, status, evidence}) marks a PO line done on pass and FAILING on fail; unknown lines are listed, never
 *   dropped; malformed or secret-shaped input is refused. Pasted verification that looks like a secret or an e-mail is refused.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classify, lineStatus, main, parseReadiness, parseSection, render, RULES } from "../../scripts/prod/g6-checklist.mjs";

type Item = { group: string; text: string };

const SECTION = [
  "### 17.1 UAT start (G6)",
  "",
  "**Security and privacy (both steps)**",
  "- [ ] **ADR-0005 at go-live (C50):** the exception register holds only `/api/v1` + `lib/api/**`; `/api/v1` is off by default; on only per clinic; scoped keys; vendor DPA done.",
  "- [ ] Privacy notice, Terms, Refund & Cancellation, Pricing and Contact pages published (SUB-10).",
  "**Infrastructure: Supabase Free during UAT**",
  "- [ ] New production Supabase project in Mumbai (`ap-south-1`).",
  "- [ ] Approval-gated migrations; migrations reproducible from scratch in CI.",
  "- [ ] Resend production domain (DKIM/SPF/DMARC) passing on the `auth.` subdomain; Send Email hook healthy.",
  "**AI**",
  "- [ ] Vertex `asia-south1` regional endpoint only; kill switch drill done; L3 eval report attached.",
  "**Product and operations**",
  "- [ ] Security headers + CSP live.",
  "- [ ] UAT clinics, success metrics and the UAT-start go/no-go decision recorded by the PO.",
  "",
  "### 17.2 Paid launch (G7)",
].join("\n");

const items = (): Item[] => parseSection(SECTION);
const section = (md: string, heading: string) => {
  const start = md.indexOf(`## ${heading}`);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const next = md.indexOf("\n## ", start + 3);
  return md.slice(start, next < 0 ? undefined : next);
};
const rowOf = (md: string, text: string) => md.split("\n").find((l) => l.startsWith("| ") && l.includes(text)) ?? "";

describe("the roadmap's §17.1 as committed", () => {
  const md = main(["--ci-run", "1234567", "--repo", "o/r"]);

  it("every line is mapped; the amended X1 and X2 lines classify as Resend (PO) and /api/v1 (code)", () => {
    expect(md).not.toContain("Unmapped");
    expect(md).not.toContain("| unmapped |");
    const every = section(md, "Every line");
    expect(rowOf(every, "Resend production domain")).toContain("| po | PO action pending |");
    expect(rowOf(every, "ADR-0005 at go-live")).toContain("| code | proved (CI) |");
    expect(rowOf(every, "Vertex `asia-south1`")).toContain("| conditional | N/A unless scribe on |");
    expect(rowOf(every, "Privacy notice, Terms")).toContain("| legal | D2 pending (PO) |");
  });

  it("the CI link names the run; Totals add up to the number of lines", () => {
    expect(md).toContain("https://github.com/o/r/actions/runs/1234567");
    const m = /Totals: (\d+) done, (\d+) open \(blocking\), (\d+) N\/A, of (\d+) lines\./.exec(md);
    expect(m).not.toBeNull();
    const [done, open, na, total] = m!.slice(1).map(Number);
    expect(done + open + na).toBe(total);
    expect(na).toBe(1); // the Vertex line only, by default
  });
});

describe("render", () => {
  it("lists PO actions in order with a runbook and a verify command each, apart from code-proved and N/A lines", () => {
    const md = render(items(), { ciRun: "1234567", repo: "o/r" });
    const po = section(md, "PO actions, in order");
    const rows = po.split("\n").filter((l) => /^\| \d+ \|/.test(l));
    expect(rows[0]).toContain("Decide D2");
    expect(rows[0]).toContain("D2 pending (PO)");
    expect(rows.at(-1)).toContain("go/no-go");
    for (const r of rows) {
      const cells = r.split("|").map((c) => c.trim());
      expect(cells[5], r).not.toBe(""); // runbook
      expect(cells[6], r).not.toBe(""); // verify
    }
    // NEXT-PHASES-PLAN §3 order: Supabase (4.1) before migrations (4.2) before Resend (6).
    const at = (t: string) => rows.findIndex((r) => r.includes(t));
    expect(at("Supabase production")).toBeLessThan(at("production-migrate"));
    expect(at("production-migrate")).toBeLessThan(at("Resend production"));
    expect(po).toContain("N/A unless scribe on (required only if the scribe is switched on at UAT start");
    expect(po).toContain("N/A unless /api/v1 on");

    const code = section(md, "Code-proved lines");
    expect(rowOf(code, "Security headers")).toContain("| proved (CI) | https://github.com/o/r/actions/runs/1234567 |");
    expect(rowOf(code, "Approval-gated migrations")).toContain("proved (CI); PO part pending");
    expect(section(md, "N/A lines")).toContain("Vertex");
  });

  it("without a CI run a code line is 'pending CI run'", () => {
    expect(rowOf(render(items(), {}), "Security headers + CSP live")).toContain("pending CI run");
  });

  it("--scribe-on makes the Vertex line and its PO action required", () => {
    const md = render(items(), { ciRun: "1234567", scribeOn: true });
    expect(rowOf(section(md, "Every line"), "Vertex")).toContain("| conditional | PO action pending |");
    expect(rowOf(section(md, "PO actions, in order"), "AI: Vertex")).toContain("| pending |");
    expect(section(md, "N/A lines")).toContain("None.");
  });

  it("--api-v1-on makes the vendor DPA a pending PO action", () => {
    expect(rowOf(section(render(items(), { apiV1On: true }), "PO actions, in order"), "vendor DPA")).toContain("| pending |");
  });

  it("the PO's verification closes a PO action; a code line whose PO part is verified is done", () => {
    const md = render(items(), { ciRun: "1234567", verified: { migrations: "run 98765 approved 2027-01-10", "supabase-prod": "verified 2027-01-09" } });
    expect(rowOf(section(md, "Code-proved lines"), "Approval-gated migrations")).toContain("| proved (CI) |");
    expect(rowOf(section(md, "Every line"), "New production Supabase project")).toContain("done (PO verified)");
  });

  it("refuses verification text that looks like a secret or an e-mail address", () => {
    expect(() => render(items(), { verified: { email: "owner@example.test" } })).toThrow("verification_text_looks_secret");
    expect(() => render(items(), { verified: { email: "rzp_live_ABCDEFGH" } })).toThrow("verification_text_looks_secret");
  });

  it("the old SES wording still maps to the e-mail rule (X1), never to 'unmapped'", () => {
    expect(classify({ group: "", text: "SES production access (out of sandbox) with DKIM" }).id).toBe("email");
    expect(classify({ group: "", text: "Resend production domain (DKIM/SPF/DMARC)" }).id).toBe("email");
    expect(classify({ group: "", text: "something new" }).id).toBe("unmapped");
  });
});

describe("nightly-evidence lines (k6, LHCI, 7 green nightlies)", () => {
  it("a PR CI run does not prove them; pasted nightly run ids do", () => {
    const perf = RULES.find((r) => r.id === "perf")!;
    expect(lineStatus(perf, { ciRun: "1234567" }).line).toBe("CI gate in place; nightly evidence pending");
    expect(lineStatus(perf, { ciRun: "1234567", verified: { perf: "nightly 111, 222" } }).line).toBe("proved (CI + nightly run ids)");
    const rc = RULES.find((r) => r.id === "release-criteria")!;
    expect(lineStatus(rc, { ciRun: "1234567" }).line).toBe("CI gate in place; nightly evidence pending");
  });
});

describe("readiness input (C1's machine-readable output)", () => {
  it("reads check-readiness.mjs --json as printed (results/proves): fail wins per rule, info is skip, evidence is check ids only", () => {
    const r = parseReadiness({
      results: [
        { id: "env-schema", status: "pass", detail: "ok", proves: ["headers (dev shortcuts impossible in production: env schema)"] },
        { id: "dev-shortcuts", status: "fail", detail: "TEST_NOW set", proves: ["headers (dev shortcuts impossible in production: TEST_NOW, Fake, dev routes)"] },
        { id: "security-txt", status: "fail", detail: "contains a REPLACE-ME placeholder", proves: ["incident (security contact published)"] },
        { id: "plan-ids", status: "pass", detail: "0 test-looking", proves: ["razorpay-live (no test plan ids, no AI plan IDs)"] },
        { id: "razorpay-mode", status: "info", detail: "not pasted", proves: ["razorpay-live (live mode)"] },
      ],
    });
    expect(r.get("headers")).toEqual({ status: "fail", evidence: "check dev-shortcuts" });
    expect(r.get("incident")).toEqual({ status: "fail", evidence: "check security-txt" });
    expect(r.get("razorpay-live")).toEqual({ status: "pass", evidence: "check plan-ids" });
    expect(() => parseReadiness({ results: [{ id: "x", status: "maybe", proves: [] }] })).toThrow("readiness_format");
  });

  it("pass marks a PO line done, fail marks it FAILING, unknown lines are listed", () => {
    const readiness = parseReadiness({
      checks: [
        { line: "supabase-prod", status: "pass", evidence: "project ref ok, region ap-south-1" },
        { line: "email", status: "fail", evidence: "DMARC missing" },
        { line: "security-txt-extra", status: "warn", evidence: "expiry in 20 days" },
      ],
    });
    const md = render(items(), { ciRun: "1234567", readiness });
    const every = section(md, "Every line");
    expect(rowOf(every, "New production Supabase project")).toContain("done (readiness)");
    expect(rowOf(every, "Resend production domain")).toContain("FAILING (readiness)");
    expect(rowOf(every, "Resend production domain")).toContain("readiness fail: DMARC missing");
    expect(section(md, "Readiness entries not mapped to a 17.1 line")).toContain("security-txt-extra: warn");
  });

  it("accepts a bare array; refuses a malformed entry and secret-shaped evidence", () => {
    expect(parseReadiness([{ line: "admin", status: "skip" }]).get("admin")).toEqual({ status: "skip", evidence: "" });
    expect(() => parseReadiness({ results: [] })).toThrow("readiness_format");
    expect(() => parseReadiness([{ line: "admin", status: "ok" }])).toThrow("readiness_format");
    expect(() => parseReadiness([{ line: "Admin Line", status: "pass" }])).toThrow("readiness_format");
    expect(() => parseReadiness([{ line: "admin", status: "pass", evidence: "key eyJhbGciOiJIUzI1NiJ9" }])).toThrow("readiness_evidence_looks_secret");
    expect(() => parseReadiness([{ line: "admin", status: "pass", evidence: "admin@example.test" }])).toThrow("readiness_evidence_looks_secret");
  });

  it("main reads --readiness from a file and refuses .env paths and bad arguments", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g6-"));
    const file = path.join(dir, "readiness.json");
    fs.writeFileSync(file, JSON.stringify([{ line: "admin", status: "pass", evidence: "two factors" }]));
    expect(rowOf(main(["--readiness", file]), "Platform admin bootstrapped")).toContain("done (readiness)");
    expect(() => main(["--readiness", path.join(dir, ".env.production")])).toThrow("env_files_are_never_read");
    expect(() => main(["--ci-run", "abc"])).toThrow("bad_ci_run");
    expect(() => main(["--repo", "a b"])).toThrow("bad_repo");
    expect(() => main(["--nope"])).toThrow("unknown_argument");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

it("rule ids are unique and every PO action names a runbook and a verify command", () => {
  const ids = RULES.map((r: { id: string }) => r.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const r of RULES as Array<{ id: string; po?: { runbook: string; verify: string } }>) {
    if (r.po) expect(r.po.runbook.length * r.po.verify.length, r.id).toBeGreaterThan(0);
  }
});
