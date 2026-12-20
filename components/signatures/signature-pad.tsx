"use client";

import React, { useCallback, useRef, useState } from "react";
import { Eraser, RotateCcw, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { processingMessage, processSignatureImage, type ProcessedSignature } from "@/features/signatures/image";

/**
 * CLQ-32: the in-house signature pad (plan "Signature pad"; no dependency). Pointer events (finger, stylus, mouse) with coalesced
 * points, strokes smoothed through the midpoints of quadratic curves, Undo (the last stroke) and Clear. The pad opens as a dialog:
 * full-screen on a phone (portrait or landscape), a wide panel elsewhere; a portrait phone gets a "turn sideways" hint. "Done"
 * runs the browser clean-up (features/signatures/image.ts: trim, transparent paper, near-black ink, fit 600 x 200, PNG) and hands
 * the result to `onDone`; nothing is sent from here. Callers mount it only while open, so every opening starts empty.
 */

type Point = { x: number; y: number };
type Stroke = Point[];

const INK = "#111111";
const LINE_WIDTH = 2.75;

function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  if (stroke.length === 0) return;
  ctx.beginPath();
  if (stroke.length === 1) {
    const p = stroke[0]!;
    ctx.arc(p.x, p.y, LINE_WIDTH / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.moveTo(stroke[0]!.x, stroke[0]!.y);
  for (let i = 1; i < stroke.length - 1; i++) {
    const mid = { x: (stroke[i]!.x + stroke[i + 1]!.x) / 2, y: (stroke[i]!.y + stroke[i + 1]!.y) / 2 };
    ctx.quadraticCurveTo(stroke[i]!.x, stroke[i]!.y, mid.x, mid.y);
  }
  const last = stroke[stroke.length - 1]!;
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
}

export interface SignaturePadProps {
  /** Called with the processed PNG; the pad stays open while `busy`. */
  onDone: (result: Extract<ProcessedSignature, { ok: true }>) => void | Promise<void>;
  onCancel: () => void;
  open: boolean;
  title?: string;
  doneLabel?: string;
  busy?: boolean;
  /** An error from the caller (e.g. the upload failed), shown under the pad. */
  error?: string | null;
}

export function SignaturePad({ onDone, onCancel, open, title = "Draw your signature", doneLabel = "Done", busy = false, error }: SignaturePadProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokes = useRef<Stroke[]>([]);
  const active = useRef<{ id: number; stroke: Stroke } | null>(null);
  const [count, setCount] = useState(0);
  const [processing, setProcessing] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const ratio = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = LINE_WIDTH;
    ctx.strokeStyle = INK;
    ctx.fillStyle = INK;
    for (const s of strokes.current) drawStroke(ctx, s);
    if (active.current) drawStroke(ctx, active.current.stroke);
  }, []);

  // The bitmap follows the canvas's CSS size and the device pixel ratio (sharp ink; strokes are kept in CSS pixels).
  const attach = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      canvasRef.current = canvas;
      if (!canvas) return;
      const fit = () => {
        const rect = canvas.getBoundingClientRect();
        const ratio = Math.min(3, window.devicePixelRatio || 1);
        canvas.width = Math.max(1, Math.round(rect.width * ratio));
        canvas.height = Math.max(1, Math.round(rect.height * ratio));
        redraw();
      };
      fit();
      const observer = new ResizeObserver(fit);
      observer.observe(canvas);
      return () => observer.disconnect();
    },
    [redraw],
  );

  const pointOf = (event: PointerEvent | React.PointerEvent): Point => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (busy || processing || active.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = { id: event.pointerId, stroke: [pointOf(event)] };
    setLocalError(null);
    redraw();
  };

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const current = active.current;
    if (!current || current.id !== event.pointerId) return;
    event.preventDefault();
    const native = event.nativeEvent;
    const events = typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
    for (const e of events.length > 0 ? events : [native]) current.stroke.push(pointOf(e));
    redraw();
  };

  const onPointerEnd = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const current = active.current;
    if (!current || current.id !== event.pointerId) return;
    strokes.current = [...strokes.current, current.stroke];
    active.current = null;
    setCount(strokes.current.length);
    redraw();
  };

  const undo = () => {
    strokes.current = strokes.current.slice(0, -1);
    setCount(strokes.current.length);
    redraw();
  };
  const clear = () => {
    strokes.current = [];
    setCount(0);
    redraw();
  };

  const done = async () => {
    const canvas = canvasRef.current;
    if (!canvas || count === 0) return;
    setProcessing(true);
    try {
      const result = await processSignatureImage(canvas, canvas.width, canvas.height);
      if (!result.ok) {
        setLocalError(processingMessage(result.reason));
        return;
      }
      await onDone(result);
    } finally {
      setProcessing(false);
    }
  };

  const shownError = localError ?? error ?? null;
  const working = busy || processing;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !working && onCancel()}>
      <DialogContent
        size="lg"
        data-signature-pad=""
        closeLabel="Cancel"
        aria-describedby="signature-pad-hint"
        className="flex flex-col max-sm:inset-0 max-sm:h-dvh max-sm:max-h-none max-sm:w-screen max-sm:rounded-none max-sm:p-4 [@media(max-height:500px)]:inset-0 [@media(max-height:500px)]:h-dvh [@media(max-height:500px)]:max-h-none [@media(max-height:500px)]:w-screen [@media(max-height:500px)]:rounded-none [@media(max-height:500px)]:p-3"
      >
        <div className="pr-10">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription id="signature-pad-hint">Sign with your finger, a stylus or the mouse, inside the white box.</DialogDescription>
        </div>
        <p
          className="hidden items-center gap-2 rounded-md bg-surface-muted px-3 py-2 text-body-sm text-fg-secondary [@media(orientation:portrait)_and_(max-width:640px)]:flex"
          data-landscape-hint=""
        >
          <Smartphone aria-hidden="true" className="size-4 shrink-0 rotate-90" />
          Turn your phone sideways for more room.
        </p>
        <div className="relative min-h-40 flex-1 sm:h-56 sm:flex-none [@media(max-height:500px)]:h-auto [@media(max-height:500px)]:flex-1">
          <canvas
            ref={attach}
            data-signature-canvas=""
            role="img"
            aria-label={count > 0 ? "Your signature" : "Empty signature box"}
            className="absolute inset-0 size-full touch-none rounded-lg border border-border-strong bg-surface"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
            onLostPointerCapture={onPointerEnd}
          />
          <span aria-hidden="true" className="pointer-events-none absolute inset-x-6 bottom-8 border-b border-dashed border-border" />
        </div>
        {shownError && (
          <p role="alert" className="text-body-sm text-danger-fg" data-signature-pad-error="">
            {shownError}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" onClick={undo} disabled={count === 0 || working}>
            <RotateCcw aria-hidden="true" className="size-4" />
            Undo
          </Button>
          <Button type="button" variant="secondary" onClick={clear} disabled={count === 0 || working}>
            <Eraser aria-hidden="true" className="size-4" />
            Clear
          </Button>
          <div className="ms-auto flex gap-2">
            <Button type="button" variant="ghost" onClick={onCancel} disabled={working}>
              Cancel
            </Button>
            <Button type="button" onClick={done} disabled={count === 0 || working} data-signature-pad-done="">
              {working ? "Saving…" : doneLabel}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
