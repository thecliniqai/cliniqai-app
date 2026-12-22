-- Migration: 000214_ops_backup_freshness.sql
-- Environments plan C9 (FT-02; PO decision D6 2026-12-21: production backups in Google Cloud Storage asia-south1).
--
-- The fresh-backup gate of `.github/workflows/production.yml` (scripts/prod/backup-gate.mjs) must read the newest
-- production row of ops.backup_runs before every production migration, with the read-only role clinicos_drift_ro.
-- A plain SELECT grant is not enough: ops.backup_runs has RLS on and no policy (000032), and a policy cannot name a
-- role that exists only on hosted projects (the role is created by runbook SQL, docs/runbooks/production-bootstrap.sql
-- block 4). So the read is this one narrow SECURITY DEFINER function: the newest run of one environment, its status,
-- its start/finish times and its age in seconds. No object key, no digest, no counts, no error code, no row data.
--
-- Access: executable by no API role. On production the PO grants EXECUTE (and USAGE on ops) to clinicos_drift_ro
-- with the bootstrap SQL; locally and on staging nobody but postgres calls it.

CREATE FUNCTION ops.backup_freshness(p_environment TEXT)
RETURNS TABLE (status TEXT, started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ, age_seconds BIGINT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT b.status,
           b.started_at,
           b.finished_at,
           floor(extract(epoch FROM (pg_catalog.now() - b.started_at)))::bigint
      FROM ops.backup_runs b
     WHERE b.environment = p_environment
     ORDER BY b.started_at DESC, b.id DESC
     LIMIT 1;
$$;

COMMENT ON FUNCTION ops.backup_freshness(TEXT) IS
    'C9: newest ops.backup_runs row of one environment (status, start, finish, age in seconds from the start). Read by '
    'the production fresh-backup gate through clinicos_drift_ro (EXECUTE granted by the production bootstrap SQL).';

REVOKE ALL ON FUNCTION ops.backup_freshness(TEXT) FROM PUBLIC, anon, authenticated, service_role;
