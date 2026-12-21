/**
 * AI-01 containment regression (V2-01 acceptance: "no `/api/ai/*` copilot route is reachable"; AI_STRATEGY.md
 * §4.6 "AI unavailable ... never mock output"; §8 AI-P0).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { resolveServiceContextMock, rpcMock } = vi.hoisted(() => ({
  resolveServiceContextMock: vi.fn(),
  rpcMock: vi.fn(),
}));

vi.mock("@/lib/auth/context", () => ({ resolveServiceContext: resolveServiceContextMock }));

import { generateScribeDraft } from "@/features/ai/scribe-action";

/**
 * The App Router's route and page modules, as the bundler resolves them (lazy: nothing is imported). A request
 * path is reachable only if one of these files matches it.
 */
const ROUTE_MODULES = Object.keys(import.meta.glob(["/app/**/route.{ts,tsx,js}", "/app/**/page.{ts,tsx,js}"]));

/** Convert an App Router file path into a matcher for request paths (groups, dynamic and catch-all segments). */
function routeMatcher(file: string): RegExp {
  const segments = file
    .replace(/^\/app/, "")
    .replace(/\/(route|page)\.(ts|tsx|js)$/, "")
    .split("/")
    .filter((seg) => seg && !/^\(.*\)$/.test(seg) && !seg.startsWith("@"));
  let pattern = "";
  for (const seg of segments) {
    if (/^\[\[\.\.\..+\]\]$/.test(seg)) pattern += "(?:/.*)?";
    else if (/^\[\.\.\..+\]$/.test(seg)) pattern += "/.+";
    else if (/^\[.+\]$/.test(seg)) pattern += "/[^/]+";
    else pattern += "/" + seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern || "/"}$`);
}

const CTX = {
  tenantId: "00000000-0000-0000-0000-000000000001",
  userId: "00000000-0000-0000-0000-000000000002",
  role: "doctor",
  actorType: "user",
  db: { rpc: rpcMock, from: () => { throw new Error("no table read expected"); } },
};
const VISIT = "00000000-0000-4000-8000-0000000000b1";

const RETIRED_MOCK_STRINGS = ["Acute Upper Respiratory Tract Infection", "Ramesh Sharma", "Azithromycin"];

describe("AI-01 containment", () => {
  describe("copilot routes are gone", () => {
    it("the route set is non-empty and still resolves a known API route (control)", () => {
      expect(ROUTE_MODULES.length).toBeGreaterThan(10);
      expect(ROUTE_MODULES.some((f) => routeMatcher(f).test("/api/health"))).toBe(true);
    });

    it.each(["/api/ai/operations-copilot", "/api/ai/clinical-copilot", "/api/ai/anything", "/api/ai"])(
      "no App Router module serves %s",
      (requestPath) => {
        const matches = ROUTE_MODULES.filter((f) => routeMatcher(f).test(requestPath));
        expect(matches).toEqual([]);
      }
    );

    it("control: a live route module imports through the same mechanism", async () => {
      const specifier = "@/app/api/health/route";
      const mod = await import(/* @vite-ignore */ specifier);
      expect(typeof mod.GET).toBe("function");
    });

    it.each(["@/app/api/ai/operations-copilot/route", "@/app/api/ai/clinical-copilot/route"])(
      "the former module %s cannot be imported",
      async (specifier) => {
        await expect(import(/* @vite-ignore */ specifier)).rejects.toThrow();
      }
    );

    it.each(["@/lib/ai", "@/lib/ai/client", "@/lib/ai/soap-generator", "@/features/ai/actions"])(
      "12B-01 (D-1): the multi-provider client %s is gone",
      async (specifier) => {
        await expect(import(/* @vite-ignore */ specifier)).rejects.toThrow();
      }
    );
  });

  it("the Preview note of the chip and of the AI terms are the same words (AI §5.3)", async () => {
    const chip = await import("@/components/clinical/ai-preview-chip");
    const terms = await import("@/lib/integrations/ai/terms");
    expect(chip.AI_PREVIEW_NOTE).toBe(terms.AI_PREVIEW_NOTE);
    const field = await import("@/components/clinical/ai-objection-field");
    expect(field.AI_OBJECTION_LABEL).toBe(terms.AI_OBJECTION_LABEL);
    expect(field.AI_OBJECTION_NOTICE).toBe(terms.AI_PATIENT_NOTICE);
  });

  describe("12B-01: the scribe fails closed when AI is off for the deploy", () => {
    let fetchSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      resolveServiceContextMock.mockReset().mockResolvedValue({ ok: true, ctx: CTX });
      rpcMock.mockReset();
      fetchSpy = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    const off: Array<[string, Record<string, string>]> = [
      ["the test lane defaults (AI_ENABLED unset)", {}],
      ["AI_ENABLED=false with a full config", { AI_ENABLED: "false", AI_PROVIDER: "vertex", GOOGLE_VERTEX_PROJECT: "synthetic-proj", GOOGLE_VERTEX_LOCATION: "asia-south1", AI_MODEL_ID: "gemini-3.5-flash-lite", AI_VERTEX_BASE_URL: "http://127.0.0.1:9" }],
      ["AI_ENABLED=true with an incomplete config", { AI_ENABLED: "true", AI_PROVIDER: "vertex", AI_MODEL_ID: "gemini-3.5-flash-lite" }],
    ];

    it.each(off)("generateScribeDraft answers killed and calls nothing: %s", async (_label, env) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);

      const result = await generateScribeDraft({ visitId: VISIT, shorthand: "c/o fever 3d, o/e throat congested, adv steam" });

      expect(result).toEqual({ ok: false, code: "killed", message: "AI drafting is switched off right now. Your notes are unchanged." });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(rpcMock).not.toHaveBeenCalled();
      // 09D-01a (ruling R-S): the AI entry point names its sensitive action (fresh liveness, membership and level).
      expect(resolveServiceContextMock).toHaveBeenCalledWith("consultations:edit", "full", { sensitive: "ai.scribe.generate" });
      for (const s of RETIRED_MOCK_STRINGS) expect(JSON.stringify(result)).not.toContain(s);
    });

    it("a field other than visitId and shorthand is refused before any AI work", async () => {
      const result = await generateScribeDraft({ visitId: VISIT, shorthand: "c/o fever", patientContext: { name: "x" } });
      expect(result).toMatchObject({ ok: false, code: "could_not_draft" });
      expect(rpcMock).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("a permission failure is reported before any AI work", async () => {
      resolveServiceContextMock.mockResolvedValue({ ok: false, error: "Forbidden", reason: "forbidden" });
      const result = await generateScribeDraft({ visitId: VISIT, shorthand: "c/o fever 3d" });
      expect(result).toMatchObject({ ok: false, code: "forbidden" });
      expect(rpcMock).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
