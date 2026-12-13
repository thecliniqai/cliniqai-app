# Runbook: external uptime monitoring

V2-15 plan 15-03, decision D-6. Roadmap section 17.1 "external uptime monitors". Run by the PO on a free monitoring
account (UptimeRobot or Better Stack free tier), with MFA on that account.

## 1. Monitors

| Monitor | URL | Method | Interval | Expect | Alert after |
|---|---|---|---|---|---|
| Liveness | `https://<production-domain>/api/health` | GET | 5 min | HTTP 200 | 2 failures |
| Readiness | `https://<production-domain>/api/ready` | GET | 5 min | HTTP 200 and body contains `"status":"ready"` | 2 failures |
| Login page | `https://<production-domain>/login` | GET | 5 min | HTTP 200 | 2 failures |

`/api/ready` is rate-limited (15-03): 30 calls a minute per client address (the shared Postgres limiter, policy
`public.token_ip`, in its own `ready:` key space); over it the answer is HTTP 429 with `Retry-After`. One monitor at
5 minutes is about 0.2 calls a minute per checking address, far below the limit; keep it to one readiness monitor and do
not add a second readiness monitor at 1-minute intervals behind the same address. A 429 is an alert on the monitor, not
an outage: check that no extra monitor or script polls the endpoint.

The body reports `status` (`ready` with HTTP 200, `not_ready` with HTTP 503: the database did not answer or the schema is
behind) and provider states without secrets: `providers.email` and `providers.messaging` (`configured` / `disabled`),
`providers.ai` (`configured` / `killed` / `disabled`; AI is required only if the scribe is switched on at UAT start) and
`providers.billing`, the Razorpay key MODE only (`live` / `test` / `off`, from the key id prefix). In production it must
read `live` after `docs/runbooks/razorpay-live.md` section 1; `off` or `test` is reviewed the same day.

## 2. Alert channel

E-mail to the PO's daily mailbox (not the same account that hosts the app), plus the monitor's mobile push. Add a second
contact if the PO has one. Keyword monitors must not carry tokens in the URL; no basic-auth in URLs.

## 3. Status note

No public status page during UAT; the PO tells testers by WhatsApp or e-mail (templates in `docs/runbooks/uat.md`).

## 4. Verify

1. Pause the app's readiness (or point a throwaway monitor at a bad path) and confirm the alert arrives, then restore.
2. Leave monitors for 24 hours; the monitor's uptime shows 100 % or the outages are explained.

3. Save one readiness body (`curl -s https://<production-domain>/api/ready > ~/ready.json`) and check it with
   `node scripts/prod/verify-email.mjs --ready-file ~/ready.json --hook-status <code> --message-id <id>` (email,
   `docs/runbooks/email-production.md`) and `node scripts/prod/verify-webhook-delivery.mjs <rows> --ready-file ~/ready.json`
   (billing key mode `live`, `docs/runbooks/razorpay-live.md`). Both read the saved file only.

```
monitors created: health/ready/login yes/no
readiness body: status ready, providers.billing live, providers.email configured (yes/no)
test alert received: yes/no, minutes
24 h uptime figure: <percent>
```

## 5. Limits to remember

Free monitors check from outside India; a regional problem may not be seen. The Free Supabase project may pause after
inactivity: the FT-03 heartbeat exists to prevent that (`docs/runbooks/alerts.md`).
