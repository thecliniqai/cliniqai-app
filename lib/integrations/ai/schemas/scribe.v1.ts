import { z } from "zod";

/**
 * The scribe's structured output, version 1 (AI_STRATEGY §4.3; 12B-PLAN 12B-03). Every item is `{text, source_span}`: `text` is the readable
 * wording, `source_span` the verbatim piece of the (pseudonymised) input it came from. The post-checks drop any item whose span is not in the
 * input. `diagnosis_as_written` holds only a diagnosis the doctor wrote (no inference, v1's `diagnosis_hypothesis` is gone).
 *
 * The provider receives this as its native response schema; the gateway validates the answer with it again (never trusted as typed).
 */
export const SCRIBE_ITEM_TEXT_MAX = 200;
export const SCRIBE_SPAN_MAX = 300;

export const scribeItemSchema = z.object({
  text: z.string().trim().min(1).max(SCRIBE_ITEM_TEXT_MAX),
  source_span: z.string().trim().min(1).max(SCRIBE_SPAN_MAX),
});

export const scribeOutputSchema = z.object({
  complaints: z.array(scribeItemSchema).max(20),
  examination: z.array(scribeItemSchema).max(20),
  advice: z.array(scribeItemSchema).max(20),
  diagnosis_as_written: z.array(scribeItemSchema).max(10),
});

export type ScribeItem = z.infer<typeof scribeItemSchema>;
export type ScribeOutput = z.infer<typeof scribeOutputSchema>;

/** The sections a doctor accepts (provenance keys, migration 000166). */
export const SCRIBE_SECTIONS = ["complaints", "examination", "advice"] as const;
export type ScribeSection = (typeof SCRIBE_SECTIONS)[number];

export const SCRIBE_SCHEMA_VERSION = "scribe.v1";
