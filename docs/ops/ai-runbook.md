# AI Scribe runbook (V2-12B)

Scope: the one LLM feature of v2.0, the AI Scribe (trial Preview only, PO-21), on Vertex AI `asia-south1` through `lib/integrations/ai/gateway.ts`.
Sources: AI_STRATEGY §3.2, §4.6, §4.7, §7, §8 (AI-P4); 12B-PLAN D-2, D-4, C-1. No step here needs or shows PHI.

## 1. The two switches

The scribe answers only when BOTH are on (and the clinic is entitled, opted in, and the patient has not objected):

| Switch | Where | Off means |
|---|---|---|
| Deploy switch `AI_ENABLED` | Vercel env (staging / production) | `/api/ready` reports `providers.ai: "disabled"`; no consult shows the entry point; the action answers "switched off" without a database call. A production build with `AI_ENABLED=true` and an incomplete Vertex configuration fails to build. |
| Platform switch `platform_settings.ai_features -> 'ai.scribe'` | Database (single row) | `/api/ready` reports `"killed"`; the entry point disappears on the next page load; an open panel's next draft answers "AI drafting is switched off right now"; a draft already in flight is discarded at the step-9 re-check. |

v2.0 ships with both off (D-4, migration 000166).

### Kill now (no deploy)

Run in the Supabase SQL editor of the project (owner session):

```sql
update public.platform_settings set ai_features = ai_features || '{"ai.scribe": false}'::jsonb where id;
select ai_features -> 'ai.scribe' from public.platform_settings where id;  -- false
```

Then check `GET /api/ready` → `providers.ai` is `killed`. Record the time and reason in `docs/v2/VERIFICATION_LOG.md`.

### Switch on (PO action 12B-P4, only after the L3 report is reviewed)

1. The L3 report of `ai-eval.yml` (Actions → AI L3 eval → Run workflow, type `live-eval` into **confirm**; it makes paid AI
   calls) passes every AI §7 threshold and an isolated reviewer has checked it (release rule).
2. Vercel production: `AI_ENABLED=true`, `AI_PROVIDER=vertex`, `GOOGLE_VERTEX_PROJECT=<production AI project>`, `GOOGLE_VERTEX_LOCATION=asia-south1`,
   `AI_MODEL_ID=<the exact model the L3 report ran>`, `GOOGLE_VERTEX_CREDENTIALS=<base64 key JSON>` (Sensitive). Redeploy.
3. SQL: `update public.platform_settings set ai_features = ai_features || '{"ai.scribe": true}'::jsonb where id;`
4. `GET /api/ready` → `providers.ai: "configured"`.

## 2. Outage behaviour (AI §3.2 "On outage")

No failover in v2.0. When Vertex is slow or down the gateway aborts at the reserved timeout (20 s), records the call (`ai_calls.status` `timeout`
or `provider_error`), releases the quota reservation and the panel says "AI drafting is unavailable right now. Your notes are unchanged." The
doctor types as usual. Nothing to do unless it lasts: then kill (section 1) so doctors stop waiting 20 s per try.

Drills (12B-04, e2e `tests/e2e/consult/scribe-drills.spec.ts`, run in every PR on desktop-chrome against the loopback stub):
- platform switch flipped mid-session → the next draft shows the switched-off message, no provider request;
- provider hanging → "unavailable" after the timeout, notes untouched, no live reservation left;
- provider answering garbage → "Could not draft, your notes are unchanged."

Staging drill (AI-P4, PO action): with staging on the eval project, kill by SQL, try a draft, restore; record in VERIFICATION_LOG.

## 3. Key rotation (D-2)

1. GCP console → IAM → Service accounts → the scribe account (role `roles/aiplatform.user` only) → Keys → Add key (JSON).
2. `base64 -w0 key.json`, paste into Vercel `GOOGLE_VERTEX_CREDENTIALS` (Sensitive) for the environment; redeploy. Delete the local file.
3. Check a draft works (or `/api/ready` is `configured`), then delete the old key in GCP.
Never put a key in `.env`, the repo, a ticket or a chat. A leaked key: delete it in GCP first, then rotate.

## 4. Budget alert response

The GCP budget alert (PO action 12B-P1) emails the PO. Then:
1. Weekly view (SQL editor): `select * from ops.ai_weekly order by week desc, calls desc limit 50;` (calls, acceptance, edits, fabrication drops,
   PII blocks, p95 latency and cost by clinic; no text).
2. A single clinic far above the others: check its rate-limit hits and quota (`ai_usage_monthly`); its quota is the hard ceiling (1,500 drafts per
   trial). The Vertex project quota (requests and tokens per minute) is the platform ceiling.
3. Unexplained spend: kill (section 1), then investigate with the PO.

## 5. Housekeeping

`ops.ai_housekeeping()` (pg_cron `ai-housekeeping`, every 10 minutes) deletes quota reservations expired over a minute ago (they stopped counting at
expiry) and rolls `ai_calls` rows older than 90 days into `ops.ai_usage_platform_monthly` (no tenant or user id). It is in `ops.ensure_schedules()`
(restore runbook). Retention rules for archive and purge are V2-13.
