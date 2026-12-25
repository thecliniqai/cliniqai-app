"use client";

import { useState, useEffect, useCallback, useTransition } from "react";
import {
  getInAppNotifications,
  getUnreadNotificationCount,
  markNotificationRead,
  markAllNotificationsRead,
} from "@/features/notifications/actions";
import { InAppNotificationItem, NotificationCategory } from "@/lib/db/types";
import { onLiveChange, startUnreadPoll } from "./unread-poll";

export type FilterCategory = NotificationCategory | "all";

/** The bell's unread count (`unread-poll.ts` says when it is read) and the list, which is read when the drawer opens ({@link open}), not on every page. */
export function useNotifications() {
  const [notifications, setNotifications] = useState<InAppNotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [activeCategory, setActiveCategory] = useState<FilterCategory>("all");
  const [, startTransition] = useTransition();

  const fetchCount = useCallback(async () => {
    try {
      const res = await getUnreadNotificationCount();
      if (res.success) {
        setUnreadCount(res.count);
      }
    } catch {
      // Silently fail on network disconnect
    }
  }, []);

  const fetchList = useCallback(async (category: FilterCategory) => {
    try {
      const res = await getInAppNotifications({
        category: category === "all" ? undefined : category,
        limit: 50,
      });
      if (res.success) {
        setNotifications(res.notifications);
      }
    } catch {
      // Silently fail on network disconnect
    } finally {
      setLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    await Promise.all([fetchCount(), fetchList(activeCategory)]);
  }, [fetchCount, fetchList, activeCategory]);

  useEffect(() => {
    const poll = startUnreadPoll({
      now: () => Date.now(),
      isVisible: () => document.visibilityState === "visible",
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
      read: () => void fetchCount(),
    });
    const unsubscribe = onLiveChange(poll.moved);
    document.addEventListener("visibilitychange", poll.visibilityChanged);
    return () => {
      poll.stop();
      unsubscribe();
      document.removeEventListener("visibilitychange", poll.visibilityChanged);
    };
  }, [fetchCount]);

  /** The drawer opens: its list and the count, read now. */
  const open = useCallback(() => {
    setLoading(true);
    void refresh();
  }, [refresh]);

  // When active category tab changes, fetch matching notifications
  // `loading` is set here (an event), not inside fetchList: the mount effect then sets no state synchronously (11-06,
  // the V2-11 React Compiler waiver removed; `loading` starts true for the first load).
  const selectCategory = useCallback((cat: FilterCategory) => {
    setActiveCategory(cat);
    setLoading(true);
    fetchList(cat);
  }, [fetchList]);

  // Optimistic mark as read
  const markAsRead = useCallback(async (id: string) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, is_read: true, read_at: new Date().toISOString() } : n))
    );
    setUnreadCount((c) => Math.max(0, c - 1));

    startTransition(async () => {
      await markNotificationRead(id);
    });
  }, []);

  // Optimistic mark all as read
  const markAllAsRead = useCallback(async () => {
    setNotifications((prev) =>
      prev.map((n) => ({ ...n, is_read: true, read_at: new Date().toISOString() }))
    );
    setUnreadCount(0);

    startTransition(async () => {
      await markAllNotificationsRead(activeCategory === "all" ? undefined : activeCategory);
    });
  }, [activeCategory]);

  return {
    notifications,
    unreadCount,
    loading,
    activeCategory,
    selectCategory,
    markAsRead,
    markAllAsRead,
    open,
  };
}
