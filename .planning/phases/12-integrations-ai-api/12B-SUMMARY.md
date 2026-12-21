# V2-12B AI gateway and AI Scribe (Preview): summary

**Outcome:** a doctor can ask for an AI draft of the consult notes and accept it section by section; nothing reaches the record without a click,
no known identifier reaches the provider, and every gate (deploy switch, platform flag, entitlement, owner opt-in, patient objection, sealed
record, quota, rate limits) is checked on the server before any call. The scribe ships **switched off** (`AI_ENABLED=false` in production and
the `ai.scribe` platform flag false in 000166); switching it on is PO action 12B-P4, after the live L3 eval (12B-P3).

- One gateway (`lib/integrations/ai/gateway.ts`) runs the eleven steps of AI_STRATEGY §4.1: permission, deploy switch, `ai_preflight`,
  INVOKER context (refuses an objected patient and a sealed record), `ai.user`/`ai.tenant` limits, `ai_reserve`, pseudonymisation, the
  Vertex `asia-south1` call (20 s abort, host-asserting fetch), zod + grounding post-checks, a second preflight, placeholder restore, and
  `ai_record_call` (commit or release plus the metadata row in one transaction).
- Pseudonymisation works on canonical text (NFKC, format characters removed, every script's digits to ASCII) and over-masks on purpose.
- Provenance is written by `save_consultation_draft(..., p_ai_provenance)` in the save's own transaction (`clinical_notes.ai_provenance`,
  audit `ai.draft.accepted` with ids and modes only).
- `ai_calls` holds metadata only (no text columns); cost is computed in SQL; `ops.ai_housekeeping()` (pg_cron, 10 min) ends stale reservations
  and rolls up 90-day usage.
- L1 greps, L2 gateway contract (MSW capture), and the L3 harness with 62 synthetic golden cases proven on a stub (planner rec C-1); the live L3
  report is a G5 precondition (12B-P3).

Branch `v2/phase-12b-ai-scribe`, PR #28 into `feature/v2`. Migrations 000165, 000166, 000169 (000167 and 000168 unused).

CI run: [46296106380](https://github.com/thecliniqai/cliniqai-app/actions/runs/46296106380) at `6cf33fc1`
Merge SHA: `6f65dc440db420493949b9b636ea3f53da86cdb5`

Evidence, CI run and counts: see `12B-VERIFICATION.md` (tool output only). Decisions E-1 to E-27, fails-without runs, review dispositions and CI
forward-fixes: `12B-NOTES.md`.

## What shipped

| Plan | Migration | Changes |
|---|---|---|
| 12B-01 | 000165 | AI SDK 7 + `@ai-sdk/google-vertex` 5 (exact pins; three unused `@ai-sdk/*` packages removed; 0 production audit findings); gateway, Vertex adapter, pseudonymise, post-checks, `ai_calls`, `ai_record_call`, `ops.ai_housekeeping`, `ops.ai_weekly`, `/api/ready` `ai_scribe_on`; env (`AI_PROVIDER`, `GOOGLE_VERTEX_*`, loopback-only `AI_VERTEX_BASE_URL`); ESLint boundary groups |
| 12B-02 | 000166 | Provenance on `save_consultation_draft`; `consult_screen` `ai_scribe` part; the flag off |
| 12B-03 | none | Scribe panel (per-section accept, six failure states), owner opt-in at `/settings/ai`, patient objection switch in the consult, AI terms and patient notice |
| 12B-04 | none | L3 scorer and harness (`scripts/ai/`), `ai-eval` workflow (Environment-gated), 62 golden cases, AI runbook |
| 12B-05a | 000169 | Review fixes (see below) |

### 12B-05a review fixes (000169)

- **Adversarial H-1:** separator, zero-width and other-script digit bypasses closed by canonical text and a tolerant digit joiner.
- **M-1 / M-2:** honorific suffixes, short and non-Latin names, the patient's street line and PIN are known identifiers. Residual: a Latin-stored
  name typed in Devanagari (FF-4).
- **M-3:** a refused provenance takes the accepted text back off the screen; "Keep theirs" clears provenance.
- **L-1:** cost in SQL, token, latency and drop caps; a claimed section needs its field; visit FKs are plain RESTRICT.

## Forward-fix items

- FF-1 `requireRecentAuth` on `setAiOptIn` once V2-11 merges.
- FF-2 V2-13 retention: `ai_calls` 90 d, `ai_usage_monthly` 13 months, deletion at archive.
- FF-3 V2-13c admin portal view over `ops.ai_weekly`.
- FF-4 Devanagari transliteration of Latin-stored names and coded chronic conditions for the context line.
- Test forward-fixes made here for earlier phases (time-of-day defects): 12A reminder and API v1 claim helpers (quiet hours), 12A
  `developer-secrets` axe settle, 09D `sensitive-actions-db` / `session-context-db` check-in visit booked at now, 09E `stale-write` cross-midnight
  branch.

## PO actions

`.planning/PO-ACTIONS.md` §9: 12B-P1 GCP projects (AI-17), 12B-P2 production key, 12B-P3 `ai-eval` Environment and live L3 run, 12B-P4 switch on
(after P3), 12B-P5 AI terms and patient notice texts.
