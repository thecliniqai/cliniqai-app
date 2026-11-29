"use server";

import { revalidatePath } from "next/cache";
import { resolveServiceContext } from "@/lib/auth/context";
import { requireRecentAuth } from "@/lib/auth/recent-auth";
import * as apiKeysService from "./service";
import type { CreateApiKeyResult, ListApiKeysResult } from "./service";
import { markAction } from "@/lib/observability/db-timing";

export type { ApiKeyItem, CreateApiKeyResult, ListApiKeysResult } from "./service";

// Each action authenticates and checks clinic:manage before it reads any input and derives the tenant and actor from
// the session (ADR-0005 D1), then delegates to the server-only service. Failure shapes are unchanged.

function revalidate() {
  try {
    revalidatePath("/settings/integrations");
  } catch {
    // Outside a Next.js request (tests) revalidation is a no-op
  }
}

export async function listApiKeys(): Promise<ListApiKeysResult> {
  await markAction("api_keys.list_api_keys");
  const resolved = await resolveServiceContext("clinic:manage");
  if (!resolved.ok) return { success: false, keys: [], error: resolved.error };
  return apiKeysService.listApiKeys(resolved.ctx);
}

export async function createApiKey(name: string): Promise<CreateApiKeyResult> {
  await markAction("api_keys.create_api_key");
  const resolved = await resolveServiceContext("clinic:manage", "full", { sensitive: "api_keys.create" });
  if (!resolved.ok) return { success: false, error: resolved.error };
  // D-11 (V2-11 11-04): recent authentication.
  const recent = await requireRecentAuth("api_keys.create", "sensitive");
  if (!recent.ok) return { success: false, error: recent.error };
  const result = await apiKeysService.createApiKey(resolved.ctx, name);
  if (result.success) revalidate();
  return result;
}

export async function revokeApiKey(keyId: string): Promise<{ success: boolean; error?: string }> {
  await markAction("api_keys.revoke_api_key");
  const resolved = await resolveServiceContext("clinic:manage", "full", { sensitive: "api_keys.revoke" });
  if (!resolved.ok) return { success: false, error: resolved.error };
  const recent = await requireRecentAuth("api_keys.revoke", "sensitive");
  if (!recent.ok) return { success: false, error: recent.error };
  const result = await apiKeysService.revokeApiKey(resolved.ctx, keyId);
  if (result.success) revalidate();
  return result;
}
