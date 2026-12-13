### Lighthouse CI (Today and Consult blocking)

@lhci/cli 0.15.1 / lighthouse 12.6.1. Lighthouse mobile defaults (simulated slow 4G, 4x CPU), 3 runs per route, medians; BASELINE run: every route report-only. Targets (warn, every route): PWA_STRATEGY §3.9, LCP ≤ 2500 ms, TBT ≤ 300 ms, CLS ≤ 0.1, ≤ 2 font files.


| Route | Role | Blocking | Perf | A11y | LCP (ms) | TBT (ms) | CLS | Script (kB) | Fonts | Over budget | Warnings |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `/login` | signed out | no | 86 | 100 | 3482 | 286 | 0.021 | 306.3 | 2 | none | largest-contentful-paint: 3482.28585 > 2500 |
| `/today` | owner | no | 32 | 100 | 5837 | 2269 | 0.365 | 490.3 | 2 | none | largest-contentful-paint: 5836.60065 > 2500; total-blocking-time: 2268.77315 > 300; cumulative-layout-shift: 0.3645749580301047 > 0.1 |
| `/patients` | owner | no | 76 | 100 | 2416 | 1142 | 0 | 471.2 | 2 | none | total-blocking-time: 1142.18325 > 300 |
| `/consultation/[id]` | doctor | no | 72 | 100 | 3631 | 745 | 0 | 551.1 | 2 | none | largest-contentful-paint: 3630.5598999999997 > 2500; total-blocking-time: 744.5000000000009 > 300 |

- Chrome runs with --host-resolver-rules mapping every non-loopback host to NOTFOUND: Turnstile on /login loads nothing.
- Signed-in routes run in a Chrome holding the role's session in its cookie jar (page, workers and service worker send it); every report is scrubbed of session values before upload.
