"use client";

import React from "react";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { DialogTitle } from "@/components/ui/dialog";
import Link from "next/link";
import {
  X,
  CheckCheck,
  Stethoscope,
  Users,
  Receipt,
  AlertCircle,
  BellOff,
  ChevronRight,
  ExternalLink,
} from "lucide-react";
import { InAppNotificationItem, NotificationCategory } from "@/lib/db/types";
import { FilterCategory } from "./use-notifications";

interface NotificationDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  notifications: InAppNotificationItem[];
  unreadCount: number;
  loading: boolean;
  activeCategory: FilterCategory;
  onSelectCategory: (category: FilterCategory) => void;
  onMarkAsRead: (id: string) => void;
  onMarkAllAsRead: () => void;
}

function formatRelativeTime(isoString: string): string {
  try {
    const diffMs = Date.now() - new Date(isoString).getTime();
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 60) return "Just now";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDays = Math.floor(diffHr / 24);
    if (diffDays === 1) return "Yesterday";
    return `${diffDays}d ago`;
  } catch {
    return "";
  }
}

function getCategoryIcon(category: NotificationCategory) {
  switch (category) {
    case "clinical":
      return <Stethoscope className="w-4 h-4 text-accent" />;
    case "queue":
      return <Users className="w-4 h-4 text-success-fg" />;
    case "billing":
      return <Receipt className="w-4 h-4 text-accent-2-fg" />;
    case "system":
    default:
      return <AlertCircle className="w-4 h-4 text-warning-fg" />;
  }
}

function getCategoryBadgeBg(category: NotificationCategory) {
  switch (category) {
    case "clinical":
      return "bg-accent-tint";
    case "queue":
      return "bg-success-bg";
    case "billing":
      return "bg-accent-2-bg";
    case "system":
    default:
      return "bg-warning-bg";
  }
}

export function NotificationDrawer({
  isOpen,
  onClose,
  notifications,
  unreadCount,
  loading,
  activeCategory,
  onSelectCategory,
  onMarkAsRead,
  onMarkAllAsRead,
}: NotificationDrawerProps) {
  if (!isOpen) return null;

  const categories: { key: FilterCategory; label: string }[] = [
    { key: "all", label: "All" },
    { key: "clinical", label: "Clinical" },
    { key: "queue", label: "Queue" },
    { key: "billing", label: "Billing" },
    { key: "system", label: "System" },
  ];

  return (
    <Sheet open onOpenChange={(next) => (next ? undefined : onClose())}>
      <SheetContent placement="right" aria-describedby={undefined} className="flex h-full flex-col">
        {/* Header */}
        <div className="p-4 border-b border-border flex items-center justify-between bg-surface shrink-0">
          <div className="flex items-center gap-2">
            <DialogTitle className="font-sans text-base font-bold text-fg">Notifications</DialogTitle>
            {unreadCount > 0 && (
              <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-accent text-fg-on-accent">
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={onMarkAllAsRead}
                className="text-xs text-accent hover:text-accent-hover hover:underline font-medium flex items-center gap-1 cursor-pointer"
                title="Mark all notifications as read"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                <span>Mark all read</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-fg-subtle hover:text-fg-secondary hover:bg-surface-muted transition-colors cursor-pointer"
              aria-label="Close notification drawer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Filter Category Tabs */}
        <div className="px-4 py-2.5 border-b border-border-subtle bg-sunken flex items-center gap-1.5 overflow-x-auto shrink-0 no-scrollbar">
          {categories.map((cat) => {
            const isSelected = activeCategory === cat.key;
            return (
              <button
                key={cat.key}
                type="button"
                onClick={() => onSelectCategory(cat.key)}
                className={`text-xs px-3 py-1 rounded-full font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  isSelected
                    ? "bg-accent-subtle text-accent font-semibold"
                    : "text-fg-secondary hover:text-fg hover:bg-border/60"
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        {/* Notification List Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {loading && notifications.length === 0 ? (
            <div className="space-y-3">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-16 bg-surface-muted rounded-xl animate-pulse" />
              ))}
            </div>
          ) : notifications.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-8 space-y-3 my-auto">
              <div className="w-12 h-12 rounded-full bg-surface-muted flex items-center justify-center text-fg-subtle">
                <BellOff className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-fg">All caught up</h3>
                <p className="text-xs text-fg-secondary mt-1 max-w-[240px]">
                  You have no unread notifications or pending patient replies.
                </p>
              </div>
            </div>
          ) : (
            notifications.map((item) => {
              const icon = getCategoryIcon(item.category);
              const badgeBg = getCategoryBadgeBg(item.category);
              const relativeTime = formatRelativeTime(item.created_at);

              const content = (
                <div
                  className={`p-3.5 rounded-xl border transition-all flex items-start gap-3 relative ${
                    item.is_read
                      ? "bg-surface border-border hover:border-border-strong"
                      : "bg-accent-tint border-accent-border hover:border-accent-border shadow-2xs"
                  }`}
                >
                  {/* Category icon */}
                  <div
                    className={`w-9 h-9 rounded-full ${badgeBg} flex items-center justify-center shrink-0 mt-0.5`}
                  >
                    {icon}
                  </div>

                  {/* Body text */}
                  <div className="flex-1 min-w-0 pr-2">
                    <div className="flex items-center justify-between gap-1 mb-0.5">
                      <span className="text-xs font-semibold text-fg truncate">
                        {item.title}
                      </span>
                      <span className="text-caption text-fg-subtle shrink-0 font-medium">
                        {relativeTime}
                      </span>
                    </div>

                    <p className="text-xs text-fg-secondary line-clamp-2 leading-relaxed">
                      {item.message}
                    </p>

                    {item.link_url && (
                      <div className="mt-2 inline-flex items-center gap-1 text-caption font-semibold text-accent hover:underline">
                        <span>Open Details</span>
                        <ChevronRight className="w-3 h-3" />
                      </div>
                    )}
                  </div>

                  {/* Unread indicator dot */}
                  {!item.is_read && (
                    <span
                      className="w-2 h-2 rounded-full bg-accent shrink-0 mt-1.5"
                      title="Unread"
                    />
                  )}
                </div>
              );

              if (item.link_url) {
                return (
                  <Link
                    key={item.id}
                    href={item.link_url}
                    onClick={() => {
                      if (!item.is_read) onMarkAsRead(item.id);
                      onClose();
                    }}
                    className="block cursor-pointer"
                  >
                    {content}
                  </Link>
                );
              }

              // 11-06 (jsx-a11y at error): a notification without a link is a button that marks it read (was a clickable div).
              return (
                <button
                  key={item.id}
                  type="button"
                  className="block w-full cursor-pointer text-left"
                  onClick={() => {
                    if (!item.is_read) onMarkAsRead(item.id);
                  }}
                >
                  {content}
                </button>
              );
            })
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
