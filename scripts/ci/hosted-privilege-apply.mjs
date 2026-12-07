#!/usr/bin/env node
/**
 * Hosted-privilege migration apply (fix/hosted-migrations, 2026-12-07; VERIFICATION_LOG HM-1).
 *
 * Why: hosted Supabase applies migrations as `postgres`, which is NOT a superuser, through `supabase db push` (one
 * session for every pending file). The local and CI stacks apply all migrations in one session too, so a statement
 * whose success depends on what an EARLIER migration in the same session happened to load (example: a function
 * `SET pg_trgm.similarity_threshold` clause is refused for a non-superuser while the pg_trgm library is not yet loaded
 * in the session, "permission denied to set parameter", SQLSTATE 42501) passes locally and fails on staging when the
 * pending batch starts later. Staging failed that way on 000128 (2026-12-07).
 *
 * What: against the LOCAL stack only (loopback container), after `supabase db reset --local --version <from - 1>`,
 * apply every migration file numbered >= --from in its OWN new psql session as `postgres` (asserted NOSUPERUSER), one
 * transaction per file, ON_ERROR_STOP, and record it in supabase_migrations.schema_migrations like `db push` does.
 * Each file therefore runs in the worst case: a cold session in which nothing was loaded before it. A file that fails
 * is reported and then applied as `supabase_admin` (superuser) so the run can go on and list EVERY failing file;
 * the exit code is 1 when any file failed.
 *
 * Usage (local stack up; the container is `supabase_db_<project_id>`):
 *   npx supabase db reset --local --version 000001
 *   node scripts/ci/hosted-privilege-apply.mjs --from 000002 [--container supabase_db_clinicos] [--dir supabase/migrations]
 * Exit 0 = every file applied as the hosted-like role, 1 = at least one file failed, 2 = usage or environment error.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const from = arg("--from");
const dir = resolve(arg("--dir", "supabase/migrations"));
const container = arg("--container", "supabase_db_clinicos");

if (
  !from ||
  !/^\d{6}$/.test(from) ||
  !/^supabase_db_[A-Za-z0-9_-]+$/.test(container)
) {
  console.error(
    "usage: hosted-privilege-apply.mjs --from NNNNNN [--container supabase_db_<project_id>] [--dir supabase/migrations]"
  );
  process.exit(2);
}

/** psql inside the local db container over loopback; a new process is a new session. */
function psql(user, sql, extra = []) {
  return spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "-e",
      "PGPASSWORD=postgres",
      container,
      "psql",
      "-h",
      "127.0.0.1",
      "-U",
      user,
      "-d",
      "postgres",
      "-X",
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...extra,
    ],
    { input: sql, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
  );
}

const probe = psql(
  "postgres",
  "select rolsuper from pg_roles where rolname = current_user;",
  ["-At"]
);
if (probe.status !== 0) {
  console.error(`cannot reach ${container} as postgres:\n${probe.stderr}`);
  process.exit(2);
}
if (probe.stdout.trim() !== "f") {
  console.error(
    `postgres is a superuser in ${container}; the check needs the hosted-like NOSUPERUSER role`
  );
  process.exit(2);
}

const files = readdirSync(dir)
  .filter((f) => /^\d{6}_[a-z0-9_]+\.sql$/.test(f) && f.slice(0, 6) >= from)
  .sort();
const applied = psql(
  "postgres",
  "select version from supabase_migrations.schema_migrations;",
  ["-At"]
);
if (applied.status !== 0) {
  console.error(`cannot read the migration history:\n${applied.stderr}`);
  process.exit(2);
}
const already = new Set(applied.stdout.split("\n").filter(Boolean));
const clash = files.filter((f) => already.has(f.slice(0, 6)));
if (clash.length) {
  console.error(
    `already applied (reset with --version ${String(Number(from) - 1).padStart(6, "0")} first): ${clash.join(", ")}`
  );
  process.exit(2);
}

/**
 * After a superuser rescue, hand what this transaction created back to `postgres` (rows whose xmin is the current
 * transaction), so the next files' `CREATE OR REPLACE` / `ALTER` do not fail on ownership the rescue caused.
 */
const HAND_BACK = `
do $hand_back$
declare
  v_xid text := (pg_current_xact_id()::text::bigint % 4294967296)::text;
  r record;
begin
  for r in select oid::regnamespace::text as n from pg_namespace where xmin::text = v_xid and nspowner = 'supabase_admin'::regrole loop
    execute format('alter schema %s owner to postgres', r.n);
  end loop;
  for r in select oid::regprocedure::text as f from pg_proc where xmin::text = v_xid and proowner = 'supabase_admin'::regrole loop
    execute format('alter routine %s owner to postgres', r.f);
  end loop;
  for r in select oid::regclass::text as c from pg_class
           where xmin::text = v_xid and relowner = 'supabase_admin'::regrole and relkind in ('r', 'p', 'v', 'm', 'f', 'S') loop
    begin
      execute format('alter table %s owner to postgres', r.c);
    exception when others then null; -- a sequence owned by a table follows the table
    end;
  end loop;
  for r in select oid::regtype::text as t, typtype from pg_type
           where xmin::text = v_xid and typowner = 'supabase_admin'::regrole
             and (typtype in ('e', 'd', 'r') or (typtype = 'c' and (select relkind from pg_class where oid = typrelid) = 'c')) loop
    execute format('alter %s %s owner to postgres', case r.typtype when 'd' then 'domain' else 'type' end, r.t);
  end loop;
end
$hand_back$;
`;

/**
 * Exact files allowed to fail the cold-session check, each with its reason. Only a file that is already applied to a
 * shared database (so it cannot be corrected in place) and is proven to apply in the one-session `db push` order may be
 * listed; anything else is fixed in the file (never-applied) or in a new migration.
 */
const ALLOWED = new Map([
  [
    "000117_rx_lines_command.sql",
    {
      // Only this exact failure is allowed; any other error in the file fails the check.
      error:
        'ERROR:  permission denied to set parameter "pg_trgm.similarity_threshold"',
      reason:
        "applied on staging before 2026-12-07 (immutable); its SET pg_trgm.similarity_threshold needs pg_trgm loaded in the session, which " +
        "the earlier files of a fresh one-session `db push` (production, V2-15) do; verified 000002..000195 in one postgres session (HM-1)",
    },
  ],
]);

const failed = [];
const allowed = [];
for (const file of files) {
  const version = file.slice(0, 6);
  const name = file.slice(7, -4);
  const record = `\n;\ninsert into supabase_migrations.schema_migrations (version, name) values ('${version}', '${name}');\n`;
  const body = readFileSync(join(dir, file), "utf8") + record;
  const run = psql("postgres", body, ["--single-transaction"]);
  if (run.status === 0) {
    console.log(`ok    ${file}`);
    continue;
  }
  const error = (run.stderr.match(/ERROR:.*$/m) ?? [run.stderr.trim()])[0];
  if (ALLOWED.get(file)?.error === error) {
    allowed.push({ file, error });
    console.log(`allow ${file}  ${error}  (${ALLOWED.get(file).reason})`);
  } else {
    failed.push({ file, error });
    console.log(`FAIL  ${file}  ${error}`);
  }
  const rescue = psql("supabase_admin", body + HAND_BACK, [
    "--single-transaction",
  ]);
  if (rescue.status !== 0) {
    console.error(
      `${file}: the supabase_admin rescue failed (SQL error or no connection); stopping:\n${rescue.stderr}`
    );
    process.exit(1);
  }
}

console.log(
  `\n${files.length} file(s) from ${from}, ${failed.length} failed under hosted privileges (postgres, NOSUPERUSER, cold session per file), ` +
    `${allowed.length} allowed by name.`
);
for (const f of failed) console.log(`  ${f.file}: ${f.error}`);
process.exit(failed.length ? 1 : 0);
