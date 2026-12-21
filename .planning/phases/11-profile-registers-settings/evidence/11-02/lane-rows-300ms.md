Latency lane: 300 ms added to every Supabase call, 5 samples after one warm-up (desktop-chrome).
Calls and depth block on a rise over the row's ceiling; milliseconds are medians, reported only. The Realtime socket is not delayed (HTTP only).

| Row | Budget | Calls (median / max) | Depth (median / max) | ms (median / max) | Target ms | Verdict | Skeleton ms | RSC | Owner | Server calls by path (last sample) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| full.D.patient | B-3 | 4 / 4 | 3 / 3 | 569 / 641 | 1500 | within target | n/a | 0 | 09E-06 | POST /rest/v1/rpc/patient_profile x1; POST /rest/v1/rpc/session_bootstrap x1; HEAD /rest/v1/in_app_notifications x1; GET /rest/v1/in_app_notifications x1 |
| full.R.patient | B-3 | 4 / 4 | 3 / 3 | 567 / 714 | 1500 | within target | n/a | 0 | 09E-06 | POST /rest/v1/rpc/patient_profile x1; POST /rest/v1/rpc/session_bootstrap x1; HEAD /rest/v1/in_app_notifications x1; GET /rest/v1/in_app_notifications x1 |
| full.R.patient-visits | B-3 | 5 / 5 | 3 / 3 | 822 / 896 | 1500 | within target | n/a | 0 | 11-02 | POST /rest/v1/rpc/patient_profile x1; POST /rest/v1/rpc/patient_history_page x1; POST /rest/v1/rpc/session_bootstrap x1; HEAD /rest/v1/in_app_notifications x1; GET /rest/v1/in_app_notifications x1 |
| full.R.patients | B-3 | 4 / 4 | 3 / 3 | 724 / 1006 | 1500 | within target | n/a | 0 | 09E-06 | POST /rest/v1/rpc/patients_page x1; POST /rest/v1/rpc/session_bootstrap x1; HEAD /rest/v1/in_app_notifications x1; GET /rest/v1/in_app_notifications x1 |
| in-app.D.patient | B-1 | 1 / 1 | 1 / 1 | 393 / 445 | 1000 | within target | n/a | 1 | 09E-06 | POST /rest/v1/rpc/patient_profile x1 |
| in-app.R.patient | B-1 | 1 / 1 | 1 / 1 | 398 / 418 | 1000 | within target | n/a | 1 | 11-02 | POST /rest/v1/rpc/patient_profile x1 |
| in-app.R.patient-visits | B-1 | 1 / 1 | 1 / 1 | 419 / 483 | 1000 | within target | 75 | 1 | 11-02 | POST /rest/v1/rpc/patient_history_page x1 |
| in-app.R.patients | B-1 | 1 / 1 | 1 / 1 | 408 / 435 | 1000 | within target | 40 | 1 | 09E-06 | POST /rest/v1/rpc/patients_page x1 |
| in-app.R.patients-next | B-1 | 1 / 1 | 1 / 1 | 398 / 404 | 1000 | within target | n/a | 1 | 11-01 | POST /rest/v1/rpc/patients_page x1 |
| search.R.patients | B-5 | 1 / 1 | 1 / 1 | 563 / 569 | 700 | within target | n/a | 1 | 11-01 | POST /rest/v1/rpc/patients_page x1 |
| type.R.patient-register | B-5 | 1 / 1 | 1 / 1 | 550 / 573 | 700 | within target | n/a | 0 | measured, not changed | POST /rest/v1/rpc/search_patients x1 |
| type.R.patient-today | B-5 | 1 / 1 | 1 / 1 | 554 / 563 | 700 | within target | n/a | 0 | measured, not changed | POST /rest/v1/rpc/search_patients x1 |
