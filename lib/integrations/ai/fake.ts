import type { AiProvider, AiStructuredRequest, AiStructuredResult } from "./provider";
import { AiProviderError } from "./provider";

/**
 * The fake provider: a TEST SEAM, not a runtime mode (12B-PLAN D-5; AI_STRATEGY §7 "no environment-variable branches"). ESLint lets only
 * tests/** import this file; no production module reaches it, and no env name selects it.
 *
 * It records every request it receives (what the gateway would have sent) and answers with the scripted result.
 */
export interface FakeCall {
  system: string;
  input: AiStructuredRequest<unknown>["input"];
  maxOutputTokens: number;
}

export type FakeAnswer =
  | { object: unknown; inputTokens?: number; outputTokens?: number; delayMs?: number }
  | { error: "timeout" | "unavailable" | "invalid_output" }
  | { hang: true };

export interface FakeProvider extends AiProvider {
  calls: FakeCall[];
  answer: FakeAnswer;
}

export function createFakeProvider(answer: FakeAnswer, model = "gemini-3.5-flash-lite"): FakeProvider {
  const fake: FakeProvider = {
    provider: "vertex",
    model,
    region: "asia-south1",
    calls: [],
    answer,
    async generateStructured<T>(request: AiStructuredRequest<T>): Promise<AiStructuredResult> {
      fake.calls.push({ system: request.system, input: request.input, maxOutputTokens: request.maxOutputTokens });
      if (request.input.kind !== "text") throw new AiProviderError("not_supported");
      const a = fake.answer;
      if ("hang" in a) {
        await new Promise<void>((_, reject) => request.signal.addEventListener("abort", () => reject(new AiProviderError("timeout")), { once: true }));
      }
      if ("error" in a) throw new AiProviderError(a.error);
      if ("object" in a) {
        if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
        if (request.signal.aborted) throw new AiProviderError("timeout");
        return { object: a.object, inputTokens: a.inputTokens ?? 100, outputTokens: a.outputTokens ?? 50 };
      }
      throw new AiProviderError("unavailable");
    },
  };
  return fake;
}
