"use client";

import { useEffect, useRef } from "react";
import { useSeenVersions } from "@/lib/live/provider";
import { announceLiveChange } from "./unread-poll";

/** Inside the live provider: tells the bell that something in the clinic changed (`unread-poll.ts`). Renders nothing. */
export function LiveUnread() {
  const versions = useSeenVersions();
  const first = useRef(true);
  useEffect(() => {
    if (!versions) return;
    // The first confirmation is where the page starts from, not a change.
    if (first.current) first.current = false;
    else announceLiveChange();
  }, [versions]);
  return null;
}
