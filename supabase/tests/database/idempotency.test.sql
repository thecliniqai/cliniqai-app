-- idempotency.test.sql — V2-12A 12A-02 (migration 000160; D-13): private.idempotency_claim / idempotency_complete.
--   1. a fresh key is claimed (NULL); completed, the same key and request hash answer the stored status and body (replayed);
--   2. the same key with another hash is IDEMPOTENCY_MISMATCH; another principal's same key is its own;
--   3. a claim still open (no answer yet) is IDEMPOTENCY_MISMATCH; a stored answer is never overwritten; completing without a claim is refused;
--   4. malformed input is INPUT_INVALID; a key older than 24 h is free again; ops.cleanup() purges keys older than 24 h;
--   5. no API role can execute the helpers or touch the table.
-- The file rolls back. Synthetic data only.
begin;
select plan(19);

-- 1. Claim, complete, replay -------------------------------------------------------------------------------------------------------------------
select is(private.idempotency_claim('key:c1600000-0000-4000-8000-000000000a01', 'idem-0001', 'hash-a'), null, 'a fresh key is claimed (NULL)');
select lives_ok($$ select private.idempotency_complete('key:c1600000-0000-4000-8000-000000000a01', 'idem-0001', 201, '{"id":"synthetic-1"}'::jsonb) $$,
  'the open claim is completed with its answer');
select is(private.idempotency_claim('key:c1600000-0000-4000-8000-000000000a01', 'idem-0001', 'hash-a'),
  '{"status": 201, "response": {"id": "synthetic-1"}, "replayed": true}'::jsonb, 'the same key and hash answer the stored status and body');

-- 2. Mismatch and principals -------------------------------------------------------------------------------------------------------------------
select throws_ok($$ select private.idempotency_claim('key:c1600000-0000-4000-8000-000000000a01', 'idem-0001', 'hash-b') $$,
  'P0001', 'IDEMPOTENCY_MISMATCH', 'the same key with another request hash is IDEMPOTENCY_MISMATCH');
select is(private.idempotency_claim('key:c1600000-0000-4000-8000-000000000a02', 'idem-0001', 'hash-b'), null,
  'another principal''s same key is its own (fresh claim)');

-- 3. Open claims and stored answers ------------------------------------------------------------------------------------------------------------
select throws_ok($$ select private.idempotency_claim('key:c1600000-0000-4000-8000-000000000a02', 'idem-0001', 'hash-b') $$,
  'P0001', 'IDEMPOTENCY_MISMATCH', 'a claim with no answer yet is IDEMPOTENCY_MISMATCH (never a second fresh claim)');
select throws_ok($$ select private.idempotency_complete('key:c1600000-0000-4000-8000-000000000a01', 'idem-0001', 500, '{}'::jsonb) $$,
  'P0001', 'IDEMPOTENCY_MISMATCH', 'a stored answer is never overwritten');
select is((select status || ':' || response::text from private.idempotency_keys
            where principal = 'key:c1600000-0000-4000-8000-000000000a01' and key = 'idem-0001'), '201:{"id": "synthetic-1"}',
  'the stored answer is unchanged');
select throws_ok($$ select private.idempotency_complete('key:c1600000-0000-4000-8000-000000000a01', 'idem-none', 200, '{}'::jsonb) $$,
  'P0001', 'IDEMPOTENCY_MISMATCH', 'completing a key that was never claimed is refused');

-- 4. Input, expiry and retention ---------------------------------------------------------------------------------------------------------------
select throws_ok($$ select private.idempotency_claim('key:x', '', 'hash') $$, 'P0001', 'INPUT_INVALID', 'an empty key is refused');
select throws_ok($$ select private.idempotency_claim('key:x', 'has space', 'hash') $$, 'P0001', 'INPUT_INVALID', 'a key with a space is refused');
select throws_ok($$ select private.idempotency_claim('key:x', repeat('k', 256), 'hash') $$, 'P0001', 'INPUT_INVALID', 'a key over 255 characters is refused');
select throws_ok($$ select private.idempotency_claim('key:x', 'idem-0002', null) $$, 'P0001', 'INPUT_INVALID', 'a missing request hash is refused');
select throws_ok($$ select private.idempotency_complete('key:c1600000-0000-4000-8000-000000000a02', 'idem-0001', 99, '{}'::jsonb) $$,
  'P0001', 'INPUT_INVALID', 'a status outside 100..599 is refused');

insert into private.idempotency_keys (principal, key, request_hash, response, status, created_at)
values ('key:c1600000-0000-4000-8000-000000000a03', 'idem-old', 'hash-old', '{"old": true}', 200, now() - interval '25 hours'),
       ('key:c1600000-0000-4000-8000-000000000a03', 'idem-old-2', 'hash-old', '{"old": true}', 200, now() - interval '25 hours');
select is(private.idempotency_claim('key:c1600000-0000-4000-8000-000000000a03', 'idem-old', 'hash-new'), null,
  'a key older than 24 h is free again (fresh claim, another body accepted)');
-- V2-13 (000172): the retention rule idempotency_keys_24h replaces the ops.cleanup() step; approved here for this transaction.
insert into ops.retention_runs (id, rule_key, mode, source, run_day, as_of, status, finished_at)
values ('c1600000-0000-4000-8000-0000000009f1', 'idempotency_keys_24h', 'dry_run', 'manual', current_date, now(), 'done', now());
update private.retention_rules set mode = 'live', approved_run_id = 'c1600000-0000-4000-8000-0000000009f1',
       approved_by = gen_random_uuid(), approved_at = now() where key in ('idempotency_keys_24h');
select set_config('c160.cleanup', jsonb_build_object('idempotency_keys', (private.retention_execute('idempotency_keys_24h', 'live', now(), 1000) ->> 'rows')::int)::text, true);
select ok(
  (current_setting('c160.cleanup')::jsonb ->> 'idempotency_keys')::int = 1
    and not exists (select 1 from private.idempotency_keys where key = 'idem-old-2')
    and exists (select 1 from private.idempotency_keys where key = 'idem-0001' and principal = 'key:c1600000-0000-4000-8000-000000000a01'),
  'the idempotency_keys_24h retention rule purges keys older than 24 h and keeps the current ones'
);

-- 5. Privileges --------------------------------------------------------------------------------------------------------------------------------
select is_empty(
  $$ select r || ':' || p
       from unnest(array['anon', 'authenticated', 'service_role']) r,
            unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
      where has_table_privilege(r, 'private.idempotency_keys', p) $$,
  'no API role holds any privilege on private.idempotency_keys'
);
select is_empty(
  $$ select r || ':' || f
       from unnest(array['anon', 'authenticated', 'service_role']) r,
            unnest(array['private.idempotency_claim(text,text,text)', 'private.idempotency_complete(text,text,integer,jsonb)']) f
      where has_function_privilege(r, f, 'EXECUTE') $$,
  'no API role can execute the idempotency helpers'
);
set local role authenticated;
select throws_ok($$ select private.idempotency_claim('key:x', 'idem-0003', 'hash') $$, '42501', null,
  'a signed-in caller cannot reach the claim helper');
reset role;

select * from finish();
rollback;
