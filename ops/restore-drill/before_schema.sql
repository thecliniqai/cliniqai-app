-- Restore, before schema.sql (2026-12-25): puts the target into the state pg_dump assumes, so the restored privileges
-- equal the source's. Run by ops/restore-drill/run.sh and by the real restore (docs/runbooks/backup-restore.md §8), in
-- the same transaction as the restore, right before schema.sql, as the role that restores (`postgres`).
--
-- Why. pg_dump writes GRANT / REVOKE relative to PostgreSQL's BUILT-IN defaults: a new table grants nothing to others,
-- a new function grants EXECUTE to PUBLIC. A new Supabase project differs: it holds default privileges that give every
-- object `postgres` creates in `public` to anon, authenticated and service_role. The dump cannot know that and never
-- takes it back, so the restored database let anon and authenticated do more than the source did (RLS was the only
-- stop). This file removes the restoring role's own default privileges, whatever they are: a target with extra grants
-- and one that lacks some end the same. schema.sql then sets the source's grants and, as its last statements, the
-- source's default privileges.
--
-- EXECUTE for PUBLIC on functions is put BACK to the built-in default, not revoked. The source revokes it by default,
-- but two functions hold it on purpose (normalize_indian_phone_e164, is_valid_weekly_schedule): the dump writes no
-- GRANT for them, since the built-in default has it, and an explicit REVOKE for every other function.
--
-- Refuses, before it changes anything, a database whose schema `public` already holds a table, and any role but postgres.
--
-- Left alone: the default privileges of the platform's roles (supabase_admin, ...) and those in the platform's schemas,
-- which the dump does not restore either. No psql meta-command (the session is restricted); nothing here comes from
-- the archive. ops/restore-drill/privileges.sql proves the result.
do $before_schema$
declare
  -- The schemas `supabase db dump` leaves out, as in privileges.sql (compared with the pinned CLI by a test).
  platform_schemas constant text := '^(information_schema|pg_.*|_analytics|_realtime|_supavisor|auth|etl|extensions|pgbouncer|realtime|storage|supabase_functions|cron|dbdev|graphql|graphql_public|net|pgmq|pgsodium|pgsodium_masks|pgtle|repack|tiger|tiger_data|timescaledb_.*|_timescaledb_.*|topology|vault)$';
  entry record;
  kind text;
begin
  -- Only for a new, empty project. On a live database this file would commit by itself, drop the default privileges the
  -- migrations set (000059) and the grants on schema public, and nothing would show it.
  if current_user <> 'postgres' then
    raise exception 'before_schema: refused: run it as postgres, the role that restores (now %)', current_user;
  end if;
  if exists (
    select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p')
       and not exists (select 1 from pg_catalog.pg_depend d where d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.objid = c.oid and d.deptype = 'e'))
  then
    raise exception 'before_schema: refused: schema public already holds tables; this is not a new project';
  end if;

  -- Per-schema default privileges only add to the built-in ones: revoked from every grantee, the entry is gone.
  -- A global entry replaces the built-in one: emptied here, then set to the built-in value below.
  for entry in
    select distinct d.defaclobjtype as objtype, n.nspname as schema_name, a.grantee as grantee
      from pg_catalog.pg_default_acl d
      left join pg_catalog.pg_namespace n on n.oid = d.defaclnamespace
     cross join lateral pg_catalog.aclexplode(d.defaclacl) a
     where d.defaclrole = (select r.oid from pg_catalog.pg_roles r where r.rolname = current_user)
       and (n.nspname is null or n.nspname !~ platform_schemas)
  loop
    kind := case entry.objtype
      when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types' when 'n' then 'schemas' end;
    if kind is null then
      raise exception 'before_schema: unknown default privilege type %', entry.objtype;
    end if;
    execute pg_catalog.format('alter default privileges %s revoke all on %s from %s',
      case when entry.schema_name is null then '' else pg_catalog.format('in schema %I', entry.schema_name) end,
      kind,
      case when entry.grantee = 0 then 'public' else pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(entry.grantee)) end);
  end loop;

  foreach kind in array array['tables', 'sequences', 'functions', 'types', 'schemas'] loop
    execute pg_catalog.format('alter default privileges grant all on %s to %I', kind, current_user);
  end loop;
  alter default privileges grant execute on functions to public;
  alter default privileges grant usage on types to public;

  -- The schema `public` exists before the restore: only its owner's rights and USAGE for PUBLIC are built in; schema.sql
  -- grants the rest.
  for entry in
    select distinct a.grantee as grantee
      from pg_catalog.pg_namespace n
     cross join lateral pg_catalog.aclexplode(coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
     where n.nspname = 'public' and a.grantee <> n.nspowner
  loop
    execute pg_catalog.format('revoke all on schema public from %s',
      case when entry.grantee = 0 then 'public' else pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(entry.grantee)) end);
  end loop;
  grant usage on schema public to public;
end
$before_schema$;
