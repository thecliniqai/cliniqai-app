import "server-only";

import { AI_VERTEX_LOCATION, type Env } from "@/lib/env";
import { serverEnv } from "@/lib/env-server";

/**
 * The AI runtime configuration, from the env schema only (12B-PLAN D-2, D-3, D-4; AI_STRATEGY §4.6 failure mode (b)). Model id, region and
 * prompt version live in config, not code (AI §3.2). `null` = AI is off for this deploy (AI_ENABLED false or the configuration incomplete):
 * every AI entry point then answers "unavailable" and nothing is sent.
 *
 * No environment-variable branch selects a fake (AI §7, D-5): the only switch is the base URL of the one Vertex adapter, which the env schema
 * allows to be a loopback stub in the test lanes only.
 */
export interface AiRuntimeConfig {
  provider: "vertex";
  project: string;
  location: typeof AI_VERTEX_LOCATION;
  modelId: string;
  /** Base64 service-account key JSON; absent only with a loopback stub. */
  credentials?: string;
  /** Loopback stub (test lanes only). */
  stubBaseUrl?: string;
}

/** The fixed call timeout the gateway reserves quota for and aborts at (05b hand-off). */
export const AI_CALL_TIMEOUT_S = 20;
/** Output cap of one scribe call (AI §4.8 "output length caps"). */
export const AI_SCRIBE_MAX_OUTPUT_TOKENS = 2048;
/** The doctor's shorthand is at most this long (an OPD note, not a document). */
export const AI_SCRIBE_MAX_INPUT_CHARS = 4000;

/**
 * Cost estimate in paise per million tokens (input, output) for the pinned models (AI §6.3 unit-cost sketch, an Assumption until AI-17
 * confirms Google's price page; ₹88/USD). Unknown model: 0 (the estimate is metadata, never billed).
 */
const PAISE_PER_MILLION: Record<string, { input: number; output: number }> = {
  "gemini-3.5-flash-lite": { input: 2640, output: 22000 },
  "gemini-3.5-flash": { input: 4400, output: 35200 },
};

export function costEstimatePaise(modelId: string, inputTokens: number, outputTokens: number): number {
  const base = modelId.split("@")[0];
  const rate = PAISE_PER_MILLION[base];
  if (!rate) return 0;
  return Math.ceil((inputTokens * rate.input + outputTokens * rate.output) / 1_000_000);
}

export function aiConfigFrom(env: Pick<Env, "AI_ENABLED" | "AI_PROVIDER" | "GOOGLE_VERTEX_PROJECT" | "GOOGLE_VERTEX_LOCATION" | "AI_MODEL_ID" | "GOOGLE_VERTEX_CREDENTIALS" | "AI_VERTEX_BASE_URL">): AiRuntimeConfig | null {
  if (!env.AI_ENABLED) return null;
  if (env.AI_PROVIDER !== "vertex" || env.GOOGLE_VERTEX_LOCATION !== AI_VERTEX_LOCATION) return null;
  if (!env.GOOGLE_VERTEX_PROJECT || !env.AI_MODEL_ID) return null;
  if (!env.GOOGLE_VERTEX_CREDENTIALS && !env.AI_VERTEX_BASE_URL) return null;
  return {
    provider: "vertex",
    project: env.GOOGLE_VERTEX_PROJECT,
    location: AI_VERTEX_LOCATION,
    modelId: env.AI_MODEL_ID,
    credentials: env.GOOGLE_VERTEX_CREDENTIALS,
    stubBaseUrl: env.AI_VERTEX_BASE_URL,
  };
}

/** This deploy's AI configuration, or null (off or incomplete; a schema error also reads as off). */
export function aiConfig(): AiRuntimeConfig | null {
  try {
    return aiConfigFrom(serverEnv());
  } catch {
    return null;
  }
}
