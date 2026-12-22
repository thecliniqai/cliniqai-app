"use client";

import { useId, useRef, useState } from "react";
import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * A small "i" at the end of the Schedule's status legend (CLQ-34, PO): a toggletip that shows `text` on hover, on keyboard focus and on a tap (a touch
 * screen has no hover; the design system's Tooltip is hidden on coarse pointers, CD-10, so this is the Popover). The button is named by `label` and
 * described by `text`, which stays in the page for screen readers whether the bubble is open or not. Escape, a tap elsewhere, leaving it or moving focus
 * away close it.
 */
export function LegendInfo({ label, text }: { label: string; text: string }) {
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
      <span id={textId} className="sr-only">
        {text}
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
      </PopoverContent>
    </Popover>
  );
}
