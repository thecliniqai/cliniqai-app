// Semgrep fixture (V2-14 F-6).
export async function sweep(db: Db, tenantId: string, id: string, ids: string[]) {
  // ruleid: admin-write-without-tenant
  await db.from("patients").update({ archived: true }).eq("status", "old");

  // ruleid: admin-write-without-tenant
  await db.from("visits").delete().lt("created_at", "2020-01-01");

  // ruleid: admin-write-without-tenant
  await db.schema("billing_internal").from("coupons").update({ status: "paused" });

  // ok: admin-write-without-tenant
  await db.from("patients").update({ archived: true }).eq("tenant_id", tenantId).eq("status", "old");

  // ok: admin-write-without-tenant
  await db.from("visits").delete().eq("id", id);

  // ok: admin-write-without-tenant
  await db.from("visits").update({ status: "done" }).in("id", ids);

  // ok: admin-write-without-tenant
  await db.from("visits").delete().match({ tenant_id: tenantId, status: "draft" });

  // ok: admin-write-without-tenant
  await db.from("visits").select("id").eq("status", "done").eq("tenant_id", tenantId);
}
