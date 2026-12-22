"use client";

import { useQuery } from "@tanstack/react-query";
import { clinicHeaders, ClinicChangedError, isClinicChanged, onClinicChanged } from "@/lib/live/clinic-changed";

/**
 * The phone Schedule menu's Missed reminders count (CLQ-34): `GET /api/schedule/missed-reminders`, read only once the menu has been opened (`enabled`),
 * so the Schedule page and its navigation make no extra read. Kept for a minute; undefined until read or when the read failed (the item then shows no
 * count). The key is the clinic's (`[tenantId, ...]`), so a clinic switch or a sign-out drops it with the rest.
 */
export function useMissedCount(tenantId: string, enabled: boolean): number | undefined {
  const query = useQuery({
    queryKey: [tenantId, "missed-reminders-count"] as const,
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/schedule/missed-reminders", { cache: "no-store", credentials: "same-origin", signal, headers: clinicHeaders(tenantId) });
      if (await isClinicChanged(response)) {
        onClinicChanged();
        throw new ClinicChangedError();
      }
      if (!response.ok) throw new Error("The missed reminders could not be counted.");
      const body = (await response.json()) as { count?: unknown };
      if (typeof body.count !== "number" || !Number.isInteger(body.count) || body.count < 0) throw new Error("The missed reminders could not be counted.");
      return body.count;
    },
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  return query.data;
}
