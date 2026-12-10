"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { PRODUCT_NAME } from "@/lib/design/brand";

/**
 * CLQ-13 (plan §2.4): a view that swaps its content in place (the onboarding billing steps) tells the user where they are. On a
 * step change, never on mount (a document load keeps the browser's own focus), focus moves to the view's `<h1 tabIndex={-1}>`
 * and `document.title` becomes "{title} · CliniQ AI". `focusHeading: false` keeps the title change only (the ready step focuses
 * its "Go to Today" button itself). `moved` is true once the step has changed: the content's enter motion (E1) plays only then.
 */
export function useStepFocus(
  step: string | number,
  title: string,
  options: { focusHeading?: boolean } = {},
): { headingRef: RefObject<HTMLHeadingElement | null>; moved: boolean } {
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const [shown, setShown] = useState(step);
  const [moved, setMoved] = useState(false);
  if (step !== shown) {
    // The "previous value" pattern: a state update during render, applied before the commit.
    setShown(step);
    setMoved(true);
  }
  const focusHeading = options.focusHeading ?? true;

  useEffect(() => {
    if (!moved) return;
    if (focusHeading) headingRef.current?.focus();
    // Only the step decides; a title change inside a step (e.g. "Confirming your AutoPay…") does not move focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, moved]);

  useEffect(() => {
    if (moved) document.title = `${title} · ${PRODUCT_NAME}`;
  }, [moved, title]);

  return { headingRef, moved };
}
