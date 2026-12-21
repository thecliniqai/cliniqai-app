import "server-only";

import { ROLE_ORDER, type RoleSet } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { clientErrorMessage } from "@/lib/errors/client-message";
import { InAppNotificationItem, NotificationCategory, type UserRole } from "@/lib/db/types";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

export interface GetNotificationsOptions {
  category?: NotificationCategory;
  limit?: number;
  unreadOnly?: boolean;
}

export type GetNotificationsResult =
  { success: true; notifications: InAppNotificationItem[] } | { success: false; notifications: []; error: string };

export type UnreadCountResult = { success: true; count: number } | { success: false; count: 0; error: string };

/**
 * The recipient roles a member's notification list shows (T-05-08, T-05-09), as the union over the roles they hold (CLQ-19):
 * a doctor sees doctor notices, a receptionist or nurse their own role's, an owner or admin the admin, owner and
 * receptionist notices. Plus notices addressed to the user and clinic-wide broadcasts (no user, no role). RLS
 * (`in_app_notifications_select`, 000199) decides in the database; this filter only narrows the list to the member's
 * audiences.
 */
export function notificationAudienceRoles(roles: RoleSet): UserRole[] {
  const out = new Set<UserRole>();
  for (const role of roles) {
    if (role === "owner" || role === "admin") {
      out.add("admin");
      out.add("owner");
      out.add("receptionist");
    } else if (role === "doctor" || role === "receptionist" || role === "nurse") {
      out.add(role);
    }
  }
  return ROLE_ORDER.filter((r) => out.has(r));
}

/** The PostgREST `or` filter for {@link notificationAudienceRoles}: values are the user id and validated role names only. */
export function notificationAudienceFilter(userId: string, roles: RoleSet): string {
  const audience = notificationAudienceRoles(roles);
  const byRole = audience.length > 0 ? `,and(recipient_user_id.is.null,recipient_role.in.(${audience.join(",")}))` : "";
  return `recipient_user_id.eq.${userId}${byRole},and(recipient_user_id.is.null,recipient_role.is.null)`;
}

/**
 * Fetches in-app notifications scoped strictly to the current tenant and authorized user/role.
 */
export async function getInAppNotifications(
  ctx: ServiceContext,
  options: GetNotificationsOptions = {}
): Promise<GetNotificationsResult> {
  const supabase = ctx.db;

  try {
    const session = ctx;
    const limit = options.limit || 50;

    // Start building query
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query = (supabase.from("in_app_notifications") as any).select("*").eq("tenant_id", session.tenantId);

    // Role-based & User-specific scoping (T-05-08, T-05-09):
    // A notification is visible if:
    // 1. It is directly targeted to the user: recipient_user_id = session.userId
    // 2. OR it is role-targeted matching user's role: recipient_role = session.role
    // 3. OR both recipient_user_id and recipient_role are NULL (clinic-wide broadcast)
    // Clinic Owners and Admins can also see system & billing role notices
    // CLQ-19 (D11): the union of the audiences of every role the member holds (session values only, never caller input).
    // nosemgrep: postgrest-or-interpolation -- session values only (userId, validated roles), never caller input
    query = query.or(notificationAudienceFilter(session.userId, session.roles));

    if (options.category) {
      query = query.eq("category", options.category);
    }

    if (options.unreadOnly) {
      query = query.eq("is_read", false);
    }

    query = query.order("created_at", { ascending: false }).limit(limit);

    const { data, error } = await query;

    if (error) {
      log.error({ event: "notifications.list_query.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, notifications: [], error: "Failed to load notifications." };
    }

    return { success: true, notifications: (data || []) as InAppNotificationItem[] };
  } catch (err: unknown) {
    return {
      success: false,
      notifications: [],
      error: clientErrorMessage(err, "Failed to load notifications.", "notifications.list.failed"),
    };
  }
}

/**
 * Returns integer count of unread notifications for current user/role.
 */
export async function getUnreadNotificationCount(ctx: ServiceContext): Promise<UnreadCountResult> {
  const supabase = ctx.db;

  try {
    const session = ctx;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query = (supabase.from("in_app_notifications") as any)
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", session.tenantId)
      .eq("is_read", false);

    // CLQ-19 (D11): the union of the audiences of every role the member holds (session values only, never caller input).
    // nosemgrep: postgrest-or-interpolation -- session values only (userId, validated roles), never caller input
    query = query.or(notificationAudienceFilter(session.userId, session.roles));

    const { count, error } = await query;

    if (error) {
      log.error({ event: "notifications.unread_count_query.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, count: 0, error: "Failed to get unread count." };
    }

    return { success: true, count: count || 0 };
  } catch (err: unknown) {
    return {
      success: false,
      count: 0,
      error: clientErrorMessage(err, "Failed to get unread count.", "notifications.unread_count.failed"),
    };
  }
}

/**
 * Marks a specific notification as read and records read_at timestamp.
 */
export async function markNotificationRead(
  ctx: ServiceContext,
  notificationId: string
): Promise<{ success: boolean; error?: string }> {
  const supabase = ctx.db;

  try {
    const session = ctx;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase.from("in_app_notifications") as any)
      .update({
        is_read: true,
        read_at: new Date().toISOString(),
      })
      .eq("id", notificationId)
      .eq("tenant_id", session.tenantId);

    if (error) {
      log.error({ event: "notifications.mark_read_query.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to mark notification read." };
    }

    return { success: true };
  } catch (err: unknown) {
    return {
      success: false,
      error: clientErrorMessage(err, "Failed to mark notification read.", "notifications.mark_read.failed"),
    };
  }
}

/**
 * Bulk marks all notifications in current scope as read.
 */
export async function markAllNotificationsRead(
  ctx: ServiceContext,
  category?: NotificationCategory
): Promise<{ success: boolean; updatedCount?: number; error?: string }> {
  const supabase = ctx.db;

  try {
    const session = ctx;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query = (supabase.from("in_app_notifications") as any)
      .update({
        is_read: true,
        read_at: new Date().toISOString(),
      })
      .eq("tenant_id", session.tenantId)
      .eq("is_read", false);

    if (category) {
      query = query.eq("category", category);
    }

    // CLQ-19 (D11): the union of the audiences of every role the member holds (session values only, never caller input).
    // nosemgrep: postgrest-or-interpolation -- session values only (userId, validated roles), never caller input
    query = query.or(notificationAudienceFilter(session.userId, session.roles));

    const { error, count } = await query;

    if (error) {
      log.error({ event: "notifications.mark_all_read_query.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to mark all read." };
    }

    return { success: true, updatedCount: count || 0 };
  } catch (err: unknown) {
    return {
      success: false,
      error: clientErrorMessage(err, "Failed to mark all read.", "notifications.mark_all_read.failed"),
    };
  }
}
