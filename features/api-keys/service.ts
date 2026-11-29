import "server-only";

import crypto from "crypto";
import { assertPerm } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { recordAudit } from "@/lib/audit/audit";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { getTenantToday } from "@/lib/datetime/server";
import { clientErrorMessage } from "@/lib/errors/client-message";
import { API_SCOPES, VOICE_BOT_SCOPES, type ApiScope } from "@/lib/api/contracts/common";

// API key management use-cases (clinic:manage, as before). Tenant and creator come only from `ctx` (ADR-0005 D1).

/** A key as the developer settings list shows it: never the key itself, only its last four characters (12A-05). */
export interface ApiKeyItem {
  id: string;
  name: string;
  /** The last four characters of the key (`clq_live_…abcd`); null for a key created before 12A-05. */
  last4: string | null;
  scopes: ApiScope[];
  createdAt: string;
  expiresAt: string;
  /** Past its expiry when the list was read (refused by the API from then on). */
  expired: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  todayRequestCount: number;
}

export interface CreateApiKeyResult {
  success: boolean;
  /** `rawKey` is returned by this call only (shown once); it is never stored or listed. */
  key?: ApiKeyItem & { rawKey: string };
  error?: string;
}

/** 12A-06a (H-1): what `api_keys.key_hash` holds for a raw key: SHA-256 hex of the SHA-256 hex the API request presents. */
export function storedApiKeyHash(rawKey: string): string {
  const presented = crypto.createHash("sha256").update(rawKey).digest("hex");
  return crypto.createHash("sha256").update(presented).digest("hex");
}

const APPOINTMENT_SCOPES: readonly ApiScope[] = VOICE_BOT_SCOPES;

/** A non-empty set of known scopes that is either an appointments key or a webhooks key (D-11), else null. */
export function normaliseScopes(input: unknown): ApiScope[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const set = new Set<ApiScope>();
  for (const s of input) {
    if (typeof s !== "string" || !(API_SCOPES as readonly string[]).includes(s)) return null;
    set.add(s as ApiScope);
  }
  const scopes = API_SCOPES.filter((s) => set.has(s));
  if (scopes.includes("webhooks:manage") && scopes.some((s) => APPOINTMENT_SCOPES.includes(s))) return null;
  return scopes;
}

const KEY_COLUMNS = "id, name, last4, scopes, created_at, expires_at, last_used_at, revoked_at";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toItem(k: any, todayRequestCount = 0): ApiKeyItem {
  return {
    id: k.id,
    name: k.name,
    last4: k.last4 ?? null,
    scopes: Array.isArray(k.scopes) ? k.scopes : [],
    createdAt: k.created_at,
    expiresAt: k.expires_at,
    expired: Date.parse(k.expires_at) <= Date.now(),
    lastUsedAt: k.last_used_at,
    revokedAt: k.revoked_at,
    todayRequestCount,
  };
}

export type ListApiKeysResult = { success: boolean; keys: ApiKeyItem[]; error?: string };

/**
 * Lists all API keys for the acting clinic tenant, joining today's request count from public.api_key_usage_daily.
 */
export async function listApiKeys(ctx: ServiceContext): Promise<ListApiKeysResult> {
  try {
    assertPerm(ctx.role, "clinic:manage");
    const supabase = ctx.db;

    // Usage is bucketed by the clinic date in the tenant's zone (same rule as `private.api_principal`, V2-03 03-05).
    const { today: todayDate } = await getTenantToday(supabase, ctx.tenantId);

    // 1. Fetch keys
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: keys, error: keysErr } = await (supabase.from("api_keys") as any)
      .select(KEY_COLUMNS)
      .eq("tenant_id", ctx.tenantId)
      .order("created_at", { ascending: false });

    if (keysErr) {
      log.error({ event: "apikeys.list_query.failed", code: errorTag(keysErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, keys: [], error: "Failed to load API keys." };
    }

    // 2. Fetch today's usage counts for all keys in this tenant
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: usageRows } = await (supabase.from("api_key_usage_daily") as any)
      .select("api_key_id, request_count")
      .eq("tenant_id", ctx.tenantId)
      .eq("date", todayDate);

    const usageMap = new Map<string, number>();
    for (const row of usageRows || []) {
      usageMap.set(row.api_key_id, row.request_count || 0);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const items: ApiKeyItem[] = (keys || []).map((k: any) => toItem(k, usageMap.get(k.id) || 0));

    return { success: true, keys: items };
  } catch (err: unknown) {
    log.error({ event: "apikeys.list.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      keys: [],
      error: clientErrorMessage(err, "Access denied or session invalid."),
    };
  }
}

/**
 * Creates a new tenant-scoped API key with the given scopes (D-11). Generates a high-entropy CSPRNG raw key
 * (clq_live_ + 48 hex), stores the SHA-256 of its SHA-256 hex (12A-06a H-1) and last four characters, records an audit event, and returns the raw key
 * for single-reveal display. The creator and the principal membership are the acting member (forced by the database,
 * which also checks that the member holds the permission behind each scope); the key expires after 365 days.
 */
export async function createApiKey(ctx: ServiceContext, name: string, requestedScopes: unknown): Promise<CreateApiKeyResult> {
  try {
    assertPerm(ctx.role, "clinic:manage");

    const cleanName = (name || "").trim();
    if (!cleanName || cleanName.length < 2 || cleanName.length > 80) {
      return { success: false, error: "Key label must be 2 to 80 characters long." };
    }
    const scopes = normaliseScopes(requestedScopes);
    if (!scopes) {
      return { success: false, error: "Choose at least one scope. A webhooks key cannot also hold appointment scopes." };
    }

    const supabase = ctx.db;

    // 1. Generate cryptographic secret
    const rawSecret = crypto.randomBytes(24).toString("hex");
    const rawKey = `clq_live_${rawSecret}`;
    const keyPrefix = rawKey.slice(0, 16); // "clq_live_" + 7 hex characters (stored, never listed since 12A-05)
    // 12A-06a H-1: the request presents sha256(raw key) hex; the table stores the digest of that hex, so the stored value is not a key.
    const keyHash = storedApiKeyHash(rawKey);
    const last4 = rawKey.slice(-4);

    // 2. Insert into public.api_keys
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: newKey, error: insertErr } = await (supabase.from("api_keys") as any)
      .insert({
        tenant_id: ctx.tenantId,
        name: cleanName,
        key_prefix: keyPrefix,
        key_hash: keyHash,
        created_by: ctx.userId,
        scopes,
        last4,
      })
      .select(KEY_COLUMNS)
      .single();

    if (insertErr || !newKey) {
      log.error({ event: "apikeys.create_insert.failed", code: errorTag(insertErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to persist API key record." };
    }

    // 3. Audit trail (D-08, AGENTS.md §10)
    try {
      await recordAudit(ctx, {
        action: "api_key.create",
        entityType: "api_key",
        entityId: newKey.id,
        metadata: {
          reason: `API key created with scopes ${scopes.join(" ")}`,
        },
      });
    } catch (auditErr) {
      log.warn({ event: "apikeys.create_audit.failed", code: errorTag(auditErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
    }

    return {
      success: true,
      key: { ...toItem(newKey), rawKey },
    };
  } catch (err: unknown) {
    log.error({ event: "apikeys.create.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      error: clientErrorMessage(err, "Unable to generate API key."),
    };
  }
}

/**
 * Revokes an API key of the acting tenant immediately, rendering all subsequent API requests invalid.
 */
export async function revokeApiKey(ctx: ServiceContext, keyId: string): Promise<{ success: boolean; error?: string }> {
  try {
    assertPerm(ctx.role, "clinic:manage");

    if (!keyId || typeof keyId !== "string") {
      return { success: false, error: "Valid API key identifier is required." };
    }

    const supabase = ctx.db;
    const nowIso = new Date().toISOString();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: updateErr } = await (supabase.from("api_keys") as any)
      .update({
        revoked_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", keyId)
      .eq("tenant_id", ctx.tenantId);

    if (updateErr) {
      log.error({ event: "apikeys.revoke_update.failed", code: errorTag(updateErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to revoke API key." };
    }

    // Audit log
    try {
      await recordAudit(ctx, {
        action: "api_key.revoke",
        entityType: "api_key",
        entityId: keyId,
        metadata: {
          reason: "API key manually revoked by clinic administrator",
        },
      });
    } catch (auditErr) {
      log.warn({ event: "apikeys.revoke_audit.failed", code: errorTag(auditErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
    }

    return { success: true };
  } catch (err: unknown) {
    log.error({ event: "apikeys.revoke.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      error: clientErrorMessage(err, "Unable to revoke API key."),
    };
  }
}

/** The clinic's API switch (C-3): whether it is on, and whether the caller (the owner only) may change it. */
export interface ApiAccess {
  enabled: boolean;
  canChange: boolean;
}

export async function getApiAccess(ctx: ServiceContext): Promise<{ success: boolean; access?: ApiAccess; error?: string }> {
  try {
    assertPerm(ctx.role, "clinic:manage");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (ctx.db.from("tenant_api_settings") as any)
      .select("api_enabled")
      .eq("tenant_id", ctx.tenantId)
      .maybeSingle();
    if (error) {
      log.error({ event: "apikeys.switch_read.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to load the API setting." };
    }
    return { success: true, access: { enabled: Boolean(data?.api_enabled), canChange: ctx.role === "owner" } };
  } catch (err: unknown) {
    return { success: false, error: clientErrorMessage(err, "Access denied.") };
  }
}

/** Turns the clinic's API on or off (`public.api_v1_set_enabled`: the owner of the active, full clinic only; audited). */
export async function setApiEnabled(ctx: ServiceContext, enabled: boolean): Promise<{ success: boolean; enabled?: boolean; error?: string }> {
  try {
    assertPerm(ctx.role, "clinic:manage");
    if (typeof enabled !== "boolean") return { success: false, error: "Choose on or off." };
    if (ctx.role !== "owner") return { success: false, error: "Only the clinic owner can turn the API on or off." };
    const { data, error } = await ctx.db.rpc("api_v1_set_enabled", { p_tenant_id: ctx.tenantId, p_enabled: enabled });
    if (error) {
      log.error({ event: "apikeys.switch_update.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to change the API setting." };
    }
    return { success: true, enabled: Boolean(data) };
  } catch (err: unknown) {
    log.error({ event: "apikeys.switch.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { success: false, error: clientErrorMessage(err, "Unable to change the API setting.") };
  }
}
