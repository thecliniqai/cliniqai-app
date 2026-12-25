"use client";

import { useId, useRef, useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * A small "i" at the end of the Schedule's status legend (CLQ-34, PO): a toggletip that shows `text` on hover, on keyboard focus and on a tap (a touch
 * screen has no hover; the design system's Tooltip is hidden on coarse pointers, CD-10, so this is the Popover). The button is named by `label` and
 * described by `text`, which stays in the page for screen readers whether the bubble is open or not. Escape, a tap elsewhere, leaving it or moving focus
 * away close it. `extra` is a second line (the keyboard move hint), described to screen readers with the sentence (the visible copy is hidden on touch screens; the description stays).
 */
export function LegendInfo({ label, text, extra }: { label: string; text: string; extra?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const textId = useId();
  // A tap focuses the button and then clicks it: the click must not close what the focus just opened.
  const openedAt = useRef(0);
  const show = () => {
    openedAt.current = Date.now();
    setOpen(true);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-describedby={textId}
          data-legend-info=""
          onPointerEnter={(event) => event.pointerType === "mouse" && show()}
          onPointerLeave={(event) => event.pointerType === "mouse" && setOpen(false)}
          onFocus={show}
          onBlur={() => setOpen(false)}
          onClick={(event) => {
            // Radix toggles on click: a tap (or a click) right after the focus or hover that opened it keeps it open.
            if (open && Date.now() - openedAt.current < 500) event.preventDefault();
          }}
          className="inline-flex size-6 items-center justify-center rounded-pill text-fg-muted hover:bg-surface-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-ring"
        >
          <Info aria-hidden="true" className="size-4" />
        </button>
      </PopoverTrigger>
      {/* The key names (Kbd) are hidden below 1024 px and on touch; in the description they stay, or it reads "press to move". */}
      <span id={textId} className="sr-only [&_kbd]:inline!">
        {text}
        {extra && <span> {extra}</span>}
      </span>
      <PopoverContent
        side="top"
        aria-label={label}
        data-legend-info-text=""
        className="max-w-[min(18rem,calc(100vw-2rem))] text-body-sm text-fg"
        // The focus stays on the button (a toggletip): nothing inside the bubble is interactive.
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <p>{text}</p>
        {/* CLQ-38: the keyboard move hint lives here too (a mouse or keyboard thing; a touch screen has no keys). */}
        {extra && <p className="mt-1.5 text-caption leading-relaxed text-fg-secondary pointer-coarse:hidden" data-legend-info-keys="">{extra}</p>}
      </PopoverContent>
    </Popover>
  );
}
