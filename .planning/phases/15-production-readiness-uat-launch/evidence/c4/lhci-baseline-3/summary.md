### Lighthouse CI (Today and Consult blocking)

@lhci/cli 0.15.1 / lighthouse 12.6.1. Lighthouse mobile defaults (simulated slow 4G, 4x CPU), 3 runs per route, medians; BASELINE run: every route report-only. Targets (warn, every route): PWA_STRATEGY §3.9, LCP ≤ 2500 ms, TBT ≤ 300 ms, CLS ≤ 0.1, ≤ 2 font files.


| Route | Role | Blocking | Perf | A11y | LCP (ms) | TBT (ms) | CLS | Script (kB) | Fonts | Over budget | Warnings |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `/login` | signed out | no | 83 | 100 | 3073 | 428 | 0.021 | 306.3 | 2 | none | largest-contentful-paint: 3073.3134999999997 > 2500; total-blocking-time: 427.5 > 300 |
| `/today` | owner | no | 40 | 100 | 5928 | 1093 | 0.365 | 490.3 | 2 | none | largest-contentful-paint: 5928.25 > 2500; total-blocking-time: 1093.499999999999 > 300; cumulative-layout-shift: 0.3645749580301047 > 0.1 |
| `/patients` | owner | no | 74 | 100 | 2302 | 1187 | 0 | 471.2 | 2 | none | total-blocking-time: 1187.0877 > 300 |
| `/consultation/[id]` | doctor | no | 65 | 100 | 3999 | 1447 | 0 | 551.1 | 2 | none | largest-contentful-paint: 3999.393000000001 > 2500; total-blocking-time: 1447.389499999999 > 300 |

- Chrome runs with --host-resolver-rules mapping every non-loopback host to NOTFOUND: Turnstile on /login loads nothing.
- Signed-in routes run in a Chrome holding the role's session in its cookie jar (page, workers and service worker send it); every report is scrubbed of session values before upload.
