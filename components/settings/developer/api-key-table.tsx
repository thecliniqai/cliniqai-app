"use client";

import React from "react";
import { Key, Plus, Trash2 } from "lucide-react";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { ApiKeyItem } from "@/features/api-keys/actions";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";

export interface ApiKeyTableProps {
  keys: ApiKeyItem[];
  onCreateKey: () => void;
  onRevokeKey: (key: ApiKeyItem) => void;
  isLoading?: boolean;
}

/** CLQ-40: the date in the clinic's zone, never the browser's. */
function formatDate(isoString: string, timeZone: string): string {
  return Number.isNaN(Date.parse(isoString)) ? isoString : clinicDateText(isoString, timeZone);
}

function formatRelativeTime(isoString: string | null): string {
  if (!isoString) return "Never";
  try {
    const diffMs = Date.now() - new Date(isoString).getTime();
    const diffMins = Math.floor(diffMs / 60000);
    if (diffMins < 1) return "Just now";
    if (diffMins < 60) return `${diffMins}m ago`;
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays}d ago`;
  } catch {
    return "Never";
  }
}

export function ApiKeyTable({
  keys,
  onCreateKey,
  onRevokeKey,
  isLoading = false,
}: ApiKeyTableProps) {
  const timeZone = useClinicTimeZone();
  const activeKeys = keys.filter((k) => !k.revokedAt);
  const revokedKeys = keys.filter((k) => Boolean(k.revokedAt));
  const allKeys = [...activeKeys, ...revokedKeys];

  return (
    <div id="api-keys" className="rounded-xl border border-border bg-surface shadow-theme-xs overflow-hidden">
      {/* Card Header (Primary Visual Anchor per 06-UI-SPEC.md §1.1) */}
      <div className="p-6 border-b border-border flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-accent-subtle text-accent flex items-center justify-center shrink-0">
              <Key className="w-4 h-4" />
            </div>
            <h2 className="text-xl font-semibold text-fg tracking-tight">
              API keys
            </h2>
          </div>
          <p className="text-sm text-fg-muted mt-1">
            Keys for the voice bot and other services. Each key holds only the scopes you choose.
          </p>
        </div>

        <Button
          onClick={onCreateKey}
          variant="primary"
          size="md"
          className="shrink-0 font-medium"
          startIcon={<Plus className="w-4 h-4" />}
        >
          Create API key
        </Button>
      </div>

      {/* Content */}
      {allKeys.length === 0 ? (
        <EmptyState
          icon={<Key className="w-6 h-6 text-fg-subtle" />}
          title="No API keys yet"
          description="Create a key for your voice bot to read free slots and book, reschedule and cancel appointments."
          action={
            <Button
              onClick={onCreateKey}
              variant="primary"
              size="md"
              startIcon={<Plus className="w-4 h-4" />}
            >
              Create API key
            </Button>
          }
        />
      ) : (
        <TableContainer className="rounded-none border-0 shadow-none">
          <Table>
            <TableHeader className="bg-sunken/60">
              <TableRow>
                <TableHead className="text-xs font-semibold text-fg-secondary">Name</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Key</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Scopes</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Created</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Expires</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Last Used</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Requests Today</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Status</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {allKeys.map((key) => {
                const isRevoked = Boolean(key.revokedAt);
                return (
                  <TableRow
                    key={key.id}
                    className={isRevoked ? "opacity-60 bg-surface-soft/50" : undefined}
                  >
                    <TableCell className="font-semibold text-sm text-fg">
                      {key.name}
                    </TableCell>

                    <TableCell>
                      {/* 12A-05: the last four characters only; the key itself is shown once, at create. */}
                      <span
                        data-testid="api-key-last4"
                        className="font-mono text-xs font-semibold px-2 py-0.5 rounded bg-accent-subtle text-accent border border-accent-border tabular-nums inline-block"
                      >
                        clq_live_…{key.last4 ?? "????"}
                      </span>
                    </TableCell>

                    <TableCell>
                      <div className="flex flex-wrap gap-1 max-w-xs">
                        {key.scopes.length === 0 ? (
                          <span className="text-xs text-fg-subtle">None (created before scopes)</span>
                        ) : (
                          key.scopes.map((s) => (
                            <span
                              key={s}
                              className="inline-block px-2 py-0.5 text-caption font-mono font-medium rounded bg-surface-muted text-fg-secondary border border-border"
                            >
                              {s}
                            </span>
                          ))
                        )}
                      </div>
                    </TableCell>

                    <TableCell className="text-sm text-fg-secondary tabular-nums">
                      {formatDate(key.createdAt, timeZone)}
                    </TableCell>

                    <TableCell className="text-sm text-fg-secondary tabular-nums">
                      {formatDate(key.expiresAt, timeZone)}
                    </TableCell>

                    <TableCell className="text-sm text-fg-secondary tabular-nums">
                      {formatRelativeTime(key.lastUsedAt)}
                    </TableCell>

                    <TableCell className="text-sm text-fg-secondary font-medium tabular-nums">
                      {key.todayRequestCount.toLocaleString()} reqs
                    </TableCell>

                    <TableCell>
                      {isRevoked ? (
                        <Badge color="error" size="sm">
                          Revoked
                        </Badge>
                      ) : key.expired ? (
                        <Badge color="gray" size="sm">
                          Expired
                        </Badge>
                      ) : (
                        <Badge color="success" size="sm">
                          Active
                        </Badge>
                      )}
                    </TableCell>

                    <TableCell className="text-right">
                      {!isRevoked ? (
                        <button
                          onClick={() => onRevokeKey(key)}
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-danger-fg hover:bg-danger-bg px-3 py-1.5 rounded-lg transition-colors cursor-pointer"
                          aria-label={`Revoke API key ${key.name}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Revoke Key</span>
                        </button>
                      ) : (
                        <span className="text-xs text-fg-subtle italic">Revoked</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </div>
  );
}
