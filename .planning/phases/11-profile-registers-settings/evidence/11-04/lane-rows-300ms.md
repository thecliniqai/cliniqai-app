Latency lane: 300 ms added to every Supabase call, 5 samples after one warm-up (desktop-chrome).
Calls and depth block on a rise over the row's ceiling; milliseconds are medians, reported only. The Realtime socket is not delayed (HTTP only).

| Row | Budget | Calls (median / max) | Depth (median / max) | ms (median / max) | Target ms | Verdict | Skeleton ms | RSC | Owner | Server calls by path (last sample) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| full.O.profile-security | B-3 | 4 / 4 | 3 / 3 | 587 / 851 | 1500 | within target | n/a | 0 | 11-04 | POST /rest/v1/rpc/my_account_security x1; POST /rest/v1/rpc/session_bootstrap x1; HEAD /rest/v1/in_app_notifications x1; GET /rest/v1/in_app_notifications x1 |
| in-app.O.profile-security | B-1 | 1 / 1 | 1 / 1 | 371 / 401 | 1000 | within target | 44 | 1 | 11-04 | POST /rest/v1/rpc/my_account_security x1 |
| in-app.O.team | B-1 | 1 / 1 | 1 / 1 | 369 / 388 | 1000 | within target | 39 | 1 | 11-03 | POST /rest/v1/rpc/team_page x1 |
| in-app.R.patient | B-1 | 1 / 1 | 1 / 1 | 401 / 409 | 1000 | within target | n/a | 1 | 11-02 | POST /rest/v1/rpc/patient_profile x1 |
