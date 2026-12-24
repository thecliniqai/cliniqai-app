"use client";

import { useEffect, useState } from "react";
import { useLiveBadge } from "@/lib/live/provider";
import { cn } from "@/lib/utils";

/**
 * CLQ-40: how long "not live" must last before the badge says so. A page load connects the channel after the first paint, so the badge waits up to
 * {@link INITIAL_CONNECT_GRACE_MS} for the first confirmation (no "Reconnecting" flash beside a Live that comes a moment later); after a confirmed Live, a
 * drop must last {@link DROP_GRACE_MS} (a channel rejoin is usually quicker than that). A channel that reports a refusal or an error before it was ever
 * Live (CHANNEL_ERROR, TIMED_OUT, CLOSED) is not "slow": the badge says Reconnecting at once.
 */
export const INITIAL_CONNECT_GRACE_MS = 5_000;
export const DROP_GRACE_MS = 2_000;

/**
 * The live badge (V2-09e 09E-04, R-18; DESIGN_SYSTEM "Live data"): "Live" while the channel is SUBSCRIBED and a signal or a check confirmed the
 * versions within 24 s; otherwise "Reconnecting" with "Updated N s ago" (the time since the last confirmation, ticking every 5 s). A dot and
 * the words, never colour alone. Not a live region: changes are announced by the screen's own polite region (the board's, throttled), not by this label.
 * In Today's head now; the Schedule's head in 09E-12.
 *
 * CLQ-40: "Reconnecting" shows only once "not live" has lasted its grace (above). Before the first Live the badge keeps its place but draws nothing
 * (`data-live-status="connecting"`, hidden from sight and from assistive technology), so the head does not shift when Live arrives; a drop after Live keeps
 * saying Live for its grace.
 */
export function LiveBadge({ className }: { className?: string }) {
  const badge = useLiveBadge();
  const notLive = !badge.live;
  const [everLive, setEverLive] = useState(false);
  const [prevNotLive, setPrevNotLive] = useState(notLive);
  const [graceOver, setGraceOver] = useState(false);
  // Adjusting state while rendering (React's pattern for "an input changed"): each new "not live" episode starts its grace again.
  if (badge.live && !everLive) setEverLive(true);
  if (notLive !== prevNotLive) {
    setPrevNotLive(notLive);
    setGraceOver(false);
  }
  const refused = !badge.live && badge.failed;
  const grace = everLive ? DROP_GRACE_MS : INITIAL_CONNECT_GRACE_MS;
  useEffect(() => {
    if (!notLive) return;
    const timer = setTimeout(() => setGraceOver(true), grace);
    return () => clearTimeout(timer);
  }, [notLive, grace]);

  if (notLive && !graceOver && !(refused && !everLive)) {
    if (everLive) return <BadgeText live className={className} />;
    return (
      <p
        data-live-status="connecting"
        aria-hidden="true"
        className={cn("invisible inline-flex items-center gap-1.5 text-label text-fg-muted", className)}
      >
        <span className="size-2 shrink-0 rounded-pill" />
        Live
      </p>
    );
  }
  return <BadgeText live={badge.live} secondsAgo={badge.live ? null : badge.secondsAgo} className={className} />;
}

function BadgeText({ live, secondsAgo = null, className }: { live: boolean; secondsAgo?: number | null; className?: string }) {
  return (
    <p data-live-status={live ? "live" : "reconnecting"} className={cn("inline-flex items-center gap-1.5 text-label text-fg-muted", className)}>
      <span
        aria-hidden="true"
        className={cn("size-2 shrink-0 rounded-pill", live ? "bg-success-fg" : "border border-border-strong bg-surface")}
      />
      {live ? "Live" : secondsAgo === null ? "Reconnecting" : `Reconnecting · Updated ${secondsAgo} s ago`}
    </p>
  );
}
