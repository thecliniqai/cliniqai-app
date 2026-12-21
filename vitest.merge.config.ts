import { defineConfig } from "vitest/config";
import { alias, coverage, testExclude, testInclude } from "./vitest.shared";

// CI speed-up R2 (PO 2026-12-11): the `test` gate job runs
// `vitest --config vitest.merge.config.ts --merge-reports .vitest-reports --reporter=json ... --coverage.enabled`
// over the three shard blobs. Merging runs no test, so this config has no stack loader, globalSetup or setup files;
// the file globs, coverage settings and aliases are the lane's own (vitest.shared.ts).
export default defineConfig({
  envDir: false,
  test: {
    include: testInclude,
    exclude: testExclude,
    coverage,
  },
  resolve: { alias },
});
