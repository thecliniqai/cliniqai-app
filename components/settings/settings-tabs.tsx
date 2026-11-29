"use client";

import { usePathname } from "next/navigation";
import { TabLinks } from "@/components/ui/tabs";

/** The settings groups (V2-11 11-03, D-15; INFORMATION_ARCHITECTURE §2): one tab per page the role may open (the server passes the list). */
export function SettingsTabs({ items }: { items: Array<{ href: string; label: string }> }) {
  const pathname = usePathname();
  if (items.length < 2) return null;
  return (
    <TabLinks
      label="Settings"
      className="mb-4 overflow-x-auto"
      items={items.map((i) => ({ ...i, current: pathname === i.href || pathname.startsWith(`${i.href}/`) }))}
    />
  );
}
