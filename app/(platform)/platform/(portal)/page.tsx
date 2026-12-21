import { redirect } from "next/navigation";

/** V2-13c 13C-01: the portal opens on the clinic list. */
export default function PlatformHome() {
  redirect("/platform/tenants");
}
