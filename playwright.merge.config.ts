import { defineConfig } from "@playwright/test";

// CI speed-up R1 (PO 2026-12-11): the `e2e` gate job merges the six shard blob reports with
// `npx playwright merge-reports --config playwright.merge.config.ts <dir>`. A merge config takes only `testDir` and the
// reporters, and it must not load playwright.config.ts (that needs a running local stack; the gate job has none). The
// reporters write what the unsharded lane wrote (playwright.config.ts): playwright-report/results.json (read by
// scripts/ci/playwright-summary.mjs) and the HTML report.
export default defineConfig({
  testDir: "./tests/e2e",
  reporter: [
    ["list"],
    ["json", { outputFile: "playwright-report/results.json" }],
    ["html", { outputFolder: "playwright-report/html", open: "never" }],
  ],
});
