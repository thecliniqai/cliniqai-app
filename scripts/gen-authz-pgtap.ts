/**
 * Authorisation matrix generator (V2-05 05-01b, rulings R-17, R-42; `npm run authz:gen`).
 *
 * Reads the single source `tests/authz/table-matrix.ts` and writes, deterministically (fixed order, no timestamps):
 *   - supabase/tests/database/authz_matrix.test.sql       one pgTAP cell per principal x target x operation (principals
 *     at full access); authz_matrix_access.test.sql the same for principals in a locked/onboarding/none clinic (V2-14);
 *   - supabase/tests/database/authz_surfaces.test.sql     V2-14 (D-3): platform.* and its public wrappers x callers
 *     (tenant sessions, aal1, revoked admin, aal2 control), and the billing_internal sweep as anon and authenticated;
 *   - supabase/tests/database/access_lock_rls.test.sql    the 05-10a locked/onboarding/none sweep over the live catalogue;
 *   - supabase/tests/database/authz_completeness.test.sql the catalogue equals the matrix's targets (`set_eq`), no
 *     policy calls a legacy membership helper, and every public table grants `anon`/`authenticated` exactly the
 *     privileges its matrix row needs (05-02c grants hardening);
 *   - .planning/phases/05-db-authorisation-entitlements/AUTHZ-MATRIX.md  the human-readable grid.
 * `--check` compares instead of writing (exit 1 on a difference); tests/authz/generator-drift.spec.ts does the same.
 *
 * Cell semantics (05-PLAN "Principals the generator expands"): each cell runs ONE statement as the principal
 * (`set local role`, `request.jwt.claims`, `request.headers` with the `x-clinicos-tenant` header, R-42) against a
 * tenant-A fixture row inside a plpgsql block that always aborts its own subtransaction (a sentinel it catches), so
 * cells are independent and pgTAP's result tables are untouched. Outcomes: SELECT -> rows visible (`1`/`0`); INSERT ->
 * `ok`; UPDATE/DELETE -> rows affected (`1`/`0`); `denied` = SQLSTATE 42501 (privilege, RLS WITH CHECK or a guard
 * trigger); anything else is reported as `error:<sqlstate>` and never matches an expectation. Fixtures (synthetic
 * `auth.users`, memberships, one tenant-A row per target) are inlined: pg_prove mounts only the test directory, so no
 * `\ir` (research A7) and no psql meta-command at all (the restore drill feeds the file to a restricted psql).
 *
 * The expected outcome is computed here from the rule, the principal and PostgreSQL's evaluation order: no privilege
 * -> denied (UPDATE/DELETE also read the key columns, so they need SELECT); `anon` holds no table privilege in `public`
 * (05-02c) and matches no storage policy (every policy is `TO authenticated`); UPDATE/DELETE see only rows the SELECT
 * rule admits.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasPerm } from "@/lib/permissions";
import {
  accessOf,
  accessSql,
  activeMemberships,
  BILLING_INTERNAL_CALLERS,
  PLATFORM_CALLERS,
  PLATFORM_FUNCTIONS,
  PLATFORM_USERS,
  OPS,
  primaryRole,
  rolesOf,
  PRINCIPALS,
  TARGETS,
  TENANT_IDS,
  q,
  targetName,
  type AccessLevel,
  type Op,
  type MemberRole,
  type PlatformCaller,
  type PlatformRule,
  type Principal,
  type Row,
  type Rule,
  type Sql,
  type TableTarget,
  type Target,
  type TenantKey,
} from "../tests/authz/table-matrix";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MATRIX_SQL = "supabase/tests/database/authz_matrix.test.sql";
export const COMPLETENESS_SQL = "supabase/tests/database/authz_completeness.test.sql";
export const MATRIX_MD = ".planning/phases/05-db-authorisation-entitlements/AUTHZ-MATRIX.md";
/** 05-10a (SUB-02, acceptance 8, RLS and storage half): the locked/onboarding sweep over the live catalogue. */
export const ACCESS_LOCK_SQL = "supabase/tests/database/access_lock_rls.test.sql";
/** V2-14 (14-03 steps 1 and 3, D-3): the platform surface and billing_internal from tenant sessions and aal1. */
export const SURFACES_SQL = "supabase/tests/database/authz_surfaces.test.sql";

export type Outcome = "1" | "0" | "ok" | "denied";

const OP_LETTER: Record<Op, string> = { select: "S", insert: "I", update: "U", delete: "D" };

// ---------------------------------------------------------------------------------------------------------------------
// Expected outcomes
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Mirror of `authz.active_tenant_id()`: the header's clinic if an ACTIVE membership, else the sole active membership,
 * else none (05-05: removed and suspended memberships count as none).
 */
export function activeTenant(p: Principal): TenantKey | null {
  const live = activeMemberships(p);
  if (p.header && live[p.header]) return p.header;
  const keys = Object.keys(live) as TenantKey[];
  return keys.length === 1 ? keys[0] : null;
}

function tenantOfLiteral(lit: Sql | undefined): TenantKey | null {
  for (const key of Object.keys(TENANT_IDS) as TenantKey[]) if (lit === q(TENANT_IDS[key])) return key;
  return null;
}

function rowTenant(t: Target, row: Row, column?: string): TenantKey | null {
  if (t.kind === "storage") return "A";
  if (column) return tenantOfLiteral(row[column]);
  return tenantOfLiteral(t.tenant ?? row.tenant_id);
}

/** Every fixture row (fixture + extra rows) of a table target, by `schema.table`. */
function fixtureRowsOf(qualified: string): Row[] {
  const t = TARGETS.find((x): x is TableTarget => x.kind === "table" && `${x.schema}.${x.table}` === qualified);
  return t ? [t.fixture, ...(t.extraRows ?? [])] : [];
}

/** `ownVisit`: the doctor of the visit the row names (directly, or through its invoice), from the fixtures. */
function visitDoctorOf(row: Row, via: "visit_id" | "invoice_id"): Sql | undefined {
  const visitId = via === "visit_id" ? row.visit_id : fixtureRowsOf("public.invoices").find((i) => i.id === row.invoice_id)?.visit_id;
  if (visitId === undefined) return undefined;
  return fixtureRowsOf("public.visits").find((v) => v.id === visitId)?.doctor_id;
}

export function admits(rule: Rule, p: Principal, t: Target, row: Row): boolean {
  switch (rule.kind) {
    case "all":
      return rule.rules.every((r) => admits(r, p, t, row));
    case "any":
      return rule.rules.some((r) => admits(r, p, t, row));
    case "catalogue":
      return p.dbRole === "authenticated";
    case "none":
    case "rpc_only":
      return false;
    case "self":
      return p.userId !== null && (row[rule.column] === q(p.userId) || row[rule.column] === "auth.uid()");
    case "ownVisit":
      return p.userId !== null && visitDoctorOf(row, rule.via) === q(p.userId);
    case "member": {
      const tenant = rowTenant(t, row, rule.tenantColumn);
      return tenant !== null && activeMemberships(p)[tenant] !== undefined;
    }
    case "billing": {
      // 05-10a: authz.billing_tenant_ids admits a full, locked or onboarding clinic; V2-14: never a `none` (purged) one.
      const tenant = rowTenant(t, row, rule.tenantColumn);
      const roles = tenant ? activeMemberships(p)[tenant] : undefined;
      return (
        tenant !== null &&
        activeTenant(p) === tenant &&
        accessOf(p, tenant) !== "none" &&
        (roles?.includes("owner") === true || roles?.includes("admin") === true)
      );
    }
    case "full": {
      // 05-10a: authz.full_tenant_ids admits the active clinic only while its access level is `full`.
      const tenant = rowTenant(t, row, rule.tenantColumn);
      return tenant !== null && activeMemberships(p)[tenant] !== undefined && activeTenant(p) === tenant && accessOf(p, tenant) === "full";
    }
    case "perm": {
      const tenant = rowTenant(t, row, rule.tenantColumn);
      // CLQ-19 (D11): the union of the member's roles.
      const roles = tenant ? activeMemberships(p)[tenant] : undefined;
      return (
        tenant !== null &&
        roles !== undefined &&
        activeTenant(p) === tenant &&
        accessOf(p, tenant) === "full" &&
        roles.some((role) => hasPerm(role, rule.perm))
      );
    }
  }
}

/**
 * Whether the principal's database role holds the operation's privilege. Tables (05-02c grants hardening): `anon`
 * holds none; `authenticated` holds exactly the operations whose rule is neither `rpc_only` nor `none`. Storage:
 * Supabase's `storage.objects` grants stay, policies decide.
 */
function holdsPrivilege(t: Target, op: Op, p: Principal): boolean {
  if (t.kind === "table") return p.dbRole === "authenticated" && tableGrants(t).includes(op);
  return t.rules[op].kind !== "rpc_only";
}

/** The operations `authenticated` holds a privilege for on a table target (table or column level). */
export function tableGrants(t: TableTarget): Op[] {
  return OPS.filter((op) => t.rules[op].kind !== "rpc_only" && t.rules[op].kind !== "none");
}

function fixtureRow(t: Target): Row {
  return t.kind === "table" ? t.fixture : (t.row ?? {});
}

function insertRow(t: Target): Row {
  return t.kind === "table" ? t.insert : (t.insertRow ?? {});
}

export function expectedOutcome(t: Target, op: Op, p: Principal): Outcome {
  if (!holdsPrivilege(t, op, p)) return "denied";
  if ((op === "update" || op === "delete") && !holdsPrivilege(t, "select", p)) return "denied";
  if (p.dbRole === "anon") return op === "insert" ? "denied" : "0";
  if (op === "insert") return admits(t.rules.insert, p, t, insertRow(t)) ? "ok" : "denied";
  const row = fixtureRow(t);
  const visible = admits(t.rules.select, p, t, row);
  if (op === "select") return visible ? "1" : "0";
  return visible && admits(t.rules[op], p, t, row) ? "1" : "0";
}

// ---------------------------------------------------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------------------------------------------------

function where(t: TableTarget): string {
  return t.key.map((k) => `${k} = ${t.fixture[k]}`).join(" and ");
}

function insertSql(qualified: string, row: Row): string {
  const cols = Object.keys(row);
  return `insert into ${qualified} (${cols.join(", ")}) values (${cols.map((c) => row[c]).join(", ")})`;
}

const storageKey = (t: Extract<Target, { kind: "storage" }>, name: string) =>
  `bucket_id = '${t.bucket}' and name = '${name}'`;

export function cellSql(t: Target, op: Op): { setup: string | null; sql: string } {
  if (t.kind === "storage") {
    const objects = "storage.objects";
    switch (op) {
      case "select":
        return { setup: null, sql: `select count(*) from ${objects} where ${storageKey(t, t.object)}` };
      case "insert":
        return { setup: null, sql: `insert into ${objects} (bucket_id, name) values ('${t.bucket}', '${t.insertObject}')` };
      case "update":
        return { setup: null, sql: `update ${objects} set metadata = metadata where ${storageKey(t, t.object)}` };
      case "delete":
        // storage.protect_delete (statement trigger) refuses direct deletes unless this GUC is set; RLS still decides.
        return {
          setup: "select set_config('storage.allow_delete_query', 'true', true)",
          sql: `delete from ${objects} where ${storageKey(t, t.object)}`,
        };
    }
  }
  const qualified = `${t.schema}.${t.table}`;
  switch (op) {
    case "select":
      return { setup: null, sql: `select count(*) from ${qualified} where ${where(t)}` };
    case "insert":
      return { setup: t.insertSetup ?? null, sql: insertSql(qualified, t.insert) };
    case "update":
      return { setup: null, sql: `update ${qualified} set ${t.update} = ${t.update} where ${where(t)}` };
    case "delete":
      return { setup: null, sql: `delete from ${qualified} where ${where(t)}` };
  }
}

/** 05-10a: the access-level statement of a principal (null when every clinic is `full`). */
export function principalAccessSql(p: Principal): string | null {
  const entries = Object.entries(p.access ?? {}) as [TenantKey, Exclude<AccessLevel, "full">][];
  if (entries.length === 0) return null;
  if (entries.length > 1) throw new Error(`${p.id}: one non-full clinic per principal`);
  return accessSql(entries[0][0], entries[0][1]);
}

/**
 * V2-14 D-9 (000201): every principal signs in with a live session. Its `auth.sessions` row (id = the user id, inserted
 * by baseFixtures) is named in the claims, so the matrix reflects a real session (`public.session_is_live()` holds on the
 * api_keys update and webhook_subscriptions delete policies). REVOKED_SESSION_CELLS covers a session that has ended.
 */
function claimsOf(p: Principal, sessionId: string | null | undefined = p.userId): string {
  return p.userId ? JSON.stringify({ sub: p.userId, role: "authenticated", session_id: sessionId }) : "";
}

/** A session id with no `auth.sessions` row: "sign out everywhere" ended it, the JWT is still unexpired (D-9). */
export const REVOKED_SESSION_ID = "a5a00000-0000-4000-8000-00000000dead";

/**
 * V2-14 D-9: the policies that also require a live session (000201 `AND public.session_is_live()`). For each, the
 * principals admitted with their live session are re-run with REVOKED_SESSION_ID and must see no row (RLS filters, 0).
 */
export const REVOKED_SESSION_CELLS: readonly { table: string; op: Op }[] = [
  { table: "api_keys", op: "update" },
  { table: "webhook_subscriptions", op: "delete" },
];

export function revokedSessionCells(): Cell[] {
  const out: Cell[] = [];
  for (const { table, op } of REVOKED_SESSION_CELLS) {
    const target = TARGETS.find((t) => t.kind === "table" && t.schema === "public" && t.table === table);
    if (!target) throw new Error(`no target public.${table}`);
    for (const principal of PRINCIPALS) {
      if (principal.access || !principal.userId) continue;
      if (expectedOutcome(target, op, principal) !== "1") continue;
      out.push({ target, op, principal, expected: "0" });
    }
  }
  return out;
}

function headersOf(p: Principal): string {
  return p.header ? JSON.stringify({ "x-clinicos-tenant": TENANT_IDS[p.header] }) : "";
}

const lit = (s: string | null) => (s === null ? "null" : `'${s.replace(/'/g, "''")}'`);
const dollar = (s: string) => {
  if (s.includes("$c$")) throw new Error(`cell SQL may not contain $c$: ${s}`);
  return `$c$${s}$c$`;
};

export interface Cell {
  target: Target;
  op: Op;
  principal: Principal;
  expected: Outcome;
}

export function cells(): Cell[] {
  const out: Cell[] = [];
  for (const target of TARGETS) {
    for (const op of OPS) {
      for (const principal of PRINCIPALS) out.push({ target, op, principal, expected: expectedOutcome(target, op, principal) });
    }
  }
  return out;
}

function baseFixtures(): string[] {
  const lines: string[] = [];
  const users = new Map<string, string>();
  for (const p of PRINCIPALS) if (p.userId) users.set(p.userId, p.id.replace(/_hdr_[ab]|_no_hdr/, ""));
  lines.push(
    "insert into auth.users (id, email) values\n" +
      [...users].map(([uid, name]) => `  ('${uid}', 'authz-${name.replace(/_/g, "-")}@example.test')`).join(",\n") +
      ";",
  );
  // V2-14 D-9: one live session per user (id = user id), named by claimsOf.
  lines.push(
    "insert into auth.sessions (id, user_id) values\n" + [...users.keys()].map((uid) => `  ('${uid}', '${uid}')`).join(",\n") + ";",
  );
  // Clinic B is listed in the referral directory (05-06): the referral fixture and insert cells name it as the
  // in-network target, which the directory trigger refuses for an unlisted clinic.
  lines.push(
    "insert into public.tenants (id, name, referral_directory_listed) values\n" +
      (Object.keys(TENANT_IDS) as TenantKey[])
        .map((k) => `  ('${TENANT_IDS[k]}', 'Synthetic Clinic ${k}', ${k === "B"})`)
        .join(",\n") +
      ";",
  );
  // 05-05: every membership carries its status; a removed one also its removal time (CHECK memberships_removed_at_status).
  const memberships = new Map<string, string>();
  for (const p of PRINCIPALS) {
    for (const [tenant, role] of Object.entries(p.memberships) as [TenantKey, MemberRole | readonly MemberRole[]][]) {
      const status = p.statuses?.[tenant] ?? "active";
      const removedAt = status === "removed" ? "now()" : "null";
      // CLQ-19 (000199): the role set, and its derived highest role (memberships_role_is_primary).
      const roles = rolesOf(role);
      memberships.set(
        `${p.userId}/${tenant}`,
        `  ('${p.userId}', '${TENANT_IDS[tenant]}', '${primaryRole(roles)}', '{${roles.join(",")}}', '${status}', ${removedAt})`,
      );
    }
  }
  lines.push(
    "insert into public.memberships (user_id, tenant_id, role, roles, status, removed_at) values\n" +
      [...memberships.values()].join(",\n") +
      ";",
  );
  return lines;
}

function targetFixtures(): string[] {
  const lines: string[] = [];
  for (const t of TARGETS) {
    if (t.kind === "storage") {
      lines.push(`insert into storage.objects (bucket_id, name) values ('${t.bucket}', '${t.object}');`);
      continue;
    }
    const qualified = `${t.schema}.${t.table}`;
    if (!t.inBase) lines.push(`${insertSql(qualified, t.fixture)};`);
    for (const extra of t.extraRows ?? []) lines.push(`${insertSql(qualified, extra)};`);
    if (t.fixtureSql) lines.push(`${t.fixtureSql};`);
  }
  return lines;
}

const HEADER = (what: string) =>
  [
    `-- GENERATED by scripts/gen-authz-pgtap.ts from tests/authz/table-matrix.ts (V2-05 05-01b, R-17). Do not edit:`,
    `-- change the matrix and run \`npm run authz:gen\`. ${what}`,
    `-- Synthetic data only; everything runs inside one transaction that is rolled back.`,
  ].join("\n");

const CELL_FUNCTION = `-- One cell: run p_sql as the principal in a subtransaction that is always rolled back; return the outcome.
create function pg_temp.authz_cell(p_role text, p_claims text, p_headers text, p_setup text, p_sql text, p_op text)
returns text
language plpgsql
as $fn$
declare
    v_rows bigint;
    v_out text;
begin
    begin
        if p_setup is not null then
            execute p_setup;
        end if;
        perform set_config('request.jwt.claim.sub', '', true);
        perform set_config('request.jwt.claims', p_claims, true);
        perform set_config('request.headers', p_headers, true);
        execute format('set local role %I', p_role);
        if p_op = 'select' then
            execute p_sql into v_rows;
        else
            execute p_sql;
            get diagnostics v_rows = row_count;
        end if;
        v_out := case when p_op = 'insert' then 'ok' else v_rows::text end;
        raise exception 'authz cell sentinel' using errcode = 'AZ999';
    exception
        when sqlstate 'AZ999' then
            null;
        when insufficient_privilege then
            v_out := 'denied';
        when others then
            v_out := 'error:' || sqlstate;
    end;
    return v_out;
end;
$fn$;

-- 05-10a (SUB-02): the same cell with a clinic's access level changed first (as postgres); the change is rolled back
-- with this function's own subtransaction, so every other cell still sees the fixture clinics at full.
create function pg_temp.authz_cell_at(p_access text, p_role text, p_claims text, p_headers text, p_setup text, p_sql text, p_op text)
returns text
language plpgsql
as $fn$
declare
    v_out text;
begin
    begin
        execute p_access;
        v_out := pg_temp.authz_cell(p_role, p_claims, p_headers, p_setup, p_sql, p_op);
        raise exception 'authz access sentinel' using errcode = 'AZ998';
    exception
        when sqlstate 'AZ998' then
            null;
    end;
    return v_out;
end;
$fn$;`;

/**
 * V2-14: the cells are split over two files by principal (one transaction each): the cell cost grows with the number of
 * subtransactions already in the transaction, so one 16k-cell file took 2.4x the time of the two halves.
 *   - authz_matrix.test.sql: every principal at full access (roles, CLQ-19 role sets, removed/suspended, other clinic,
 *     anon, the dual member);
 *   - authz_matrix_access.test.sql: every principal acting in a clinic A that is locked, onboarding or none (05-10a, D-3).
 */
export const MATRIX_ACCESS_SQL = "supabase/tests/database/authz_matrix_access.test.sql";
export const MATRIX_SHARDS: readonly { file: string; what: string; principals: (p: Principal) => boolean }[] = [
  { file: MATRIX_SQL, what: "principals at full access", principals: (p) => !p.access },
  { file: MATRIX_ACCESS_SQL, what: "principals in a locked, onboarding or none (purged) clinic A", principals: (p) => !!p.access },
];

export function matrixSql(shard: (typeof MATRIX_SHARDS)[number] = MATRIX_SHARDS[0]): string {
  const all = cells().filter((c) => shard.principals(c.principal));
  const revoked = shard === MATRIX_SHARDS[0] ? revokedSessionCells() : [];
  const principals = PRINCIPALS.filter(shard.principals);
  const out: string[] = [];
  out.push(
    HEADER(
      `${all.length} cells: ${TARGETS.length} targets x ${OPS.length} operations x ${principals.length} ${shard.what}\n` +
        `-- (the other principals: ${MATRIX_SHARDS.filter((s) => s !== shard).map((s) => s.file.replace(/^.*\//, "")).join(", ")}).`,
    ),
  );
  out.push("begin;");
  out.push(`select plan(${all.length + revoked.length});`);
  out.push("");
  out.push("-- Base fixtures: principals, clinics A and B, memberships (the dual member is a doctor in A, a receptionist in B;");
  out.push("-- 05-05: a removed owner and a suspended doctor of A, both with a valid JWT; 05-10a: the access-level principals");
  out.push("-- reuse these users and memberships, and set clinic A locked or onboarding inside their own cells).");
  out.push(...baseFixtures());
  out.push("");
  out.push("-- One tenant-A row per target (inserted as postgres; RLS does not apply).");
  out.push(...targetFixtures());
  out.push("");
  out.push(CELL_FUNCTION);
  let current = "";
  for (const c of all) {
    const name = targetName(c.target);
    if (name !== current) {
      out.push("");
      out.push(`-- ${name}`);
      current = name;
    }
    const { setup, sql } = cellSql(c.target, c.op);
    const access = principalAccessSql(c.principal);
    const args = `${lit(c.principal.dbRole)}, ${lit(claimsOf(c.principal))}, ${lit(headersOf(c.principal))}, ${
      setup === null ? "null" : dollar(setup)
    }, ${dollar(sql)}, ${lit(c.op)}`;
    const call = access === null ? `pg_temp.authz_cell(${args})` : `pg_temp.authz_cell_at(${dollar(access)}, ${args})`;
    out.push(`select is(${call}, ${lit(c.expected)}, ${lit(`${name} ${c.op}: ${c.principal.label}`)});`);
  }
  if (revoked.length > 0) {
    out.push("");
    out.push("-- V2-14 D-9 (000201): the same principals with a session that has ended (no auth.sessions row) see no row.");
    for (const c of revoked) {
      const { setup, sql } = cellSql(c.target, c.op);
      const args = `${lit(c.principal.dbRole)}, ${lit(claimsOf(c.principal, REVOKED_SESSION_ID))}, ${lit(headersOf(c.principal))}, ${
        setup === null ? "null" : dollar(setup)
      }, ${dollar(sql)}, ${lit(c.op)}`;
      out.push(
        `select is(pg_temp.authz_cell(${args}), ${lit(c.expected)}, ${lit(`${targetName(c.target)} ${c.op}: ${c.principal.label}, revoked session`)});`,
      );
    }
  }
  out.push("");
  out.push("select * from finish();");
  out.push("rollback;");
  return out.join("\n") + "\n";
}

export function completenessSql(): string {
  const tables = TARGETS.filter((t): t is TableTarget => t.kind === "table");
  const publicTables = tables.filter((t) => t.schema === "public").map((t) => t.table).sort();
  const otherTables = tables.filter((t) => t.schema !== "public").map((t) => `${t.schema}.${t.table}`).sort();
  const buckets = [...new Set(TARGETS.flatMap((t) => (t.kind === "storage" ? [t.bucket] : [])))].sort();
  const arr = (xs: string[]) => `array[${xs.map((x) => `'${x}'`).join(", ")}]::text[]`;
  const notExtension = `not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')`;
  const PRIV: Record<Op, string> = { select: "SELECT", insert: "INSERT", update: "UPDATE", delete: "DELETE" };
  const grants = tables
    .filter((t) => t.schema === "public")
    .flatMap((t) => tableGrants(t).map((op) => `${t.table}:authenticated:${PRIV[op]}`))
    .sort();
  return (
    [
      HEADER("The live catalogue equals the matrix's targets (acceptance 1: 100% of tenant tables)."),
      "begin;",
      "select plan(6);",
      "",
      "select set_eq(",
      "  $$ select c.relname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace",
      `      where n.nspname = 'public' and c.relkind in ('r', 'p') and ${notExtension} $$,`,
      `  ${arr(publicTables)},`,
      "  'every public table (tenant and global) has a row in tests/authz/table-matrix.ts, and nothing else'",
      ");",
      "",
      "select set_eq(",
      "  $$ select n.nspname || '.' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace",
      "      where n.nspname in ('ops', 'billing_internal', 'platform') and c.relkind in ('r', 'p')",
      `        and ${notExtension}`,
      "        and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped) $$,",
      `  ${arr(otherTables)},`,
      "  'every ops / billing_internal / platform table with a tenant_id has a row in the matrix, and nothing else'",
      ");",
      "",
      "select set_eq(",
      "  $$ select id from storage.buckets $$,",
      `  ${arr(buckets)},`,
      "  'every storage bucket has its path classes in the matrix, and nothing else'",
      ");",
      "",
      "select is_empty(",
      "  $$ select c.relname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace",
      `      where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity and ${notExtension} $$,`,
      "  'RLS is enabled on every public table'",
      ");",
      "",
      "-- 05-02c: every policy is on the bound authz helpers; none calls a legacy \"any membership\" helper.",
      "select is_empty(",
      "  $$ select p.schemaname || '.' || p.tablename || '.' || p.policyname from pg_policies p",
      "      where p.schemaname in ('public', 'storage')",
      "        and coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '') ~ '(current_user_tenant_ids|current_user_has_role|current_user_is_admin_or_owner)' $$,",
      "  'no policy in public or storage references current_user_tenant_ids, current_user_has_role or current_user_is_admin_or_owner'",
      ");",
      "",
      "-- 05-02c grants hardening (T-05-13): anon holds nothing; authenticated holds exactly what a rule admits (table or",
      "-- column level; DELETE is table level only).",
      "select set_eq(",
      "  $$ select c.relname::text || ':' || r.rolname || ':' || pr.priv",
      "       from pg_class c join pg_namespace n on n.oid = c.relnamespace",
      "      cross join (values ('anon'), ('authenticated')) r(rolname)",
      "      cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) pr(priv)",
      `      where n.nspname = 'public' and c.relkind in ('r', 'p') and ${notExtension}`,
      "        and case when pr.priv = 'DELETE' then has_table_privilege(r.rolname, c.oid, pr.priv)",
      "                 else has_any_column_privilege(r.rolname, c.oid, pr.priv) end $$,",
      `  ${arr(grants)},`,
      "  'every public table grants anon nothing and authenticated exactly the operations its matrix row needs'",
      ");",
      "",
      "select * from finish();",
      "rollback;",
    ].join("\n") + "\n"
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// AUTHZ-MATRIX.md
// ---------------------------------------------------------------------------------------------------------------------

export function ruleText(rule: Rule): string {
  switch (rule.kind) {
    case "all":
      return rule.rules.map(ruleText).join(" AND ");
    case "any":
      return `(${rule.rules.map(ruleText).join(" OR ")})`;
    case "perm":
      return `perm(${rule.perm}${rule.tenantColumn ? ` @${rule.tenantColumn}` : ""})`;
    case "self":
      return `self(${rule.column})`;
    case "ownVisit":
      return rule.via === "visit_id" ? "ownVisit" : "ownVisit(@invoice)";
    case "member":
    case "billing":
    case "full":
      return `${rule.kind}${rule.tenantColumn ? `(@${rule.tenantColumn})` : ""}`;
    default:
      return rule.kind;
  }
}

const SYMBOL: Record<Outcome, string> = { "1": "Y", ok: "Y", "0": "-", denied: "X" };

export function matrixMd(): string {
  const lines: string[] = [];
  lines.push("# Authorisation matrix (generated)");
  lines.push("");
  lines.push(
    "Generated by `scripts/gen-authz-pgtap.ts` from `tests/authz/table-matrix.ts` (V2-05 05-01b, R-17). Do not edit: change",
  );
  lines.push("the matrix and run `npm run authz:gen`. Every cell below is one pgTAP assertion in");
  lines.push("`supabase/tests/database/authz_matrix.test.sql` (principals at full access) or `authz_matrix_access.test.sql`");
  lines.push("(principals in a locked, onboarding or none clinic A), run against a synthetic tenant-A row. The platform surface");
  lines.push("and `billing_internal` (V2-14, D-3) are at the end, from `authz_surfaces.test.sql`.");
  lines.push("");
  const all = cells();
  const surface = platformCells();
  lines.push(
    `Cells: ${all.length} table/storage cells (${TARGETS.length} targets x ${OPS.length} operations x ${PRINCIPALS.length} principals: ` +
      `${all.filter((c) => !c.principal.access).length} at full access, ${all.filter((c) => !!c.principal.access).length} at locked/onboarding/none), ` +
      `${surface.length} platform cells (${Object.keys(PLATFORM_FUNCTIONS).length} functions x ${PLATFORM_CALLERS.length} callers), and the ` +
      `billing_internal sweep (${BILLING_INTERNAL_CALLERS.length} principals x functions and tables, from the live catalogue).`,
  );
  lines.push("");
  lines.push("Legend: `Y` admitted (row visible / inserted / affected) · `-` filtered by RLS (0 rows) · `X` refused with 42501");
  lines.push("(no privilege, RLS WITH CHECK or a guard trigger).");
  lines.push("");
  lines.push("Every table and storage class is on its target rule (05-02b clinical/front-desk/financial, 05-02c admin/system,");
  lines.push("storage and grants, 05-04 DELETE); no rule is a legacy \"any membership\" rule. `rpc_only`: the privilege is not");
  lines.push("granted to `anon`/`authenticated` (05-02c grants hardening). `ownVisit`: the row's visit (or its invoice's visit) has");
  lines.push("the caller as doctor (Sign & Bill, R-7). Membership status (05-05, AUTH-05): only an `active` membership counts in");
  lines.push("the helpers, so a removed or suspended member is refused every cell with a still-valid JWT (acceptance 4).");
  lines.push("Access level (05-10a, SUB-02, acceptance 8): the `*_locked` and `*_onboarding` principals see clinic A locked or");
  lines.push("onboarding; only `member` (tenants, own memberships) and `billing` (owner/admin: subscriptions) rules still admit them.");
  lines.push("V2-14 (D-3): the `*_none` principals see clinic A purged (`none`, the tombstone): only the `member` rules admit (the");
  lines.push("billing rows go too; memberships themselves are deleted at purge, SUB §6.6). Every CLQ-19 role set (two or more of");
  lines.push("admin, doctor, nurse and receptionist; owner is never combined) is a principal; permissions are the union of the roles.");
  lines.push("");
  lines.push("Principals:");
  lines.push("");
  for (const p of PRINCIPALS) lines.push(`- \`${p.id}\`: ${p.label}`);
  lines.push("");
  lines.push(`| Target | Op | Rule | ${PRINCIPALS.map((p) => `\`${p.id}\``).join(" | ")} |`);
  lines.push(`|---|---|---|${PRINCIPALS.map(() => "---").join("|")}|`);
  for (const t of TARGETS) {
    for (const op of OPS) {
      const row = PRINCIPALS.map((p) => SYMBOL[expectedOutcome(t, op, p)]);
      lines.push(`| \`${targetName(t)}\` | ${OP_LETTER[op]} | ${ruleText(t.rules[op])} | ${row.join(" | ")} |`);
    }
  }
  lines.push("");
  lines.push("Notes:");
  lines.push("");
  for (const t of TARGETS) if (t.note) lines.push(`- \`${targetName(t)}\`: ${t.note}`);
  lines.push("");
  lines.push("## Platform surface (V2-14, `authz_surfaces.test.sql`)");
  lines.push("");
  lines.push("Every `platform.*` function, every `public` wrapper that calls one, and `public.is_platform_admin()`, called with NULL");
  lines.push("arguments by each caller. Legend: `X` refused with 42501 · `Y` admitted (returned, or failed on its NULL input after the");
  lines.push("gate) · `v` a value is asserted (`whoami`: `{\"admin\": false}` for a non-admin; `isAdmin`: true only for the aal2 admin) ·");
  lines.push("blank: not applicable (`p_actor` callers only for `platform.*` functions that take arguments).");
  lines.push("");
  lines.push("Callers:");
  lines.push("");
  for (const c of PLATFORM_CALLERS) lines.push(`- \`${c.id}\`: ${c.label}`);
  lines.push("");
  lines.push(`| Function | Rule | ${PLATFORM_CALLERS.map((c) => `\`${c.id}\``).join(" | ")} |`);
  lines.push(`|---|---|${PLATFORM_CALLERS.map(() => "---").join("|")}|`);
  for (const [fn, rule] of Object.entries(PLATFORM_FUNCTIONS)) {
    const row = PLATFORM_CALLERS.map((c) => {
      const cell = surface.find((x) => x.fn === fn && x.caller === c);
      if (!cell) return "";
      return cell.expected === "denied" ? "X" : cell.expected === "admitted" ? "Y" : "v";
    });
    lines.push(`| \`${fn}\` | ${rule} | ${row.join(" | ")} |`);
  }
  lines.push("");
  lines.push("`billing_internal`: every function is CALLED and every table is touched (select, insert, update, delete) as " +
    BILLING_INTERNAL_CALLERS.map((id) => `\`${id}\``).join(" and ") +
    "; each attempt must fail with 42501 (SUB §6.2 exposure rules, acceptance 9). The sweep reads the live catalogue, so a new");
  lines.push("function or table is covered without an entry in the matrix.");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------------------------------------------------
// access_lock_rls.test.sql (05-10a)
// ---------------------------------------------------------------------------------------------------------------------

/** The tenant-A roles of the lock sweep, as their full-access principals. */
const LOCK_ROLES = ["owner_a", "admin_a", "doctor_a", "nurse_a", "receptionist_a"] as const;

function principalById(id: string): Principal {
  const p = PRINCIPALS.find((x) => x.id === id);
  if (!p) throw new Error(`no principal ${id}`);
  return p;
}

function withAccess(p: Principal, level: AccessLevel): Principal {
  return level === "full" ? p : { ...p, id: `${p.id}_${level}`, access: { A: level } };
}

/** Public tables with a `tenant_id` (plus `tenants` by id) whose tenant-A fixture rows the principal sees (the matrix's rules). */
export function visibleTables(p: Principal): string[] {
  const out: string[] = [];
  for (const t of TARGETS) {
    if (t.kind !== "table" || t.schema !== "public") continue;
    const rows = [t.fixture, ...(t.extraRows ?? [])];
    // The base fixtures hold every principal's own membership row too (the DB sweep counts it).
    if (t.table === "memberships" && p.userId && p.memberships.A) rows.push({ user_id: q(p.userId), tenant_id: q(TENANT_IDS.A) });
    const isTenants = t.table === "tenants";
    const ofA = rows.filter((r) => (isTenants ? r.id === q(TENANT_IDS.A) : r.tenant_id === q(TENANT_IDS.A)));
    if (ofA.length === 0) continue;
    if (!holdsPrivilege(t, "select", p)) continue;
    if (ofA.some((r) => admits(t.rules.select, p, t, r))) out.push(t.table);
  }
  return out.sort();
}

/** Storage objects of tenant A (fixture objects) the principal sees. */
export function visibleObjects(p: Principal): number {
  return TARGETS.filter(
    (t) => t.kind === "storage" && t.object.includes(TENANT_IDS.A) && expectedOutcome(t, "select", p) === "1",
  ).length;
}

export function accessLockSql(): string {
  const A = TENANT_IDS.A;
  const levels = ["full", "locked", "onboarding", "none"] as const;
  const storageTargets = TARGETS.filter(
    (t): t is Extract<Target, { kind: "storage" }> => t.kind === "storage" && t.insertObject.includes(A),
  );
  const tests: string[] = [];
  // V2-14: at `none` (purged) only the `member` rules admit, for every role (no billing row either).
  const allowedLocked = (id: string, level: "locked" | "onboarding" | "none") =>
    level !== "none" && ["owner_a", "admin_a"].includes(id)
      ? "billing_profiles,clinic_versions,memberships,saas_invoices,saas_payments,subscription_events,tenant_deletion_requests,tenant_exports,tenant_subscriptions,tenants"
      : "clinic_versions,memberships,tenants";
  for (const id of LOCK_ROLES) {
    const base = principalById(id);
    for (const level of levels) {
      const p = withAccess(base, level);
      const expected = visibleTables(p).join(",") + `|storage:${visibleObjects(p)}`;
      if (level !== "full" && expected !== `${allowedLocked(id, level)}|storage:0`) {
        throw new Error(`access_lock_rls: ${p.id} expected ${expected}, the lock rule says ${allowedLocked(id, level)}|storage:0`);
      }
      const what =
        level === "full"
          ? `control: ${base.label} with A full sees its tenant-A rows`
          : `${base.label} with A ${level}: only ${allowedLocked(id, level).replace(/,/g, ", ")}; no storage object`;
      tests.push(`select is(pg_temp.lock_view(${lit(level)}, '${base.userId}'), ${lit(expected)}, ${lit(what)});`);
    }
    for (const level of ["locked", "onboarding", "none"] as const) {
      const outcomes = storageTargets.map(() => "denied").join(",");
      tests.push(
        `select is(pg_temp.lock_uploads(${lit(level)}, '${base.userId}'), ${lit(outcomes)}, ${lit(
          `${base.label} with A ${level}: every storage class refuses an upload (${storageTargets.length} classes)`,
        )});`,
      );
    }
  }
  const tenantTables = TARGETS.filter(
    (t): t is TableTarget => t.kind === "table" && t.schema === "public" && t.table !== "tenants" && "tenant_id" in t.fixture,
  ).length;
  const levelSql = (level: Exclude<AccessLevel, "full">) => accessSql("A", level).replace(/'/g, "''");
  const uploads = storageTargets.map((t) => `('${t.bucket}', '${t.insertObject}')`).join(", ");
  const out: string[] = [];
  out.push(
    HEADER(
      `Acceptance 8 (RLS and storage half, 05-10a): with clinic A locked (trialing, access_ends_at before the transaction\n` +
        `-- started) or onboarding, every role reads only tenants and memberships (owner/admin also the subscription and its\n` +
        `-- events) and no storage object, over EVERY public table with a tenant_id in the live catalogue; uploads are refused.\n` +
        `-- V2-14 (D-3): the same at none (purged), where owner/admin lose the billing rows too.`,
    ),
  );
  out.push("begin;");
  out.push(`select plan(${tests.length + 1});`);
  out.push("");
  out.push(...baseFixtures());
  out.push("");
  out.push(...targetFixtures());
  out.push("");
  out.push(`-- What a user sees of clinic A, by table, after setting A's level (as postgres) in a rolled-back subtransaction:
-- "<tables with at least one visible tenant-A row, sorted>|storage:<visible tenant-A objects>". The table list comes
-- from the live catalogue (every public table with a tenant_id, plus tenants by id), so a new table is covered.
create function pg_temp.lock_view(p_level text, p_user uuid) returns text
language plpgsql
as $fn$
declare
    v_seen text[] := '{}';
    v_rel record;
    v_n bigint;
    v_out text;
begin
    begin
        if p_level = 'locked' then
            execute '${levelSql("locked")}';
        elsif p_level = 'onboarding' then
            execute '${levelSql("onboarding")}';
        elsif p_level = 'none' then
            execute '${levelSql("none")}';
        end if;
        perform set_config('request.jwt.claim.sub', '', true);
        perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
        perform set_config('request.headers', '', true);
        set local role authenticated;
        for v_rel in
            select c.relname::text as name
              from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relkind in ('r', 'p')
               and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
             order by 1
        loop
            begin
                execute format('select count(*) from public.%I where tenant_id = %L', v_rel.name, '${A}') into v_n;
            exception
                when insufficient_privilege then
                    v_n := 0;
            end;
            if v_n > 0 then
                v_seen := v_seen || v_rel.name;
            end if;
        end loop;
        select count(*) into v_n from public.tenants where id = '${A}';
        if v_n > 0 then
            v_seen := v_seen || 'tenants'::text;
        end if;
        select count(*) into v_n from storage.objects where name like '%${A}%';
        v_out := coalesce((select string_agg(x, ',' order by x) from unnest(v_seen) x), '') || '|storage:' || v_n;
        raise exception 'lock view sentinel' using errcode = 'AZ997';
    exception
        when sqlstate 'AZ997' then
            null;
    end;
    return v_out;
end;
$fn$;

-- One upload per storage class of clinic A as the user, A at p_level: 'ok' or 'denied' (42501), in class order.
create function pg_temp.lock_uploads(p_level text, p_user uuid) returns text
language plpgsql
as $fn$
declare
    v_obj record;
    v_res text[] := '{}';
begin
    for v_obj in select * from (values ${uploads}) o(bucket, name) loop
        begin
            if p_level = 'locked' then
                execute '${levelSql("locked")}';
            elsif p_level = 'onboarding' then
                execute '${levelSql("onboarding")}';
            else
                execute '${levelSql("none")}';
            end if;
            perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
            perform set_config('request.headers', '', true);
            set local role authenticated;
            insert into storage.objects (bucket_id, name) values (v_obj.bucket, v_obj.name);
            v_res := v_res || 'ok'::text;
            raise exception 'upload sentinel' using errcode = 'AZ996';
        exception
            when sqlstate 'AZ996' then
                null;
            when insufficient_privilege then
                v_res := v_res || 'denied'::text;
        end;
    end loop;
    return array_to_string(v_res, ',');
end;
$fn$;
`);
  out.push(
    `select is((select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'p') and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)), ${tenantTables}, ${lit(
      `the sweep covers every public table with a tenant_id (${tenantTables}, the matrix's tenant tables)`,
    )});`,
  );
  out.push(...tests);
  out.push("");
  out.push("select * from finish();");
  out.push("rollback;");
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------------------------------------------------
// authz_surfaces.test.sql (V2-14 14-03 steps 1 and 3, D-3): platform.* from tenant sessions and aal1; billing_internal
// ---------------------------------------------------------------------------------------------------------------------

/** What a platform cell returns: `denied` (42501), `admitted` (past the gate), or the function's value (whoami, isAdmin). */
export function platformExpected(rule: PlatformRule, c: PlatformCaller): string {
  if (c.kind === "anon") return "denied";
  const admin = c.kind === "admin";
  switch (rule) {
    case "adminAal2":
      return admin && c.aal === "aal2" ? "admitted" : "denied";
    case "adminSession":
      return admin ? "admitted" : "denied";
    case "whoami":
      // jsonb text form (keys ordered by length, then bytes); no verified factor in the fixtures.
      return admin ? `{"aal": "${c.aal}", "admin": true, "verified_factors": 0}` : `{"admin": false}`;
    case "isAdmin":
      return admin && c.aal === "aal2" ? "true" : "false";
  }
}

export interface PlatformCell {
  fn: string;
  rule: PlatformRule;
  caller: PlatformCaller;
  expected: string;
}

/** Every platform function x caller; the `p_actor` callers only where the function takes arguments (platform.*). */
export function platformCells(): PlatformCell[] {
  const out: PlatformCell[] = [];
  for (const [fn, rule] of Object.entries(PLATFORM_FUNCTIONS)) {
    const takesActor = fn.startsWith("platform.") && !fn.endsWith("()");
    for (const caller of PLATFORM_CALLERS) {
      if (caller.actor === "admin" && !takesActor) continue;
      out.push({ fn, rule, caller, expected: platformExpected(rule, caller) });
    }
  }
  return out;
}

const sessionOf = (i: number) => `a5a00000-0000-4000-8000-${(0x500 + i).toString(16).padStart(12, "0")}`;

function platformClaims(c: PlatformCaller): string {
  if (!c.userId) return "";
  const i = PLATFORM_CALLERS.indexOf(c);
  return JSON.stringify({ sub: c.userId, role: "authenticated", aal: c.aal, session_id: sessionOf(i) });
}

const SURFACE_FUNCTIONS = `-- One platform cell: call p_fn (every argument NULL, p_actor = p_actor where given) as the caller, in a subtransaction
-- that is always rolled back. 'denied' = 42501; 'admitted' = the call returned, or failed on its NULL input after the
-- gate (P0001, P0002, class 22/23); p_value returns the value instead (whoami, is_platform_admin); else error:<sqlstate>.
create function pg_temp.platform_cell(p_fn text, p_role text, p_claims text, p_actor uuid, p_value boolean)
returns text
language plpgsql
as $fn$
declare
    v_oid oid := p_fn::regprocedure;
    v_name text;
    v_names text[];
    v_n int;
    v_args text;
    v_val text;
    v_out text;
begin
    select format('%I.%I', n.nspname, p.proname), coalesce(p.proargnames, '{}'), p.pronargs
      into v_name, v_names, v_n
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.oid = v_oid;
    if p_actor is not null and not ('p_actor' = any(v_names)) then
        return 'error:no p_actor parameter';
    end if;
    select coalesce(string_agg(case when v_names[i] = 'p_actor' and p_actor is not null then quote_literal(p_actor) || '::uuid'
                                    else 'null' end, ', ' order by i), '')
      into v_args from generate_series(1, v_n) i;
    begin
        perform set_config('request.jwt.claim.sub', '', true);
        perform set_config('request.jwt.claims', p_claims, true);
        perform set_config('request.headers', '', true);
        execute format('set local role %I', p_role);
        execute format('select (%s(%s))::text', v_name, v_args) into v_val;
        v_out := case when p_value then coalesce(v_val, 'null') else 'admitted' end;
        raise exception 'platform cell sentinel' using errcode = 'AZ999';
    exception
        when sqlstate 'AZ999' then
            null;
        when insufficient_privilege then
            v_out := 'denied';
        when raise_exception or no_data_found or data_exception or integrity_constraint_violation then
            v_out := case when p_value then 'error:' || sqlstate else 'admitted' end;
        when others then
            v_out := 'error:' || sqlstate;
    end;
    return v_out;
end;
$fn$;

-- billing_internal as an API role: call every function (NULL arguments) and touch every table with each operation; return
-- the objects that did NOT fail with 42501 (empty = sealed). Each attempt runs in its own rolled-back subtransaction. The
-- INSERT uses DEFAULT VALUES and the UPDATE a plain column, so no generated/identity column error (428C9) can mask the
-- privilege check.
create function pg_temp.billing_internal_leaks(p_role text, p_claims text, p_kind text)
returns text
language plpgsql
as $fn$
declare
    v_obj record;
    v_sql text;
    v_bad text[] := '{}';
begin
    for v_obj in
        select format('%I.%I', n.nspname, p.proname) as name, p.pronargs as nargs, null::text as col, null::text as op
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where p_kind = 'functions' and n.nspname = 'billing_internal' and p.prokind = 'f'
        union all
        select format('%I.%I', n.nspname, c.relname), 0,
               (select quote_ident(a.attname) from pg_attribute a
                 where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attidentity <> 'a'
                 order by a.attnum limit 1), o.op
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
         cross join (values ('select'), ('insert'), ('update'), ('delete')) o(op)
         where p_kind = 'tables' and n.nspname = 'billing_internal' and c.relkind in ('r', 'p', 'v', 'm')
         order by 1, 4
    loop
        v_sql := case
            when v_obj.op is null then
                format('select %s(%s)', v_obj.name, (select coalesce(string_agg('null', ', '), '') from generate_series(1, v_obj.nargs)))
            when v_obj.op = 'select' then format('select 1 from %s limit 1', v_obj.name)
            when v_obj.op = 'insert' then format('insert into %s default values', v_obj.name)
            when v_obj.op = 'update' then format('update %s set %s = %s where false', v_obj.name, v_obj.col, v_obj.col)
            else format('delete from %s where false', v_obj.name) end;
        begin
            perform set_config('request.jwt.claim.sub', '', true);
            perform set_config('request.jwt.claims', p_claims, true);
            perform set_config('request.headers', '', true);
            execute format('set local role %I', p_role);
            execute v_sql;
            v_bad := v_bad || (v_obj.name || coalesce(' ' || v_obj.op, '') || ': ran');
            raise exception 'billing_internal sentinel' using errcode = 'AZ999';
        exception
            when sqlstate 'AZ999' then
                null;
            when insufficient_privilege then
                null;
            when others then
                v_bad := v_bad || (v_obj.name || coalesce(' ' || v_obj.op, '') || ': ' || sqlstate);
        end;
    end loop;
    return array_to_string(v_bad, '; ');
end;
$fn$;`;

/** The `schema.name(types)` of the catalogue's platform surface (what PLATFORM_FUNCTIONS must equal). */
const PLATFORM_CATALOGUE = `select n.nspname || '.' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')'
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'platform'
        or (n.nspname = 'public' and (p.prosrc ~ '\\mplatform\\.' or p.proname = 'is_platform_admin'))`;

export function surfacesSql(): string {
  const cellsOut = platformCells();
  const keys = Object.keys(PLATFORM_FUNCTIONS).sort();
  const arr = (xs: string[]) => `array[${xs.map((x) => lit(x)).join(", ")}]::text[]`;
  const tenantClaims = (id: string) => {
    const p = principalById(id);
    return p.userId ? JSON.stringify({ sub: p.userId, role: "authenticated", aal: "aal2" }) : "";
  };
  const fixed = 6 + BILLING_INTERNAL_CALLERS.length * 2;
  const out: string[] = [];
  out.push(
    HEADER(
      `V2-14 (14-03 steps 1 and 3, D-3): the platform surface (${keys.length} functions) x ${PLATFORM_CALLERS.length} callers\n` +
        `-- (${cellsOut.length} cells) from tenant sessions, aal1 and a revoked admin; billing_internal swept as anon and authenticated.`,
    ),
  );
  out.push("begin;");
  out.push(`select plan(${cellsOut.length + fixed});`);
  out.push("");
  out.push("-- Base fixtures: the matrix principals (clinics A and B, their members), plus an active and a revoked platform admin.");
  out.push(...baseFixtures());
  out.push(
    "insert into auth.users (id, email) values\n" +
      `  ('${PLATFORM_USERS.admin}', 'authz-platform-admin@example.test'),\n` +
      `  ('${PLATFORM_USERS.revokedAdmin}', 'authz-platform-revoked@example.test');`,
  );
  out.push(
    `insert into public.platform_admins (user_id, granted_by) values ('${PLATFORM_USERS.admin}', null), ('${PLATFORM_USERS.revokedAdmin}', '${PLATFORM_USERS.admin}');`,
  );
  out.push(`update public.platform_admins set revoked_at = now() where user_id = '${PLATFORM_USERS.revokedAdmin}';`);
  out.push("");
  out.push(SURFACE_FUNCTIONS);
  out.push("");
  out.push("-- Completeness: the catalogue's platform surface equals tests/authz/table-matrix.ts PLATFORM_FUNCTIONS.");
  out.push(`select set_eq(\n  $$ ${PLATFORM_CATALOGUE} $$,\n  ${arr(keys)},\n  'every platform function and public wrapper is classified in PLATFORM_FUNCTIONS, and nothing else'\n);`);
  out.push(
    `select is_empty(\n  $$ select c.relname::text || ':' || r.rolname from pg_class c join pg_namespace n on n.oid = c.relnamespace\n` +
      `      cross join (values ('anon'), ('authenticated')) r(rolname)\n` +
      `      where n.nspname = 'platform' and has_table_privilege(r.rolname, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') $$,\n` +
      `  'no relation in the platform schema is reachable by anon or authenticated'\n);`,
  );
  out.push(
    `select is(array[has_schema_privilege('anon', 'platform', 'USAGE'), has_schema_privilege('anon', 'billing_internal', 'USAGE'), has_schema_privilege('authenticated', 'billing_internal', 'USAGE')], array[false, false, false], 'anon holds no USAGE on platform or billing_internal; authenticated none on billing_internal');`,
  );
  out.push(
    `select cmp_ok((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'billing_internal' and p.prokind = 'f'), '>', 0, 'the billing_internal sweep sees functions (not vacuous)');`,
  );
  out.push(
    `select cmp_ok((select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'billing_internal' and c.relkind in ('r', 'p')), '>', 0, 'the billing_internal sweep sees tables (not vacuous)');`,
  );
  out.push(
    `select ok(pg_temp.platform_cell('public.is_platform_admin()', 'authenticated', ${lit(platformClaims(PLATFORM_CALLERS.find((c) => c.id === "admin_aal2")!))}, null, true) = 'true', 'control: the fixture admin at aal2 is a platform admin');`,
  );
  out.push("");
  out.push("-- billing_internal (SUB §6.2, acceptance 9): every function called and every table touched; nothing may run.");
  for (const id of BILLING_INTERNAL_CALLERS) {
    const p = principalById(id);
    for (const kind of ["functions", "tables"] as const) {
      out.push(
        `select is(pg_temp.billing_internal_leaks(${lit(p.dbRole)}, ${lit(tenantClaims(id))}, '${kind}'), '', ${lit(
          `billing_internal: every ${kind === "functions" ? "function call" : "table select/insert/update/delete"} fails with 42501 as ${p.label}`,
        )});`,
      );
    }
  }
  let current = "";
  for (const c of cellsOut) {
    if (c.fn !== current) {
      out.push("");
      out.push(`-- ${c.fn} (${c.rule})`);
      current = c.fn;
    }
    const value = c.rule === "whoami" || c.rule === "isAdmin";
    const actor = c.caller.actor === "admin" ? `'${PLATFORM_USERS.admin}'` : "null";
    out.push(
      `select is(pg_temp.platform_cell(${lit(c.fn)}, ${lit(c.caller.dbRole)}, ${lit(platformClaims(c.caller))}, ${actor}, ${value}), ${lit(
        c.expected,
      )}, ${lit(`${c.fn}: ${c.caller.label}`)});`,
    );
  }
  out.push("");
  out.push("select * from finish();");
  out.push("rollback;");
  return out.join("\n") + "\n";
}

export function generateAll(): Record<string, string> {
  return {
    ...Object.fromEntries(MATRIX_SHARDS.map((shard) => [shard.file, matrixSql(shard)])),
    [COMPLETENESS_SQL]: completenessSql(),
    [MATRIX_MD]: matrixMd(),
    [ACCESS_LOCK_SQL]: accessLockSql(),
    [SURFACES_SQL]: surfacesSql(),
  };
}

function main(argv: string[]): number {
  const check = argv.includes("--check");
  let drift = 0;
  for (const [rel, content] of Object.entries(generateAll())) {
    const file = path.join(REPO_ROOT, rel);
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (check) {
      if (current !== content) {
        process.stderr.write(`[authz:gen] ${rel} differs from the generator's output; run npm run authz:gen\n`);
        drift++;
      }
    } else if (current !== content) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      process.stdout.write(`[authz:gen] wrote ${rel}\n`);
    }
  }
  return drift === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
