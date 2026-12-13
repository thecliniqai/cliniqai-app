### Lighthouse CI (Today and Consult blocking)

@lhci/cli 0.15.1 / lighthouse 12.6.1. Lighthouse mobile defaults (simulated slow 4G, 4x CPU), 3 runs per route, medians; BASELINE run: every route report-only. Targets (warn, every route): PWA_STRATEGY §3.9, LCP ≤ 2500 ms, TBT ≤ 300 ms, CLS ≤ 0.1, ≤ 2 font files.


| Route | Role | Blocking | Perf | A11y | LCP (ms) | TBT (ms) | CLS | Script (kB) | Fonts | Over budget | Warnings |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `/login` | signed out | no | 92 | 100 | 2596 | 267 | 0.021 | 306.3 | 2 | none | largest-contentful-paint: 2595.6788000000006 > 2500 |
| `/today` | owner | no | 41 | 100 | 5726 | 822 | 0.365 | 490.3 | 2 | none | largest-contentful-paint: 5725.592799999997 > 2500; total-blocking-time: 822 > 300; cumulative-layout-shift: 0.3645749580301047 > 0.1 |
| `/patients` | owner | no | 85 | 100 | 2272 | 512 | 0 | 471.2 | 2 | none | total-blocking-time: 511.5 > 300 |
| `/consultation/[id]` | doctor | no | 68 | 100 | 4714 | 951 | 0 | 551.1 | 2 | none | largest-contentful-paint: 4714.039999999999 > 2500; total-blocking-time: 950.6386999999991 > 300 |

- Chrome runs with --host-resolver-rules mapping every non-loopback host to NOTFOUND: Turnstile on /login loads nothing.
- Signed-in routes run in a Chrome holding the role's session in its cookie jar (page, workers and service worker send it); every report is scrubbed of session values before upload.
