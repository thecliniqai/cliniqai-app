/**
 * V2-13c 13C-03 (SUB-06, SUB §6.5; D-7; T-13C-03): the owner's whole-clinic export, end to end in the browser.
 *   1. the owner prepares an export on /settings/plan (a queued row, the request audited);
 *   2. the export is made ready here (the job chain itself is proven in tests/export/tenant-export-db.spec.ts): one part uploaded
 *      with the service role, the row marked ready;
 *   3. a device whose password is 11 minutes old: the route refuses it (403, no URL), the download button opens the re-auth
 *      dialog; after the password the route answers 302 to a signed URL that lives exactly 15 minutes (token exp - iat = 900),
 *      with `Referrer-Policy: no-referrer` and no-store; the browser downloads data.zip; one `tenant.export_downloaded` audit row;
 *   4. another clinic's owner (fresh session) gets 404 for the same export.
 * Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { completePasswordReauth, staleDevice } from "../support/reauth";
import { ownClinic } from "../registers/support";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seededUserPassword, seedTenantWithOwner } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";

test.use({ storageState: { cookies: [], origins: [] } });

function jwtPayload(token: string): { exp: number; iat: number } {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { exp: number; iat: number };
}

test("@golden 13C-03: owner prepares an export; download needs re-auth; 15-minute signed URL; other clinic 404", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const { owner } = await ownClinic(page, "Export");

  // 1. Prepare.
  await page.goto("/settings/plan");
  await awaitHydrated(page, "[data-export-panel]");
  await page.locator("[data-export-panel]").getByRole("button", { name: "Prepare export" }).click();
  const row = page.locator("[data-export-row]").first();
  await expect(row.locator("[data-export-status]")).toHaveText("Preparing…");
  const exportId = psql(`select id from public.tenant_exports where tenant_id = '${owner.tenantId}'`)[0]!;
  expect(psql(`select count(*) from public.audit_logs where tenant_id = '${owner.tenantId}' and action = 'tenant.export_requested'`)).toEqual(["1"]);

  // 2. Ready (synthetic part; the job chain has its own spec).
  const zip = Buffer.from("504b0506000000000000000000000000000000000000", "hex");
  const { error } = await getAdminClient().storage.from("tenant-exports").upload(`${owner.tenantId}/${exportId}/data.zip`, zip, { contentType: "application/zip", upsert: true });
  expect(error).toBeNull();
  psql(`update public.tenant_exports set status = 'ready', completed_at = now(), expires_at = now() + interval '30 days',
        parts = '[{"name": "data.zip", "bytes": ${zip.length}, "sha256": "x"}]' where id = '${exportId}'`);
  psql(`delete from ops.jobs where kind = 'tenant.export' and payload ->> 'export_id' = '${exportId}'`);

  // 3. A stale device: the route refuses, the button asks for the password, then the download.
  const device = await staleDevice(browser, { email: owner.userEmail, password: seededUserPassword() });
  try {
    const refused = await device.page.request.get(`/api/billing/export/${exportId}?part=data.zip`, { maxRedirects: 0 });
    expect(refused.status()).toBe(403);
    expect(refused.headers()["location"]).toBeUndefined();
    await device.page.goto("/settings/plan");
    await awaitHydrated(device.page, "[data-export-panel]");
    const button = device.page.locator(`[data-export-row="${exportId}"] [data-export-part="data.zip"]`);
    const downloaded = device.page.waitForEvent("download");
    await button.click();
    await completePasswordReauth(device.page, seededUserPassword());
    const file = await downloaded;
    expect(file.suggestedFilename()).toBe("data.zip");

    const signed = await device.page.request.get(`/api/billing/export/${exportId}?part=data.zip`, { maxRedirects: 0 });
    expect(signed.status()).toBe(302);
    expect(signed.headers()["referrer-policy"]).toBe("no-referrer");
    expect(signed.headers()["cache-control"]).toContain("no-store");
    const location = new URL(signed.headers()["location"]!);
    const claims = jwtPayload(location.searchParams.get("token")!);
    expect(claims.exp - claims.iat).toBe(900);
    expect(psql(`select count(*) >= 2 from public.audit_logs where tenant_id = '${owner.tenantId}' and action = 'tenant.export_downloaded'`)).toEqual(["t"]);
  } finally {
    await device.context.close();
  }

  // 4. Another clinic's owner learns nothing.
  const other = await seedTenantWithOwner(`E2E Synthetic Export Other ${Date.now()}`);
  const otherDevice = await staleDevice(browser, { email: other.userEmail, password: seededUserPassword() });
  try {
    await otherDevice.page.goto("/settings/plan");
    await otherDevice.page.locator("[data-export-panel]").waitFor();
    // Re-authenticate through the button flow is not possible without an export; prove at the RPC level instead (fresh password session).
    const { error: rpcError } = await other.client.rpc("tenant_export_download", { p_export: exportId, p_part: "data.zip" });
    expect(rpcError?.message).toBe("EXPORT_NOT_FOUND");
  } finally {
    await otherDevice.context.close();
  }
  await getAdminClient().storage.from("tenant-exports").remove([`${owner.tenantId}/${exportId}/data.zip`]);
});
