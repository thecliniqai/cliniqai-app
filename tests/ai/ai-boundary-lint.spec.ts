/**
 * V2-12B 12B-01 threat register "Gate skipped via another import path (E)": the ESLint boundary gates that make lib/integrations/ai/gateway.ts
 * the only path to a provider. Runs ESLint itself (inline configuration off, like tests/security/p1-34-lint-gates.spec.ts) on source text at
 * the paths a real module would have:
 *   - the AI SDK (`ai`, `@ai-sdk/*`, static or dynamic) is refused anywhere in app code outside lib/integrations/ai/**, allowed inside;
 *   - the fake provider (`lib/integrations/ai/fake.ts`) is refused in app code, including inside lib/integrations/ai/ (D-5); tests may.
 */
import path from "node:path";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
let eslint: ESLint;

beforeAll(() => {
  eslint = new ESLint({ cwd: ROOT, ignore: false, allowInlineConfig: false });
}, 60_000);

async function boundaryErrors(relPath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, relPath) });
  return result.messages
    .filter((m) => m.severity === 2 && (m.ruleId === "@typescript-eslint/no-restricted-imports" || m.ruleId === "no-restricted-syntax"))
    .map((m) => m.message);
}

const SDK_STATIC = 'import { generateText } from "ai";\nexport const f = generateText;\n';
const VERTEX_STATIC = 'import { createVertex } from "@ai-sdk/google-vertex";\nexport const f = createVertex;\n';
const SDK_DYNAMIC = 'export async function f() {\n  return import("@ai-sdk/google-vertex");\n}\n';
const FAKE_ALIAS = 'import { createFakeProvider } from "@/lib/integrations/ai/fake";\nexport const f = createFakeProvider;\n';
const FAKE_RELATIVE = 'import { createFakeProvider } from "./fake";\nexport const f = createFakeProvider;\n';

describe("AI boundary lint gates (12B-01)", () => {
  it.each([
    ["features/consultation/probe.ts", SDK_STATIC],
    ["app/(dashboard)/consultation/probe.ts", VERTEX_STATIC],
    ["lib/ai-probe/probe.ts", SDK_DYNAMIC],
    ["components/consultation/probe.tsx", VERTEX_STATIC],
  ])("refuses the AI SDK in %s", async (file, code) => {
    const errors = await boundaryErrors(file, code);
    expect(errors.some((m) => m.includes("lib/integrations/ai/gateway.ts"))).toBe(true);
  }, 60_000);

  it.each([
    ["features/ai/probe.ts", FAKE_ALIAS],
    ["lib/integrations/ai/probe.ts", FAKE_RELATIVE],
    ["lib/integrations/ai/gateway-probe.ts", FAKE_ALIAS],
  ])("refuses the fake provider in %s", async (file, code) => {
    const errors = await boundaryErrors(file, code);
    expect(errors.some((m) => m.includes("test seam"))).toBe(true);
  }, 60_000);

  it("control: lib/integrations/ai/** may import the AI SDK (the gate is not blanket)", async () => {
    expect(await boundaryErrors("lib/integrations/ai/probe.ts", SDK_STATIC)).toEqual([]);
    expect(await boundaryErrors("lib/integrations/ai/probe.ts", VERTEX_STATIC)).toEqual([]);
  }, 60_000);

  it("control: tests may import the fake provider", async () => {
    expect(await boundaryErrors("tests/ai/probe.spec.ts", FAKE_ALIAS)).toEqual([]);
  }, 60_000);
});
