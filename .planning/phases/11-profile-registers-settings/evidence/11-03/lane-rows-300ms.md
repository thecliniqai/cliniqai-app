Latency lane: 300 ms added to every Supabase call, 5 samples after one warm-up (desktop-chrome).
Calls and depth block on a rise over the row's ceiling; milliseconds are medians, reported only. The Realtime socket is not delayed (HTTP only).

| Row | Budget | Calls (median / max) | Depth (median / max) | ms (median / max) | Target ms | Verdict | Skeleton ms | RSC | Owner | Server calls by path (last sample) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| full.O.settings-clinic | B-3 | 6 / 6 | 4 / 4 | 816 / 1001 | 1500 | within target | n/a | 0 | 09E-06 | GET /rest/v1/tenants x1; GET /rest/v1/memberships x1; POST /rest/v1/rpc/session_bootstrap x1; HEAD /rest/v1/in_app_notifications x1; GET /rest/v1/in_app_notifications x1; GET /rest/v1/schedule_blocks x1 |
| full.O.team | B-3 | 4 / 4 | 3 / 3 | 917 / 1141 | 1500 | within target | n/a | 0 | 11-03 | POST /rest/v1/rpc/team_page x1; POST /rest/v1/rpc/session_bootstrap x1; HEAD /rest/v1/in_app_notifications x1; GET /rest/v1/in_app_notifications x1 |
| in-app.O.settings-clinic | B-1 | 3 / 3 | 2 / 2 | 438 / 471 | 1000 | within target | 46 | 1 | 09E-06 | GET /rest/v1/memberships x1; GET /rest/v1/tenants x1; GET /rest/v1/schedule_blocks x1 |
| in-app.O.team | B-1 | 1 / 1 | 1 / 1 | 418 / 638 | 1000 | within target | 79 | 1 | 11-03 | POST /rest/v1/rpc/team_page x1 |
| save.O.suspend | B-7 | 5 / 5 | 4 / 4 | 1068 / 1168 | 500 | over target | n/a | 0 | 11-03 | GET /rest/v1/memberships x1; POST /rest/v1/rpc/my_tenant_access x1; POST /rest/v1/rpc/session_is_live x1; POST /rest/v1/rpc/suspend_member x1; POST /rest/v1/rpc/session_bootstrap x1 |
