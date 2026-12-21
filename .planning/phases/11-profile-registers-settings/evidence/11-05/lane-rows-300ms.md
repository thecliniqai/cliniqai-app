Latency lane: 300 ms added to every Supabase call, 5 samples after one warm-up (desktop-chrome).
Calls and depth block on a rise over the row's ceiling; milliseconds are medians, reported only. The Realtime socket is not delayed (HTTP only).

| Row | Budget | Calls (median / max) | Depth (median / max) | ms (median / max) | Target ms | Verdict | Skeleton ms | RSC | Owner | Server calls by path (last sample) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| full.P.share-link | B-3 | 5 / 5 | 5 / 5 | 1410 / 1450 | 1500 | within target | n/a | 0 | 11-05 | POST /rest/v1/rpc/resolve_share_token x1; POST /rest/v1/rpc/share_token_object x1; POST /rest/v1/rpc/tenant_access_for_system x1; POST /storage/v1/object/sign/clinic-records/tenants/:id/patients/:id/labs/:id.png x1 | browser: GET /storage/v1/object/sign/clinic-records/tenants/:id/patients/:id/labs/:id.png x1 |
| in-app.R.patients | B-1 | 1 / 1 | 1 / 1 | 382 / 407 | 1000 | within target | 35 | 1 | 09E-06 | POST /rest/v1/rpc/patients_page x1 |
