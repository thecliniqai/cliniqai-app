### k6 load test (local e2e server, PO-13 scale)

5 clinics x 3 users (receptionist, doctor, nurse), 600 s. p95 targets: TEST_STRATEGY §8 item 8.

| Journey | Requests | p95 (ms) | Threshold (ms) | Status |
|---|---|---|---|---|
| board | 272 | 345 | < 1500 | ok |
| heartbeat | 750 | 387 | < 1500 | ok |
| check_in | 40 | 250 | < 1500 | ok |
| consult_save | 96 | 234 | < 1500 | ok |
| rx_add | 34 | 156 | < 1500 | ok |
| payment | 28 | 251 | < 1500 | ok |

Failed requests: 0.00 % (< 1 %). Checks: 100.00 % (> 99 %). Exhausted pools: 0.
