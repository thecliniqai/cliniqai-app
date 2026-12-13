### Lighthouse CI (Today and Consult blocking)

@lhci/cli 0.15.1 / lighthouse 12.6.1. Lighthouse mobile defaults (simulated slow 4G, 4x CPU), 3 runs per route, medians; Today and Consult blocking (error), Login and Patients report-only (warn). Targets (warn, every route): PWA_STRATEGY §3.9, LCP ≤ 2500 ms, TBT ≤ 300 ms, CLS ≤ 0.1, ≤ 2 font files.

- Budgets today (error): largest-contentful-paint ≤ 6550, total-blocking-time ≤ 2840, cumulative-layout-shift ≤ 0.39, resource-summary:script:size ≤ 527360, resource-summary:font:count ≤ 2
- Budgets consult (error): largest-contentful-paint ≤ 5200, total-blocking-time ≤ 1810, cumulative-layout-shift ≤ 0.1, resource-summary:script:size ≤ 592896, resource-summary:font:count ≤ 2

| Route | Role | Blocking | Perf | A11y | LCP (ms) | TBT (ms) | CLS | Script (kB) | Fonts | Over budget | Warnings |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `/login` | signed out | no | 73 | 100 | 2757 | 1060 | 0.021 | 306.3 | 2 | none | largest-contentful-paint: 2757.1832999999997 > 2500; total-blocking-time: 1059.5 > 300 |
| `/today` | owner | yes | 36 | 100 | 5911 | 1351 | 0.365 | 490.3 | 2 | none | none |
| `/patients` | owner | no | 70 | 100 | 2159 | 1298 | 0 | 471.2 | 2 | none | total-blocking-time: 1298.44695 > 300 |
| `/consultation/[id]` | doctor | yes | 57 | 100 | 4191 | 1200 | 0 | 551.1 | 2 | none | none |

- Chrome runs with --host-resolver-rules mapping every non-loopback host to NOTFOUND: Turnstile on /login loads nothing.
- Signed-in routes run in a Chrome holding the role's session in its cookie jar (page, workers and service worker send it); every report is scrubbed of session values before upload.
