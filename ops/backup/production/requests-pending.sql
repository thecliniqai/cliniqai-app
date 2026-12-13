-- Production backup: pending on-demand requests (V2-13c D-5, 13C-P3; V2-15 15-04). Run by run-backup.sh through
-- ops/bin/psql-restricted.sh BEFORE the dump starts, so every id listed here was requested before the dump's snapshot:
-- the dump that follows covers it. Read-only; fixed text, no psql variable. Output: one uuid per line, oldest first.
-- No psql meta-command: the session is restricted.
select b.id
  from ops.backup_requests b
 where b.status = 'pending'
   and b.requested_at <= now()
 order by b.requested_at, b.id
 limit 200;
