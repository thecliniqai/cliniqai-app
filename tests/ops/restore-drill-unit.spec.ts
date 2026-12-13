/**
 * V2-15 15-04 (FT-02, G6): scripts/ops/restore-drill.mjs without a database. Argument parsing (hosted flags and
 * connection strings refused), the loopback rule, the "target is not the source" rule, the derived target config,
 * the dump row counting, the TAP summary and the RPO/RTO arithmetic; and main() with a recording fake runner, proving
 * every refusal happens before any dump or restore command (the real two-stack drill is tests/ops/restore-drill.spec.ts).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  PORT_BASES,
  RESET_DEFAULT_PRIVILEGES,
  assertDistinctStacks,
  assertLoopbackDbUrl,
  compareCounts,
  computeTimings,
  countCopyRows,
  deriveTargetConfig,
  isLoopbackHost,
  main,
  parseArgs,
  parseCountsTsv,
  parseStatusEnv,
  projectIdOf,
  redact,
  skipManagedParameterGrants,
  summarizeTap,
} from "../../scripts/ops/restore-drill.mjs";

const ROOT = path.resolve(__dirname, "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "restore-drill-unit-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const DRILL_TOML = fs.readFileSync(path.join(ROOT, "ops/restore-drill/supabase/config.toml"), "utf8");

describe("parseArgs", () => {
  it("accepts the local mode and defaults the suite to supabase/tests/database", () => {
    const r = parseArgs(["--local", "--target-workdir", "/w/t"]);
    expect(r.ok && r.opts).toMatchObject({ local: true, targetWorkdir: "/w/t", pgtap: "supabase/tests/database", startTarget: false });
  });

  it.each([
    [["--target-workdir", "/w/t"], "--local is required"],
    [["--local"], "--target-workdir is required"],
    [["--local", "--target-workdir", "/w/t", "--db-url", "x"], "refusing `--db-url`"],
    [["--local", "--target-workdir", "/w/t", "--linked"], "refusing `--linked`"],
    [["--local", "--target-workdir", "/w/t", "--project-ref", "abc"], "refusing `--project-ref`"],
    [["--local", "--target-workdir", "postgresql://u:p@db.example.invalid:5432/postgres"], "refusing a connection string"],
    [["--local", "--target-workdir", "/w/t", "--init-target"], "--init-target needs --target-offset"],
    [["--local", "--target-workdir", "/w/t", "--target-offset", "900"], "only with --init-target"],
    [["--local", "--target-workdir", "/w/t", "--init-target", "--target-offset", "0"], "offset 0 is the primary stack"],
    [["--local", "--target-workdir", "/w/t", "--init-target", "--target-offset", "12000"], "above 65535"],
    [["--local", "--target-workdir", "/w/t", "--pgtap", "../etc"], "under supabase/tests/"],
    [["--local", "--target-workdir", "/w/t", "--pgtap", "/abs/supabase/tests"], "under supabase/tests/"],
    [["--local", "--target-workdir", "/w/t", "--target-project-id", "Bad_Id"], "--target-project-id"],
    [["--local", "--target-workdir", "/w/t", "--evidence"], "--evidence needs a value"],
    [["--local", "--target-workdir", "/w/t", "--force"], "unknown argument `--force`"],
  ])("refuses %j", (argv, message) => {
    const r = parseArgs(argv);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain(message);
  });
});

describe("loopback rule", () => {
  it.each(["127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST.", "::1", "[::1]", "::ffff:127.0.0.1"])("%s is loopback", (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it.each(["10.0.0.5", "192.168.1.2", "host.docker.internal", "db.example.invalid", "127.0.0.1.example.invalid", "0.0.0.0", "127.300.0.1", ""])(
    "%s is not loopback",
    (h) => {
      expect(isLoopbackHost(h)).toBe(false);
    },
  );

  it("returns host and port of a loopback URL and refuses every other host or scheme", () => {
    expect(assertLoopbackDbUrl("postgresql://postgres:postgres@127.0.0.1:55122/postgres", "source")).toEqual({ host: "127.0.0.1", port: 55122 });
    expect(() => assertLoopbackDbUrl("postgresql://postgres:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres", "target")).toThrow(
      /target database is not on a loopback host/,
    );
    expect(() => assertLoopbackDbUrl("https://127.0.0.1:55122/postgres", "target")).toThrow(/postgres or postgresql scheme/);
    expect(() => assertLoopbackDbUrl("not a url", "source")).toThrow(/not a URL/);
  });
});

describe("assertDistinctStacks", () => {
  const src = { workdir: "/w/src", projectId: "clinicospr3c3", port: 55122 };
  it("accepts a second stack", () => {
    expect(() => assertDistinctStacks(src, { workdir: "/w/tgt", projectId: "clinicos-restore", port: 55222 })).not.toThrow();
  });
  it.each([
    [{ workdir: "/w/src/", projectId: "x-restore", port: 55222 }, /target workdir is the source workdir/],
    [{ workdir: "/w/tgt", projectId: "clinicospr3c3", port: 55222 }, /source's project id/],
    [{ workdir: "/w/tgt", projectId: "clinicos-restore", port: 55122 }, /port is the source's/],
    [{ workdir: "/w/tgt", projectId: "clinicos-restore", port: 54322 }, /primary stack's default/],
  ])("refuses %j", (target, re) => {
    expect(() => assertDistinctStacks(src, target)).toThrow(re);
  });
});

describe("deriveTargetConfig", () => {
  it("sets the project id, every port to base + offset and the auth site URL, seeds off", () => {
    const out = deriveTargetConfig(DRILL_TOML, { projectId: "clinicospr3c3t", offset: 900 });
    expect(projectIdOf(out)).toBe("clinicospr3c3t");
    expect(out).toMatch(/\[db\]\nport = 55222\nshadow_port = 55220/);
    expect(out).toMatch(/\[api\]\nenabled = true\nport = 55221/);
    expect(out).toContain('site_url = "http://127.0.0.1:55221"');
    expect(out).toMatch(/\[db\.seed\]\nenabled = false/);
    // No port of the drill config's 553xx range (offset 1000) survives.
    expect(out).not.toMatch(/= 553\d\d\b/);
  });
  it("refuses offset 0 and a bad project id", () => {
    expect(() => deriveTargetConfig(DRILL_TOML, { projectId: "clinicos-restore", offset: 0 })).toThrow(/offset 0/);
    expect(() => deriveTargetConfig(DRILL_TOML, { projectId: "UPPER", offset: 900 })).toThrow(/project id/);
  });
  it("covers every port key the drill config has", () => {
    const keys = [...DRILL_TOML.matchAll(/^\[([a-z_.]+)\][^[]*?^(port|shadow_port) = /gms)].map((m) => `${m[1]}.${m[2]}`);
    expect(keys.length).toBeGreaterThan(3);
    for (const k of keys) expect(Object.keys(PORT_BASES)).toContain(k);
  });
});

describe("dump parsing and restore helpers", () => {
  const data = [
    "SET statement_timeout = 0;",
    'COPY "public"."tenants" ("id", "name") FROM stdin;',
    "a\tClinic A",
    "b\tClinic B",
    "\\.",
    'COPY "auth"."users" ("id") FROM stdin;',
    "u1",
    "\\.",
    'COPY "public"."Weird-Name" ("id") FROM stdin;',
    "x",
    "\\.",
    'COPY "public"."empty" ("id") FROM stdin;',
    "\\.",
  ].join("\n");

  it("counts one row per COPY data line and lists names the count query cannot take", () => {
    expect(countCopyRows(data)).toEqual({ tables: { "public.tenants": 2, "auth.users": 1, "public.empty": 0 }, skipped: ["public.Weird-Name"] });
  });
  it("refuses an unterminated COPY block", () => {
    expect(() => countCopyRows('COPY "public"."t" ("id") FROM stdin;\n1\n')).toThrow(/unterminated/);
  });

  it("compares counts table by table", () => {
    expect(compareCounts({ "public.a": 2, "public.b": 0 }, { "public.a": 2, "public.b": 0 })).toEqual({ ok: true, tables: 2, rows: 2, mismatches: [] });
    expect(compareCounts({ "public.a": 2, "public.b": 1 }, { "public.a": 3 })).toEqual({
      ok: false,
      tables: 2,
      rows: 3,
      mismatches: [
        { table: "public.a", expected: 2, restored: 3 },
        { table: "public.b", expected: 1, restored: null },
      ],
    });
  });

  it("parses counts.sql output and refuses anything else", () => {
    expect(parseCountsTsv("public.a\t2\nauth.users\t0\n")).toEqual({ "public.a": 2, "auth.users": 0 });
    expect(() => parseCountsTsv("public.a\ttwo\n")).toThrow();
  });

  it("comments out parameter grants to managed roles only", () => {
    const roles = ['GRANT SET ON PARAMETER "pgrst.db_schemas" TO "authenticator";', 'GRANT SET ON PARAMETER "x" TO "clinic_app";', "CREATE ROLE r;"].join("\n");
    expect(skipManagedParameterGrants(roles).split("\n")).toEqual([
      '-- (managed by the platform) GRANT SET ON PARAMETER "pgrst.db_schemas" TO "authenticator";',
      'GRANT SET ON PARAMETER "x" TO "clinic_app";',
      "CREATE ROLE r;",
    ]);
  });

  it("reads supabase status values and redacts URLs from tool output", () => {
    expect(parseStatusEnv('DB_URL="postgresql://postgres:postgres@127.0.0.1:55122/postgres"\nAPI_URL="http://127.0.0.1:55121"\n')).toEqual({
      DB_URL: "postgresql://postgres:postgres@127.0.0.1:55122/postgres",
      API_URL: "http://127.0.0.1:55121",
    });
    expect(redact("ERROR at postgresql://u:secret@127.0.0.1:1/p failed")).toBe("ERROR at <url redacted> failed");
  });
});

describe("summarizeTap", () => {
  it("passes only when every planned test is ok", () => {
    const tap = ["supabase/tests/database/a.test.sql ..", "1..2", "ok 1 - x", "ok 2 - y", "b.test.sql ..", "1..1", "ok 1 - z", "All tests successful.", "Files=2, Tests=3,  1 wallclock secs", "Result: PASS"].join("\n");
    expect(summarizeTap(tap)).toEqual({ ok: 3, not_ok: 0, skipped: 0, plans: 2, planned: 3, reported: 3, result: "PASS", passed: true });
    // Without pg_prove's summary, the plans are the reference.
    expect(summarizeTap("1..2\nok 1 - x\nok 2 - y\n").passed).toBe(true);
  });
  it("fails on a not ok, a skip, a short plan or an empty stream", () => {
    expect(summarizeTap("1..2\nok 1 - x\nnot ok 2 - y\nResult: FAIL").passed).toBe(false);
    expect(summarizeTap("1..2\nok 1 - x\nok 2 - y # SKIP no data\nResult: PASS")).toMatchObject({ skipped: 1, passed: false });
    expect(summarizeTap("1..3\nok 1 - x\nok 2 - y\n").passed).toBe(false);
    expect(summarizeTap("1..2\nok 1 - x\nok 2 - y\nFiles=1, Tests=3, 0 wallclock secs\nResult: PASS").passed).toBe(false);
    expect(summarizeTap("1..2\nok 1 - x\nok 2 - y\nFiles=1, Tests=2, 0 wallclock secs\nResult: FAIL").passed).toBe(false);
    expect(summarizeTap("").passed).toBe(false);
    // pg_prove's bare per-file "ok" status line is not a test.
    const withStatus = "a.test.sql ..\n1..2\nok 1 - x\nok 2 - y\nok\nFiles=1, Tests=2,  0 wallclock secs\nResult: PASS";
    expect(summarizeTap(withStatus)).toMatchObject({ ok: 2, reported: 2, passed: true });
  });
});

describe("computeTimings (RPO/RTO from the tool's timestamps)", () => {
  const t = {
    dumpStartedAt: "2026-12-13T10:00:00Z",
    dumpFinishedAt: "2026-12-13T10:00:40Z",
    restoreStartedAt: "2026-12-13T10:01:00Z",
    restoreFinishedAt: "2026-12-13T10:03:30Z",
    checksGreenAt: "2026-12-13T10:20:00Z",
  };
  it("RPO = restore start - dump start; RTO = checks green - restore start", () => {
    expect(computeTimings(t)).toEqual({
      dump_seconds: 40,
      restore_seconds: 150,
      verify_seconds: 990,
      rpo_seconds: 60,
      rto_seconds: 1140,
      within_targets: true,
    });
  });
  it("flags a dump older than 12 h or a recovery longer than 4 h", () => {
    expect(computeTimings({ ...t, dumpStartedAt: "2026-12-12T22:00:59Z", dumpFinishedAt: "2026-12-12T22:01:30Z" })).toMatchObject({
      rpo_seconds: 43201,
      within_targets: false,
    });
    expect(computeTimings({ ...t, checksGreenAt: "2026-12-13T14:01:01Z" })).toMatchObject({ rto_seconds: 14401, within_targets: false });
  });
  it("refuses timestamps out of order or missing", () => {
    expect(() => computeTimings({ ...t, restoreStartedAt: "2026-12-13T09:59:00Z" })).toThrow(/out of order/);
    expect(() => computeTimings({ ...t, checksGreenAt: "" })).toThrow(/checksGreenAt is missing/);
  });
});

describe("main(): refusals happen before any dump or restore", () => {
  type Call = { cmd: string; args: string[] };
  function workdir(name: string, projectId: string): string {
    const d = path.join(tmp, name);
    fs.mkdirSync(path.join(d, "supabase"), { recursive: true });
    fs.writeFileSync(path.join(d, "supabase/config.toml"), `project_id = "${projectId}"\n`);
    return d;
  }
  function fakeRunner(dbUrls: Record<string, string>, opts: { emptyAnswer?: string } = {}) {
    const calls: Call[] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (args[0] === "status") {
        const wd = args[args.indexOf("--workdir") + 1];
        const url = dbUrls[wd];
        return url ? { status: 0, stdout: `DB_URL="${url}"\n`, stderr: "" } : { status: 1, stdout: "", stderr: "not running" };
      }
      if (cmd.endsWith("psql-restricted.sh")) return { status: 0, stdout: `${opts.emptyAnswer ?? "0,false"}\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    return { calls, run };
  }
  const sink = () => {
    let text = "";
    return { write: (s: string) => ((text += s), true), get text() { return text; } };
  };
  const dumpOrRestore = (calls: Call[]) =>
    calls.filter((c) => c.args.includes("dump") || c.args.includes("--single-transaction") || c.args.includes("test"));

  const src = workdir("src", "clinicospr3c3");
  const tgt = workdir("tgt", "clinicos-restore");

  it("refuses a source database that is not on loopback (exit 2, nothing dumped)", () => {
    const f = fakeRunner({ [src]: "postgresql://postgres:pw@db.example.invalid:5432/postgres", [tgt]: "postgresql://postgres:postgres@127.0.0.1:55222/postgres" });
    const err = sink();
    expect(main(["--local", "--source-workdir", src, "--target-workdir", tgt], { run: f.run, stdout: sink(), stderr: err })).toBe(2);
    expect(err.text).toContain("source database is not on a loopback host");
    expect(dumpOrRestore(f.calls)).toEqual([]);
  });

  it("refuses a target database that is not on loopback (exit 2, nothing dumped)", () => {
    const f = fakeRunner({ [src]: "postgresql://postgres:postgres@127.0.0.1:55122/postgres", [tgt]: "postgresql://postgres:pw@10.1.2.3:5432/postgres" });
    const err = sink();
    expect(main(["--local", "--source-workdir", src, "--target-workdir", tgt], { run: f.run, stdout: sink(), stderr: err })).toBe(2);
    expect(err.text).toContain("target database is not on a loopback host");
    expect(dumpOrRestore(f.calls)).toEqual([]);
  });

  it("refuses a target on the source's port or on 54322", () => {
    for (const port of [55122, 54322]) {
      const f = fakeRunner({ [src]: "postgresql://postgres:postgres@127.0.0.1:55122/postgres", [tgt]: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres` });
      expect(main(["--local", "--source-workdir", src, "--target-workdir", tgt], { run: f.run, stdout: sink(), stderr: sink() })).toBe(2);
      expect(dumpOrRestore(f.calls)).toEqual([]);
    }
  });

  it("refuses a non-empty target", () => {
    const f = fakeRunner(
      { [src]: "postgresql://postgres:postgres@127.0.0.1:55122/postgres", [tgt]: "postgresql://postgres:postgres@127.0.0.1:55222/postgres" },
      { emptyAnswer: "212,true" },
    );
    const err = sink();
    expect(main(["--local", "--source-workdir", src, "--target-workdir", tgt], { run: f.run, stdout: sink(), stderr: err })).toBe(2);
    expect(err.text).toContain("target database is not empty");
    expect(dumpOrRestore(f.calls)).toEqual([]);
  });

  it("refuses the source workdir or a same-project workdir as target, without calling any tool", () => {
    const twin = workdir("twin", "clinicospr3c3");
    for (const target of [src, twin]) {
      const f = fakeRunner({});
      expect(main(["--local", "--source-workdir", src, "--target-workdir", target], { run: f.run, stdout: sink(), stderr: sink() })).toBe(2);
      expect(f.calls).toEqual([]);
    }
  });

  it("refuses --init-target inside the repository", () => {
    const f = fakeRunner({});
    const err = sink();
    const inside = path.join(ROOT, "tmp-restore-target-never-created");
    expect(main(["--local", "--source-workdir", src, "--target-workdir", inside, "--init-target", "--target-offset", "900"], { run: f.run, stdout: sink(), stderr: err })).toBe(2);
    expect(err.text).toContain("outside the repository");
    expect(fs.existsSync(inside)).toBe(false);
  });

  it("refuses a target workdir with a migrations folder (schema must come from the dump)", () => {
    const withMigrations = workdir("withmig", "clinicos-restore-2");
    fs.mkdirSync(path.join(withMigrations, "supabase/migrations"));
    const f = fakeRunner({});
    expect(main(["--local", "--source-workdir", src, "--target-workdir", withMigrations], { run: f.run, stdout: sink(), stderr: sink() })).toBe(2);
    expect(f.calls).toEqual([]);
  });

  it("writes the derived config with --init-target outside the repository", () => {
    const fresh = path.join(tmp, "fresh");
    const f = fakeRunner({});
    // The source is not running in this fake: the run stops right after writing the config.
    expect(
      main(["--local", "--source-workdir", src, "--target-workdir", fresh, "--init-target", "--target-offset", "900", "--target-project-id", "clinicospr3c3t"], {
        root: ROOT,
        run: f.run,
        stdout: sink(),
        stderr: sink(),
      }),
    ).toBe(2);
    expect(projectIdOf(fs.readFileSync(path.join(fresh, "supabase/config.toml"), "utf8"))).toBe("clinicospr3c3t");
  });

  it("pass path: resets public default privileges first in the restore transaction, re-creates schedules, writes counts-only evidence", () => {
    const passSrc = workdir("pass-src", "clinicospr3c3");
    const passTgt = workdir("pass-tgt", "clinicos-restore-pass");
    const calls: Call[] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      const fileArg = (flag: string) => args[args.indexOf(flag) + 1];
      if (args[0] === "status") {
        const wd = args[args.indexOf("--workdir") + 1];
        const port = wd === passSrc ? 55122 : 55522;
        return { status: 0, stdout: `DB_URL="postgresql://postgres:postgres@127.0.0.1:${port}/postgres"\n`, stderr: "" };
      }
      if (args[0] === "db" && args[1] === "dump") {
        fs.writeFileSync(fileArg("-f"), args.includes("--data-only") && !args.includes("--schema") ? 'COPY "public"."t" ("id") FROM stdin;\n1\n\\.\n' : "");
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "npx" && args[1] === "ops/restore-drill/sql-guard.ts") {
        const dir = fileArg("--emit-dir");
        fs.mkdirSync(dir, { recursive: true });
        for (const f of ["roles.sql", "schema.sql", "storage_policies.sql", "data.sql", "history_schema.sql", "history_data.sql"]) fs.writeFileSync(path.join(dir, f), "");
        return { status: 0, stdout: "PASS", stderr: "" };
      }
      if (args[0] === "test") return { status: 0, stdout: "1..2\nok 1 - a\nok 2 - b\nResult: PASS\n", stderr: "" };
      if (cmd.endsWith("psql-restricted.sh")) {
        const joined = args.join(" ");
        if (args.includes("-o")) fs.writeFileSync(fileArg("-o"), "");
        if (joined.includes("pg_tables")) return { status: 0, stdout: "0,false\n", stderr: "" };
        if (joined.includes("schema_migrations")) return { status: 0, stdout: "205\n", stderr: "" };
        if (joined.includes("ensure_schedules")) return { status: 0, stdout: '{"created":10}\n10\n', stderr: "" };
        if (args.includes("tables=[\"public.t\"]")) return { status: 0, stdout: "public.t\t1\n", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const evidence = path.join(tmp, "pass-evidence.json");
    const out = sink();
    expect(main(["--local", "--source-workdir", passSrc, "--target-workdir", passTgt, "--evidence", evidence], { root: ROOT, run, stdout: out, stderr: sink() })).toBe(0);
    const restore = calls.find((c) => c.args.includes("roles.restore.sql"))!;
    const st = restore.args.indexOf("--single-transaction");
    expect(restore.args.slice(st, st + 1 + RESET_DEFAULT_PRIVILEGES.length * 2 + 2)).toEqual([
      "--single-transaction",
      ...RESET_DEFAULT_PRIVILEGES.flatMap((q) => ["-c", q]),
      "-f",
      "roles.restore.sql",
    ]);
    for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) {
      expect(RESET_DEFAULT_PRIVILEGES).toContain(`ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON ${kind} FROM anon, authenticated, service_role`);
    }
    // The storage-policies query covers storage and realtime (the CLI schema dump skips both schemas).
    expect(calls.some((c) => c.args.some((a) => a.endsWith("storage_policies_query.sql")))).toBe(true);
    expect(calls.some((c) => c.args.includes("select ops.ensure_schedules()"))).toBe(true);
    const e = JSON.parse(fs.readFileSync(evidence, "utf8"));
    expect(e).toMatchObject({ result: "pass", counts: { tables: 1, rows: 1, migrations: 205, schedules: 10, pgtap_ok: 2, pgtap_not_ok: 0 } });
    expect(JSON.stringify(e)).not.toMatch(/postgres(ql)?:\/\/|127\.0\.0\.1/);
  });
});
