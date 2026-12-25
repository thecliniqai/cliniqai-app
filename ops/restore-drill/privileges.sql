-- The complete privileges of a database, one text line per fact (2026-12-25). ops/backup/backup.sh writes them into the
-- archive (`privileges.txt`) from the source; ops/restore-drill/run.sh runs the same file on the restored database and
-- compare-privileges.mjs fails on any difference. Also a step of the real restore (docs/runbooks/backup-restore.md §8).
--
-- Covered, in every schema the dump carries (all but the platform's; a new schema is covered without a change here):
--   - owner and every grant (all grantees, so anon, authenticated, service_role and PUBLIC among them; NULL ACLs
--     expanded to the built-in defaults) of schemas, tables, views, columns, sequences, functions and types;
--   - RLS enabled / forced, view options (security_invoker), SECURITY DEFINER and the functions' SET config;
--   - every policy, also those on the platform's storage and realtime tables (the app's migrations create them);
--   - default privileges, of every role, for those schemas and database-wide.
--   - every role that is not the platform's: attributes, SET config and what it is a member of; and whether anon,
--     authenticated and service_role bypass RLS.
-- Default privileges of the platform's supabase_* roles are listed as `platform-default`: the dump cannot carry them and
-- the restoring role cannot set them, so compare-privileges.mjs reports a difference there as a warning.
--
-- NOT covered (equal listings say nothing about these): grants on the database itself (CONNECT, CREATE); event triggers;
-- triggers; function bodies and view definitions; the platform's tables apart from the policies and RLS flags above;
-- objects of an extension; attributes, settings and memberships of the platform's roles; passwords.
--
-- scripts/drift/schema-snapshot.mjs is the sibling for "migrations = this database": it compares with a committed file,
-- which a backup taken before or after a migration would not equal, and has no owners, types or database-wide defaults.
--
-- Catalogue reads only. Names, never row data. No psql meta-command (the sessions are restricted).
set standard_conforming_strings = on;
set search_path = '';

with
  ns as (
    select oid, nspname, nspowner, nspacl from pg_catalog.pg_namespace
     -- The schemas `supabase db dump` leaves out, except supabase_migrations, which the archive carries by itself.
     where nspname !~ '^(information_schema|pg_.*|_analytics|_realtime|_supavisor|auth|etl|extensions|pgbouncer|realtime|storage|supabase_functions|cron|dbdev|graphql|graphql_public|net|pgmq|pgsodium|pgsodium_masks|pgtle|repack|tiger|tiger_data|timescaledb_.*|_timescaledb_.*|topology|vault)$'
  ),
  ext as (select classid, objid from pg_catalog.pg_depend where deptype = 'e'),
  rels as (
    select c.oid, c.relname, c.relkind, c.relowner, c.relacl, c.relrowsecurity, c.relforcerowsecurity, c.reloptions, n.nspname
      from pg_catalog.pg_class c join ns n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
       and not exists (select 1 from ext where ext.classid = 'pg_catalog.pg_class'::pg_catalog.regclass and ext.objid = c.oid)
  ),
  procs as (
    select p.*, n.nspname, format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid)) as sig
      from pg_catalog.pg_proc p join ns n on n.oid = p.pronamespace
     where not exists (select 1 from ext where ext.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass and ext.objid = p.oid)
  ),
  -- Array types follow their element type; the row type of a table follows the table.
  types as (
    select t.oid, t.typname, t.typtype, t.typowner, t.typacl, n.nspname
      from pg_catalog.pg_type t join ns n on n.oid = t.typnamespace
      left join pg_catalog.pg_class c on c.oid = t.typrelid
     where t.typcategory <> 'A' and (t.typrelid = 0 or c.relkind = 'c')
       and not exists (select 1 from ext where ext.classid = 'pg_catalog.pg_type'::pg_catalog.regclass and ext.objid = t.oid)
  ),
  acls(object, acl) as (
    select format('schema %I', nspname), coalesce(nspacl, pg_catalog.acldefault('n', nspowner)) from ns
    union all
    select format('%s %I.%I', case relkind when 'S' then 'sequence' else 'table' end, nspname, relname),
           coalesce(relacl, pg_catalog.acldefault(case relkind when 'S' then 's' else 'r' end::"char", relowner))
      from rels
    union all
    select format('column %I.%I.%I', r.nspname, r.relname, a.attname), a.attacl
      from rels r join pg_catalog.pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped
     where a.attacl is not null
    union all
    select 'function ' || sig, coalesce(proacl, pg_catalog.acldefault('f', proowner)) from procs
    union all
    select format('type %I.%I', nspname, typname), coalesce(typacl, pg_catalog.acldefault('T', typowner)) from types
    union all
    select format('%s %s of role %I in %s',
             case when pg_catalog.pg_get_userbyid(d.defaclrole) ~ '^supabase_' then 'platform-default' else 'default' end,
             case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types'
               when 'n' then 'schemas' else d.defaclobjtype::text end,
             pg_catalog.pg_get_userbyid(d.defaclrole), case when n.oid is null then 'every schema' else format('schema %I', n.nspname) end),
           d.defaclacl
      from pg_catalog.pg_default_acl d left join ns n on n.oid = d.defaclnamespace
     where d.defaclnamespace = 0 or n.oid is not null
  ),
  lines(line) as (
    select format('grant %s: %s%s to %s', acls.object, a.privilege_type, case when a.is_grantable then ' with grant option' else '' end,
             case when a.grantee = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(a.grantee)::text end)
      from acls cross join lateral pg_catalog.aclexplode(acls.acl) a
    union all
    -- A default that takes a built-in grant away (functions from PUBLIC) is the absence of a grant: name the entry itself.
    select format('entry %s', object) from acls where object ~ '^(platform-)?default '
    union all
    select format('schema %I owner=%s', nspname, pg_catalog.pg_get_userbyid(nspowner)) from ns
    union all
    select format('relation %I.%I kind=%s owner=%s rls=%s force_rls=%s options=%s', nspname, relname, relkind,
             pg_catalog.pg_get_userbyid(relowner), relrowsecurity, relforcerowsecurity,
             coalesce((select pg_catalog.string_agg(o, ',' order by o) from pg_catalog.unnest(reloptions) o), '-'))
      from rels
    union all
    select format('function %s owner=%s security_definer=%s config=%s', sig, pg_catalog.pg_get_userbyid(proowner), prosecdef,
             coalesce((select pg_catalog.string_agg(c, ',' order by c) from pg_catalog.unnest(proconfig) c), '-'))
      from procs
    union all
    select format('type %I.%I kind=%s owner=%s', nspname, typname, typtype, pg_catalog.pg_get_userbyid(typowner)) from types
    union all
    -- The roles `supabase db dump --role-only` carries: all but the platform's.
    select format('role %I login=%s inherit=%s superuser=%s createrole=%s createdb=%s replication=%s bypassrls=%s connection_limit=%s valid_until=%s config=%s',
             rolname, rolcanlogin, rolinherit, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolconnlimit,
             coalesce((rolvaliduntil at time zone 'UTC')::text, '-'),
             coalesce((select pg_catalog.string_agg(c, ',' order by c) from pg_catalog.unnest(rolconfig) c), '-'))
      from pg_catalog.pg_roles where rolname !~ '^(anon|authenticated|authenticator|cli_login_.*|dashboard_user|pgbouncer|postgres|service_role|supabase_.*|pgsodium_keyholder|pgsodium_keyiduser|pgsodium_keymaker|pgtle_admin|pg_.*)$'
    union all
    select format('role %I member of %I admin=%s inherit=%s set=%s', m.rolname, r.rolname, a.admin_option, a.inherit_option, a.set_option)
      from pg_catalog.pg_auth_members a join pg_catalog.pg_roles r on r.oid = a.roleid join pg_catalog.pg_roles m on m.oid = a.member
     where m.rolname !~ '^(anon|authenticated|authenticator|cli_login_.*|dashboard_user|pgbouncer|postgres|service_role|supabase_.*|pgsodium_keyholder|pgsodium_keyiduser|pgsodium_keymaker|pgtle_admin|pg_.*)$'
    union all
    select format('platform role %I bypassrls=%s superuser=%s', rolname, rolbypassrls, rolsuper)
      from pg_catalog.pg_roles where rolname in ('anon', 'authenticated', 'service_role')
    union all
    select format('platform table %I.%I rls=%s force_rls=%s', n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity)
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where (n.nspname, c.relname) in (('storage', 'objects'), ('storage', 'buckets'), ('realtime', 'messages'))
    union all
    select format('policy %I.%I.%I cmd=%s permissive=%s roles=%s using=%s check=%s', n.nspname, c.relname, p.polname, p.polcmd,
             p.polpermissive,
             (select pg_catalog.string_agg(case when r = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(r)::text end, ',' order by r = 0,
                pg_catalog.pg_get_userbyid(r)) from pg_catalog.unnest(p.polroles) r),
             coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-'), coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'))
      from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where n.oid in (select oid from ns) or n.nspname in ('storage', 'realtime')
  )
-- A policy body can span lines: one fact, one line.
select pg_catalog.regexp_replace(line, '[[:space:]]+', ' ', 'g') collate "C" from lines order by 1;
