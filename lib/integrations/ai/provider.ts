import type { z } from "zod";

/**
 * The provider seam of the AI gateway (AI_STRATEGY §3.2 "Gateway, not lock-in"; 12B-PLAN D-6). One adapter in v2.0 (`vertex.ts`); the fake
 * (`fake.ts`) is importable from tests only (ESLint boundary). Only `gateway.ts` calls `generateStructured`.
 *
 * D-6 (VERIFICATION_LOG 2026-11-15, v2.1 voice): the input is a tagged union so audio can be added without changing a caller. Only `text` is
 * implemented; `audio_ref` is refused with `not_supported`.
 */
export type AiInput = { kind: "text"; text: string } | { kind: "audio_ref"; ref: string };

export interface AiStructuredRequest<T> {
  /** Validated by the gateway after the call; the adapter sends it as the provider-native response schema. */
  schema: z.ZodType<T>;
  /** The fixed system prompt (a versioned file). */
  system: string;
  /** The pseudonymised user block (already delimited). */
  input: AiInput;
  /** Aborts the request (the gateway aborts at the reserved timeout). */
  signal: AbortSignal;
  maxOutputTokens: number;
}

export interface AiStructuredResult {
  /** The provider's parsed JSON; the gateway validates it with the schema (never trusted as typed). */
  object: unknown;
  inputTokens: number;
  outputTokens: number;
}

export type AiProviderErrorKind = "timeout" | "unavailable" | "invalid_output" | "not_supported";

/** A provider failure. `kind` is the only detail that leaves the adapter (never the provider's message or body). */
export class AiProviderError extends Error {
  constructor(public readonly kind: AiProviderErrorKind) {
    super(`AI provider: ${kind}`);
    this.name = "AiProviderError";
  }
}

export interface AiProvider {
  readonly provider: "vertex";
  readonly model: string;
  readonly region: "asia-south1";
  generateStructured<T>(request: AiStructuredRequest<T>): Promise<AiStructuredResult>;
}
