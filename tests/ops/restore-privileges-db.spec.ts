/**
 * Restored privileges equal the source's (2026-12-25). The whole proof is the restore drill (`ops/restore-drill/run.sh
 * --self-test`, nightly `backup-roundtrip`): it restores a backup into the drill stack and compares. Here, on the primary
 * local stack inside a transaction that is always rolled back:
 *   - before_schema.sql refuses a database that already holds the app, and any role but postgres, before it changes a thing;
 *   - before_schema.sql leaves every kind of target (extra grants, missing grants, functions already closed to PUBLIC) in
 *     the one state pg_dump's GRANT/REVOKE lines are relative to: PostgreSQL's built-in defaults;
 *   - privileges.sql sees each kind of change (table, column, sequence, function, schema, type, default privilege, RLS,
 *     policy, role) and compare-privileges.mjs fails on it and prints it; a platform role's own defaults only warn;
 *   - the platform's schemas and roles in both files are the ones the pinned Supabase CLI leaves out of its dumps.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { comparePrivileges } from "../../ops/restore-drill/compare-privileges.mjs";
import { psqlFile } from "../helpers/sql";

const FILE = (name: string) => path.resolve(__dirname, "../../ops/restore-drill", name);

/** The listing after `changes`, which never persist: the session ends inside its transaction. */
function listing(changes: string[] = []): string {
  const r = psqlFile(FILE("privileges.sql"), {}, { before: ["begin", ...changes] });
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  return r.stdout;
}

describe("before_schema.sql", () => {
  const PROBE = `
    create table public.restore_probe (id int); create sequence public.restore_probe_seq;
    create type public.restore_probe_type as enum ('a');
    create function public.restore_probe_fn() returns int language sql as 'select 1';`;
  /** What objects created after the file hold, and the restoring role's default privileges that are left. */
  const STATE = `do $$ declare v text; begin
    select string_agg(x, ' ' order by x) into v from (
      select 'table=' || coalesce(relacl::text, 'built-in') as x from pg_class where relname = 'restore_probe'
      union all select 'sequence=' || coalesce(relacl::text, 'built-in') from pg_class where relname = 'restore_probe_seq'
      union all select 'type=' || coalesce(typacl::text, 'built-in') from pg_type where typname = 'restore_probe_type'
      union all select 'function=' || coalesce(proacl::text, 'built-in') from pg_proc where proname = 'restore_probe_fn'
      union all select 'public=' || nspacl::text from pg_namespace where nspname = 'public'
      union all select 'left=' || count(*) from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
        where defaclrole = 'postgres'::regrole and coalesce(nspname, '-') <> 'storage') s;
    raise exception 'STATE %', v; end $$`;
  const EXPECTED =
    "STATE function=built-in left=0 public={pg_database_owner=UC/pg_database_owner,=U/pg_database_owner} sequence=built-in table=built-in type=built-in";
  /** An empty `public`, as in a new project: the app's is renamed away inside the transaction (no lock on its tables). */
  const EMPTY = "alter schema public rename to public_aside; create schema public authorization pg_database_owner";
  const targets: Array<[string, string]> = [
    ["a new Supabase project (everything to anon, authenticated, service_role)",
      `alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
       alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
       alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
       alter default privileges grant execute on functions to public;`],
    ["a project with grants beyond that (database-wide, types, CREATE on public)",
      `alter default privileges grant all on tables to anon; alter default privileges in schema public grant usage on types to anon;
       alter default privileges in schema private grant all on tables to authenticated; grant create on schema public to authenticated;`],
    ["a project with fewer (no default for service_role, functions and types closed to PUBLIC, no USAGE on public)",
      `alter default privileges in schema public revoke all on tables from service_role;
       alter default privileges revoke execute on functions from public; alter default privileges revoke usage on types from public;
       revoke usage on schema public from public;`],
  ];

  it.each(targets)("leaves only PostgreSQL's built-in defaults on %s", (_name, setup) => {
    const r = psqlFile(FILE("before_schema.sql"), {}, { before: ["begin", EMPTY, setup], after: [PROBE, STATE] });
    expect(r.stderr).toContain(EXPECTED);
  });

  it("refuses the populated database, and a role other than postgres, and changes nothing", () => {
    const before = listing();
    const live = psqlFile(FILE("before_schema.sql"));
    expect(live.status).not.toBe(0);
    expect(live.stderr).toContain("before_schema: refused: schema public already holds tables");
    const role = psqlFile(FILE("before_schema.sql"), {}, { before: ["begin", EMPTY, "set local role service_role"] });
    expect(role.stderr).toContain("before_schema: refused: run it as postgres");
    expect(comparePrivileges(before, listing())).toMatchObject({ ok: true, lost: [], gained: [], warnings: [] });
  });

  it("control: without the file, a new project's defaults reach the restored objects", () => {
    const r = psqlFile(FILE("privileges.sql"), {}, { before: ["begin", EMPTY, targets[0][1], PROBE, STATE] });
    expect(r.stderr).toMatch(/table=\{[^}]*anon=arwdDxtm/);
    expect(r.stderr).toMatch(/function=\{[^}]*anon=X/);
  });
});

describe("the platform's schemas and roles", () => {
  it("are exactly what the pinned Supabase CLI leaves out (no connection: --dry-run prints its script)", () => {
    const script = (...args: string[]) => {
      const r = spawnSync(path.resolve(__dirname, "../../node_modules/.bin/supabase"),
        ["db", "dump", "--db-url", "postgresql://postgres@127.0.0.1:1/postgres", "--dry-run", ...args], { encoding: "utf8", timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const names = (list: string) => list.split("|").map((n) => n.replace(/\.?\*$/, "*")).sort();
    const inFile = (file: string, start: string) => {
      const lists = [...fs.readFileSync(FILE(file), "utf8").matchAll(/'\^\(([^)]+)\)\$'/g)].map((m) => m[1]).filter((l) => l.startsWith(start));
      expect(lists.length, file).toBeGreaterThan(0);
      return lists.map(names);
    };
    const schemas = names(/--exclude-schema "([^"]+)"/.exec(script())![1]).filter((n) => n !== "supabase_migrations"); // its own dump step
    for (const file of ["privileges.sql", "before_schema.sql"]) for (const list of inFile(file, "information_schema")) expect(list, file).toEqual(schemas);
    const roles = names(/\^CREATE ROLE \\"\(([^)]+)\)/.exec(script("--role-only"))![1]);
    for (const list of inFile("privileges.sql", "anon")) expect(list).toEqual([...roles, "pg_*"].sort());
  }, 120_000);
});

describe("privileges.sql and compare-privileges.mjs", () => {
  it("an unchanged database equals itself; an empty or cut listing never passes", () => {
    const source = listing();
    expect(comparePrivileges(source, listing())).toMatchObject({ ok: true, lost: [], gained: [] });
    expect(comparePrivileges("", "").ok).toBe(false);
    const cut = source.split("\n").slice(0, 50).join("\n");
    expect(comparePrivileges(cut, cut).ok).toBe(false);
  });

  it("names each kind of difference", () => {
    const source = listing();
    const cases: Array<[string, string, string[], string[]]> = [
      ["table", "grant delete on public.tenants to anon", [], ["grant table public.tenants: DELETE to anon"]],
      ["column", "grant update (id) on public.tenants to authenticated", [], ["grant column public.tenants.id: UPDATE to authenticated"]],
      ["function, PUBLIC lost", "revoke execute on function public.normalize_indian_phone_e164(text) from public",
        ["grant function public.normalize_indian_phone_e164(raw_phone text): EXECUTE to PUBLIC"], []],
      ["schema", "grant usage on schema ops to authenticated", [], ["grant schema ops: USAGE to authenticated"]],
      ["service_role", "revoke select on public.tenants from service_role", ["grant table public.tenants: SELECT to service_role"], []],
      ["default privilege", "alter default privileges for role postgres in schema public grant select on tables to anon", [],
        ["grant default tables of role postgres in schema public: SELECT to anon"]],
      ["database-wide default", "alter default privileges for role postgres grant execute on functions to public",
        ["entry default functions of role postgres in every schema", "grant default functions of role postgres in every schema: EXECUTE to postgres"], []],
    ];
    for (const [name, sql, lost, gained] of cases) {
      expect(comparePrivileges(source, listing([sql])), name).toMatchObject({ ok: false, lost, gained });
    }
    const sequence = comparePrivileges(source, listing(["create sequence ops.probe_seq; grant usage on sequence ops.probe_seq to anon"]));
    expect(sequence.gained).toContain("grant sequence ops.probe_seq: USAGE to anon");
    const type = comparePrivileges(source, listing(["create type private.probe_type as enum ('a'); revoke usage on type private.probe_type from public"]));
    expect(type.gained).toEqual(expect.arrayContaining(["type private.probe_type kind=e owner=postgres", "grant type private.probe_type: USAGE to postgres"]));
    expect(type.gained).not.toContain("grant type private.probe_type: USAGE to PUBLIC");
    const rls = comparePrivileges(source, listing(["alter table public.tenants disable row level security"]));
    expect([rls.lost.length, rls.gained.length]).toEqual([1, 1]);
    expect(rls.gained[0]).toMatch(/^relation public\.tenants .* rls=f /);
    const policy = comparePrivileges(source, listing(["drop policy today_signals_select on realtime.messages"]));
    expect(policy.lost).toHaveLength(1);
    expect(policy.lost[0]).toMatch(/^policy realtime\.messages\.today_signals_select /);
    const role = comparePrivileges(source, listing(["create role restore_probe_role login bypassrls; alter role restore_probe_role set search_path = 'x'; grant pg_read_all_data to restore_probe_role"]));
    expect(role.gained).toEqual([
      expect.stringMatching(/^role restore_probe_role login=t .* bypassrls=t .* config=search_path=/),
      expect.stringMatching(/^role restore_probe_role member of pg_read_all_data /),
    ]);
    expect(source).toMatch(/^platform role anon bypassrls=f superuser=f$/m);
    expect(source).toMatch(/^platform role service_role bypassrls=t superuser=f$/m);
  });

  it("a platform role's own default privileges only warn, and the warning is printed", () => {
    const source = listing();
    const other = source.split("\n").filter((l) => l !== "grant platform-default tables of role supabase_admin in schema public: SELECT to anon").join("\n");
    expect(other).not.toBe(source);
    expect(comparePrivileges(source, other)).toMatchObject({ ok: true, lost: [], gained: [], warnings: ["- grant platform-default tables of role supabase_admin in schema public: SELECT to anon"] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "privileges-"));
    for (const [name, text] of [["a", source], ["b", other]]) fs.writeFileSync(path.join(dir, name), text);
    const r = spawnSync(process.execPath, [FILE("compare-privileges.mjs"), "--source", path.join(dir, "a"), "--restored", path.join(dir, "b")], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("WARNING 1 difference(s)");
    expect(r.stderr).toContain("- grant platform-default tables of role supabase_admin");
  });
});
