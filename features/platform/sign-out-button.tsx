"use client";

import { Button } from "@/components/ui/button";
import { hardSignOut } from "@/lib/auth/hard-sign-out";
import { en } from "@/messages/en";

/** V2-13c 13C-01: the portal's sign-out (this device; the shared hard sign-out clears caches and cookies). */
export function PlatformSignOut() {
  return (
    <Button variant="secondary" size="sm" onClick={() => void hardSignOut("user")}>
      {en.platform.sign_out}
    </Button>
  );
}
