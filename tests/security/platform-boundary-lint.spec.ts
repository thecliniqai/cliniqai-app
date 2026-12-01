/**
 * V2-13c 13C-01 (D-1, SUB §9.1; T-13C-08): `features/platform/**` is importable only from `app/(platform)/**` (and itself).
 * Runs ESLint on lint-fixtures/platform-boundary/ at virtual paths (inline configuration OFF, as the census does): every
 * spelling fails outside the zone and passes inside it; then the real tree has no `clinicos/no-platform-import` message.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ESLint } from "eslint";

const ROOT = path.resolve(__dirname, "../..");
const FIXTURES = path.join(ROOT, "lint-fixtures/platform-boundary");
const RULE = "clinicos/no-platform-import";

let eslint: ESLint;
beforeAll(() => {
  eslint = new ESLint({ cwd: ROOT, ignore: false, allowInlineConfig: false });
});

async function linesAt(fixture: string, relPath: string): Promise<number[]> {
  const code = fs.readFileSync(path.join(FIXTURES, fixture), "utf8");
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, relPath) });
  return result!.messages.filter((m) => m.ruleId === RULE).map((m) => m.line);
}

describe("platform boundary (features/platform only from app/(platform))", () => {
  it.each([
    "app/(dashboard)/x/page.tsx",
    "features/billing/x.ts",
    "lib/x.ts",
    "components/x.tsx",
    "app/api/x/route.ts",
    "app/billing/locked/page.tsx",
  ])("every import spelling fails at %s", async (rel) => {
    expect(await linesAt("imports.ts", rel)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  }, 60_000);

  it.each(["app/(platform)/platform/x/page.tsx", "app/(platform)/platform/(portal)/tenants/page.tsx", "features/platform/x.ts"])(
    "the zone itself passes: %s",
    async (rel) => {
      expect(await linesAt("imports.ts", rel)).toEqual([]);
    },
    60_000,
  );

  it("relative paths into features/platform fail too", async () => {
    expect(await linesAt("relative.ts", "features/billing/x.ts")).toEqual([1, 2]);
    expect(await linesAt("relative.ts", "app/billing/x.ts")).toEqual([1, 2]);
    // From two levels down, the same spelling lands outside features/platform (app/features/platform): not a hit.
    expect(await linesAt("relative.ts", "app/(dashboard)/x/page.tsx")).toEqual([]);
  }, 60_000);

  it("tooling (tests, scripts) is exempt", async () => {
    expect(await linesAt("imports.ts", "tests/platform/x.spec.ts")).toEqual([]);
    expect(await linesAt("imports.ts", "scripts/platform/x.ts")).toEqual([]);
  }, 60_000);

  it("the real tree has no import of features/platform outside the zone", async () => {
    const results = await eslint.lintFiles(["app", "components", "features", "lib"]);
    const hits = results.flatMap((r) => r.messages.filter((m) => m.ruleId === RULE).map((m) => `${path.relative(ROOT, r.filePath)}:${m.line}`));
    expect(hits).toEqual([]);
  }, 300_000);
});
