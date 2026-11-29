"use client";

import { useId, useState } from "react";
import { Sparkles } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { AiAssistChip } from "@/components/clinical/ai-assist-chip";
import { AiPreviewChip, AiPreviewNote } from "@/components/clinical/ai-preview-chip";
import { generateScribeDraft } from "@/features/ai/scribe-action";
import type { AiProvenance } from "@/features/consultation/schema";
import { aiFailureMessage, type AiFailureCode } from "@/lib/integrations/ai/errors";
import type { ScribeDraft, ScribeDraftItem } from "@/lib/integrations/ai/gateway";
import { AI_DISCLAIMER, AI_DRAFT_LABEL } from "@/lib/integrations/ai/terms";

/**
 * The AI Scribe panel (12B-PLAN 12B-03; AI_STRATEGY §4.3, §4.4 Rules H1-H3, §5.3; D-8). LLM-feature file (scripts/ci/ai-l1-greps.mjs): the AI glyph,
 * the "AI Assist" chip and the Preview chip with its note; no price, meter or upsell.
 *
 * - The doctor types shorthand and asks for a draft; the browser sends `{visitId, shorthand}` only. Offline, nothing is sent.
 * - The draft lives in this component's memory only (never the query cache, storage or IndexedDB) and is gone when the panel closes.
 * - Nothing reaches the record without a click (Rule H1): each section has Accept and Discard, plus Accept all / Discard all. Accept hands the
 *   section's items (as edited here) and the provenance to `onAccept`, which writes them through save_consultation_draft. A section whose text
 *   the doctor changed is accepted as `edited`, otherwise `as_is`.
 * - Each item shows the words it came from (source span). Advice that names a medicine the doctor wrote carries "Move to Rx" (never dropped).
 * - Every failure shows its fixed message (D-8) and leaves the notes unchanged.
 */

type Section = "complaints" | "examination" | "advice";
const SECTIONS: Array<{ key: Section; title: string }> = [
  { key: "complaints", title: "Complaints" },
  { key: "examination", title: "Examination" },
  { key: "advice", title: "Advice" },
];

interface EditableItem extends ScribeDraftItem {
  original: string;
}

interface HeldDraft {
  callId: string;
  sections: Record<Section, EditableItem[]>;
  diagnosisAsWritten: ScribeDraftItem[];
  fabricationDrops: number;
}

export interface AcceptedSections {
  complaints?: string[];
  examination?: string[];
  advice?: string[];
}

export interface ScribePanelProps {
  visitId: string;
  /** The owner has opted the clinic in (else the panel says how to turn it on, D-8). */
  optedIn: boolean;
  viewerIsOwner: boolean;
  /** Writes the accepted texts and the provenance through the draft save (the workspace's `acceptAi`). */
  /** ok: the text is in the notes (message: it is not saved yet, and why); not ok: nothing was added (message: why). */
  onAccept(accepted: AcceptedSections, provenance: AiProvenance): Promise<{ ok: boolean; message?: string }>;
}

function hold(draft: ScribeDraft): HeldDraft {
  const editable = (items: ScribeDraftItem[]) => items.map((i) => ({ ...i, original: i.text }));
  return {
    callId: draft.callId,
    sections: { complaints: editable(draft.complaints), examination: editable(draft.examination), advice: editable(draft.advice) },
    diagnosisAsWritten: draft.diagnosisAsWritten,
    fabricationDrops: draft.fabricationDrops,
  };
}

export function ScribePanel({ visitId, optedIn, viewerIsOwner, onAccept }: ScribePanelProps) {
  const [open, setOpen] = useState(false);
  const [shorthand, setShorthand] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [draft, setDraft] = useState<HeldDraft | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const inputId = useId();
  const viewer = viewerIsOwner ? "owner" : "other";

  const showFailure = (code: AiFailureCode, message?: string) => setFailure(message ?? aiFailureMessage(code, viewer));

  const requestDraft = async () => {
    setFailure(null);
    setAcceptError(null);
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      showFailure("offline");
      return;
    }
    setBusy(true);
    try {
      const result = await generateScribeDraft({ visitId, shorthand });
      if (result.ok) setDraft(hold(result.draft));
      else showFailure(result.code, result.message);
    } catch {
      // A dropped connection mid-request: the notes are unchanged.
      showFailure(typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "unavailable");
    } finally {
      setBusy(false);
    }
  };

  const nonEmpty = (d: HeldDraft) => SECTIONS.filter((s) => d.sections[s.key].some((i) => i.text.trim().length > 0)).map((s) => s.key);

  const accept = async (keys: Section[], all: boolean) => {
    if (!draft) return;
    const accepted: AcceptedSections = {};
    const sections: AiProvenance["sections"] = {};
    for (const key of keys) {
      const items = draft.sections[key].filter((i) => i.text.trim().length > 0);
      if (items.length === 0) continue;
      accepted[key] = items.map((i) => i.text.trim());
      sections[key] = items.some((i) => i.text.trim() !== i.original.trim()) || items.length !== draft.sections[key].length ? "edited" : "as_is";
    }
    if (Object.keys(sections).length === 0) return;
    setAcceptError(null);
    setBusy(true);
    const result = await onAccept(accepted, { ai_call_id: draft.callId, sections, ...(all ? { all: true } : {}) });
    setBusy(false);
    if (!result.ok) {
      setAcceptError(result.message ?? "Could not save the accepted text. Your notes are unchanged.");
      return;
    }
    if (result.message) setFailure(result.message);
    const remaining = { ...draft.sections };
    for (const key of keys) remaining[key] = [];
    const next = { ...draft, sections: remaining };
    setDraft(nonEmpty(next).length === 0 ? null : next);
  };

  const discard = (keys: Section[]) => {
    if (!draft) return;
    const remaining = { ...draft.sections };
    for (const key of keys) remaining[key] = [];
    const next = { ...draft, sections: remaining };
    setDraft(nonEmpty(next).length === 0 ? null : next);
  };

  const editItem = (key: Section, index: number, text: string) => {
    if (!draft) return;
    const items = draft.sections[key].map((item, i) => (i === index ? { ...item, text } : item));
    setDraft({ ...draft, sections: { ...draft.sections, [key]: items } });
  };

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="scribe-entry">
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)} startIcon={<Sparkles aria-hidden="true" className="size-4 text-ai-glyph" />}>
          AI draft
        </Button>
        <AiPreviewChip />
      </div>
    );
  }

  return (
    <section aria-labelledby={`${inputId}-title`} className="flex flex-col gap-3 rounded-md border border-ai-border bg-ai-bg p-3 text-ai-fg" data-testid="scribe-panel">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`${inputId}-title`} className="text-title-3 font-semibold">
          AI Scribe
        </h3>
        <AiAssistChip />
        <AiPreviewChip />
        <Button
          variant="ghost"
          size="sm"
          className="ms-auto"
          onClick={() => {
            setOpen(false);
            setDraft(null);
            setFailure(null);
          }}
        >
          Close
        </Button>
      </div>
      <AiPreviewNote />

      {!optedIn ? (
        <Alert tone="info" live="off">
          {aiFailureMessage("not_opted_in", viewer)}
          {viewerIsOwner ? (
            <>
              {" "}
              <a className="underline" href="/settings/ai">
                Open AI settings
              </a>
            </>
          ) : null}
        </Alert>
      ) : (
        <>
          <label htmlFor={inputId} className="text-label font-medium">
            Shorthand notes
          </label>
          <Textarea
            id={inputId}
            value={shorthand}
            maxLength={4000}
            placeholder="c/o fever 3d, cough; o/e throat congested; adv steam inhalation BD"
            onChange={(e) => setShorthand(e.target.value)}
            disabled={busy}
          />
          <p className="text-label text-fg-muted">Do not type phone numbers, ID numbers or other identifiers.</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void requestDraft()} loading={busy && !draft} disabled={busy || shorthand.trim().length === 0} requiresNetwork={false}>
              Draft
            </Button>
          </div>
        </>
      )}

      {failure ? (
        <Alert tone="warning" live="alert">
          <span data-testid="scribe-failure">{failure}</span>
        </Alert>
      ) : null}

      {draft ? (
        <div className="flex flex-col gap-3" data-testid="scribe-draft">
          <p className="text-label font-semibold">{AI_DRAFT_LABEL}</p>
          <p className="text-label text-fg-muted">{AI_DISCLAIMER}</p>
          {SECTIONS.filter((s) => draft.sections[s.key].length > 0).map(({ key, title }) => (
            <fieldset key={key} className="flex flex-col gap-2 border-t border-ai-border pt-2" data-section={key}>
              <legend className="text-label font-semibold">{title}</legend>
              {draft.sections[key].map((item, index) => (
                <div key={`${key}-${index}`} className="flex flex-col gap-1">
                  <Textarea
                    aria-label={`${title} item ${index + 1}`}
                    value={item.text}
                    rows={1}
                    maxLength={key === "complaints" ? 200 : 500}
                    onChange={(e) => editItem(key, index, e.target.value)}
                  />
                  <p className="text-caption text-fg-muted">
                    From your notes: <mark className="bg-ai-bg font-semibold text-ai-fg">{item.sourceSpan}</mark>
                    {item.moveToRx ? <span className="ms-2 rounded-pill border border-ai-border px-2 font-semibold">Move to Rx</span> : null}
                  </p>
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => void accept([key], false)} disabled={busy}>
                  Accept {title.toLowerCase()}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => discard([key])} disabled={busy}>
                  Discard {title.toLowerCase()}
                </Button>
              </div>
            </fieldset>
          ))}
          {draft.diagnosisAsWritten.length > 0 ? (
            <p className="text-label">
              Diagnosis as you wrote it: {draft.diagnosisAsWritten.map((d) => d.text).join("; ")}. Add it in Diagnosis.
            </p>
          ) : null}
          {draft.fabricationDrops > 0 ? (
            <p className="text-caption text-fg-muted">
              {draft.fabricationDrops === 1 ? "1 suggestion was" : `${draft.fabricationDrops} suggestions were`} left out because it was not in your notes.
            </p>
          ) : null}
          {acceptError ? (
            <Alert tone="danger" live="alert">
              {acceptError}
            </Alert>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void accept(nonEmpty(draft), true)} disabled={busy}>
              Accept all
            </Button>
            <Button variant="ghost" onClick={() => setDraft(null)} disabled={busy}>
              Discard all
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
