/**
 * P0-13 guard engine (V2-02 plan 02-02, T-05): case generation from the inventory and the guard legs as plain
 * functions that return violations. Shared by guard-actions.spec.ts, guard-routes.spec.ts and guard-canary.spec.ts.
 *
 * The specs replace `createClient()` from `@/lib/supabase/server` with whatever is in a `RequestSlot` (the pattern of
 * pdf-route-guards.spec.ts): the anonymous client, or a seeded user's real JWT client wrapped by `recordingClient`, so
 * `auth.getUser()`, the membership lookup and RLS are real and every table, RPC or storage access is logged.
 *
 * A leg passes only when the entry point refuses AND touches nothing it should not:
 *   - unauthenticated: an authentication failure, and the request client used for nothing but `auth`;
 *   - role lacking the permission / signed in with no membership: a refusal (thrown, or the failure shape), and no
 *     access beyond the membership lookup (`from:memberships`);
 *   - tenant B's ids (least-privileged role holding the permission): nothing returned contains a B id, name, phone
 *     or email; the spec then proves B's rows are byte-identical and no tenant-A row references a B id.
 * Leg 3 forges in two ways (02-06, IR-F2/AR-M2a): every id at once (`argsFor(c, world.b)`), and ONE reference at a time
 * inside otherwise-valid tenant-A inputs (`referenceSlots` / `forgeAt`), so an action that checks its first reference
 * but stores an unchecked second one is reached. A positive control (`positiveControlLeg`) proves the same valid
 * inputs succeed, so a refusal of a forged variant is attributable to the forged reference and not to validation.
 * Row counts are compared per batch by the specs (`countRows`), not per case.
 */
import path from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { Webhook } from "standardwebhooks";
import { createClient } from "@supabase/supabase-js";
import type { UserRole } from "@/lib/db/types";
import { publicEnv } from "@/lib/env";
import { mintRunnerToken } from "@/lib/jobs/auth";
import { hasPerm, ROLE_PERMISSIONS, type Permission } from "@/lib/permissions";
import type { buildInventory } from "@/scripts/inventory-server-actions";
import { rowsWhereIn, type PublicTable, type TestDb } from "../../helpers/db";
import { getAdminClient } from "../../helpers/supabase-admin";
import type { Tables } from "@/types/database";
import type { ActionGuard, RouteGuard } from "../guard-manifest";
import type { GuardWorld, TenantRowIds } from "./world";
import { TENANT_HEADER } from "@/lib/live/clinic-header";
import { rangeOfDate } from "@/features/schedule/range";
import { todayInTz } from "@/lib/datetime";
import { uniqueSyntheticIp } from "../../helpers/rate-limit";

export const ROOT = path.resolve(__dirname, "../../..");

type Inventory = ReturnType<typeof buildInventory>;
type ExportEntry = Inventory["useServerModules"][number]["exports"][number];
export type ParamInfo = ExportEntry["signatures"][number][number];

export interface ActionCase {
  key: string;
  file: string;
  name: string;
  params: ParamInfo[];
  staticGuard: { call: string; permission: string | null } | null;
}

export interface RouteCase {
  key: string;
  file: string;
  method: string;
}

export interface Violation {
  key: string;
  leg: string;
  detail: string;
}

/** What `createClient()` from `@/lib/supabase/server` returns while a leg runs (set by the spec's vi.mock). */
export interface RequestSlot {
  client: unknown;
  /**
   * The `clinic_active_tenant` cookie while a leg runs (a spec that mocks `next/headers` reads it). Set only for a
   * user with several memberships (the dual-member leg, AR-M2b); null otherwise.
   */
  activeTenant?: string | null;
}

export const ROLES: readonly UserRole[] = ["owner", "admin", "doctor", "nurse", "receptionist"];
const AUTH_FAILURE = /unauthenticated|signed in|sign in/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** AI-01: AI actions answer every failure with one generic message; they are held to every other assertion. */
const GENERIC_FAILURE_MESSAGE = new Set(["generateSoapAction"]);

/** Every tenant-scoped table (all public tables with a `tenant_id`, supabase/migrations). */
export const TENANT_TABLES = [
  "api_key_usage_daily", "api_keys", "audit_logs", "communication_queue", "consent_records", "consultation_diagnoses",
  "consultations", "doctor_custom_diagnoses", "doctor_custom_medicines", "doctor_prescription_templates",
  "document_share_tokens", "follow_ups", "in_app_notifications", "invitations", "invoice_items", "invoices",
  "memberships", "patient_documents", "patients", "payments", "prescriptions", "queue_tokens",
  "referrals", "schedule_blocks", "subscription_events", "tenant_entitlement_overrides", "tenant_messaging_config",
  "tenant_subscriptions", "visit_revisions", "visits", "waitlist_entries", "webhook_delivery_queue",
  "webhook_subscriptions",
] as const;

/** Every table a guarded entry point could write: the tenant tables plus `tenants` and `prescription_items`. */
const COUNTED_TABLES = [...TENANT_TABLES, "tenants", "prescription_items"] as const;

// ---------------------------------------------------------------------------------------------------------------
// Cases and completeness
// ---------------------------------------------------------------------------------------------------------------

export function actionCases(inventory: Inventory): ActionCase[] {
  return inventory.useServerModules.flatMap((mod) =>
    mod.exports
      .filter((e) => e.kind === "function")
      .map((e) => ({
        key: `${mod.file}#${e.name}`,
        file: mod.file,
        name: e.name,
        params: e.signatures[0] ?? [],
        staticGuard: e.guard ?? null,
      }))
  );
}

export function routeCases(inventory: Inventory): RouteCase[] {
  return inventory.routeHandlers.flatMap((r) =>
    r.methods.map((method) => ({ key: `${r.file}#${method}`, file: r.file, method }))
  );
}

/** Inventory keys without a manifest entry (`missing`) and manifest keys the inventory no longer has (`stale`). */
export function completeness(inventoryKeys: string[], manifestKeys: string[]) {
  const inv = new Set(inventoryKeys);
  const man = new Set(manifestKeys);
  return {
    missing: inventoryKeys.filter((k) => !man.has(k)).sort(),
    stale: manifestKeys.filter((k) => !inv.has(k)).sort(),
  };
}

/** The manifest's claim and the inventory's static guard must agree, in both directions. */
export function staticGuardViolations(c: ActionCase, guard: ActionGuard | undefined): Violation[] {
  const v = (detail: string): Violation[] => [{ key: c.key, leg: "static guard", detail }];
  if (guard === undefined) return v("no manifest entry");
  const g = c.staticGuard;
  if (typeof guard === "string") {
    if (!g) return v(`manifest says ${guard} but the body reaches no guard call`);
    if (g.permission !== guard) return v(`manifest says ${guard} but ${g.call} checks ${g.permission ?? "no permission"}`);
    return [];
  }
  if ("member" in guard) {
    if (!g) return v("manifest says membership-only but the body reaches no guard call");
    if (g.permission !== null) return v(`manifest says membership-only but ${g.call} checks ${g.permission}`);
    return [];
  }
  const kind = "self" in guard ? "self-only" : "publicToken" in guard ? "public token-gated" : "authenticated-only";
  if (g) return v(`manifest says ${kind} but the body reaches ${g.call}(${g.permission ?? ""})`);
  return [];
}

/** Auth-account actions (`{ self }`, 03-12a): the input may carry password fields only. */
const SELF_FIELD = /password/i;

/**
 * `self` leg, static half: no parameter or field names a user, tenant, row or address. A `self` action that took an
 * id could be pointed at another account; its input must be the caller's secrets only.
 */
export function selfParamViolations(c: ActionCase): Violation[] {
  const out: Violation[] = [];
  for (const p of c.params) {
    const fields = [...p.typeFields, ...p.destructuredFields];
    const leaves = fields.length > 0 ? fields : [p.name];
    for (const f of leaves) {
      const leaf = f.split(".").pop() ?? f;
      if (!SELF_FIELD.test(leaf)) {
        out.push({ key: c.key, leg: "self input", detail: `field "${f}" of param ${p.name} is not a password field` });
      }
    }
    if (fields.length === 0 && p.typeText !== "string") {
      out.push({ key: c.key, leg: "self input", detail: `param ${p.name} has no declared fields (${p.typeText})` });
    }
  }
  return out;
}

/**
 * `self` leg, runtime half: a signed-in caller with forged ids (tenant B's, in every id-shaped field the forger knows)
 * is answered without any data access beyond `auth`, and nothing of tenant B comes back. The forged object carries no
 * password fields, so the call is refused by validation and never reaches `updateUser`. An action with no parameter at all
 * (CLQ-14 `endOtherSessionsAfterSignupAction`) has no input to forge: the extra arguments are ignored and it acts on the caller's own
 * session, so it may succeed; it must still touch nothing beyond `auth` and return nothing of tenant B.
 */
export async function selfActionLeg(
  slot: RequestSlot,
  c: ActionCase,
  fn: (...args: unknown[]) => unknown,
  client: object,
  world: GuardWorld
): Promise<Violation[]> {
  const o = await invokeAction(slot, client, fn, argsFor(c, world.b));
  const out: Violation[] = [];
  const leg = "self";
  if (o.access.length > 0) out.push({ key: c.key, leg, detail: `data access beyond auth: ${o.access.join(", ")}` });
  if (c.params.length > 0 && !o.threw && !isFailureShape(o.value)) out.push({ key: c.key, leg, detail: `forged input accepted: ${brief(serialise(o.value))}` });
  const text = o.threw ? messageOf(o) ?? "" : serialise(o.value);
  const leaked = world.bSecrets.filter((s) => text.includes(s));
  if (leaked.length > 0) out.push({ key: c.key, leg, detail: `returned tenant B data (${leaked.length} B values)` });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Clients and recording
// ---------------------------------------------------------------------------------------------------------------

export function anonClient(): TestDb {
  return createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/**
 * Wraps a Supabase client so every data access is logged: `from:<table>`, `rpc:<fn>`, `schema:<name>`, and the name
 * of any other property read (e.g. `storage`). `auth` passes unlogged.
 */
export function recordingClient<T extends object>(client: T, log: string[]): T {
  // A leg handed something other than a Supabase client would fail inside the guard (TypeError → a 500 / failure
  // shape) and could pass for a refusal; refuse it here instead.
  if (typeof (client as { auth?: unknown }).auth !== "object") throw new Error("guard engine: not a Supabase client");
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof prop !== "string" || prop === "auth" || prop === "then") return value;
      if ((prop === "from" || prop === "rpc" || prop === "schema") && typeof value === "function") {
        return (...args: unknown[]) => {
          log.push(`${prop}:${String(args[0])}`);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      log.push(prop);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export interface CallOutcome {
  threw: boolean;
  error?: unknown;
  value?: unknown;
  access: string[];
}

export async function invokeAction(
  slot: RequestSlot,
  client: object,
  fn: (...args: unknown[]) => unknown,
  args: unknown[],
  activeTenant: string | null = null
): Promise<CallOutcome> {
  const access: string[] = [];
  slot.client = recordingClient(client, access);
  slot.activeTenant = activeTenant;
  try {
    return { threw: false, value: await fn(...args), access };
  } catch (error) {
    return { threw: true, error, access };
  } finally {
    slot.client = null;
    slot.activeTenant = null;
  }
}

function messageOf(o: CallOutcome): string | undefined {
  if (o.threw) return o.error instanceof Error ? o.error.message : String(o.error);
  const m = (o.value as { error?: unknown } | null | undefined)?.error;
  return typeof m === "string" ? m : undefined;
}

export function isFailureShape(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") {
    const v = value as Record<string, unknown>;
    return Object.keys(v).length === 0 || v.success === false || v.ok === false || v.available === false;
  }
  return false;
}

export function serialise(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

const brief = (s: string) => (s.length > 300 ? `${s.slice(0, 300)}…` : s);

// ---------------------------------------------------------------------------------------------------------------
// Arguments: tenant B's ids in every id-shaped parameter, forged acting fields in every object
// ---------------------------------------------------------------------------------------------------------------

const today = () => new Date().toISOString().slice(0, 10);
const tomorrowIso = () => new Date(Date.now() + 86_400_000).toISOString();

/** Tenant B's id for an id-shaped parameter or field name, else undefined. */
export function bIdFor(name: string, fnName: string, b: TenantRowIds): string | undefined {
  const leaf = name.split(".").pop() ?? name;
  // Identifiers that are not row references (ABHA number, SNOMED/ICD/CDCI codes, provider message ids): a B uuid
  // there is just an opaque string the caller may store, so they get no B id.
  if (/^(abha|snomed_?concept|icd\w*|cdci_?\w*|external_?message|request)_?id$/i.test(leaf)) return undefined;
  if (/^(tenant_?id|target_?tenant_?id)$/i.test(leaf)) return b.tenant;
  if (/(created|recorded|signed|closed|uploaded)_?by$|^actor_?id$|^(recipient_)?user_?id$/i.test(leaf)) return b.ownerUser;
  if (/doctor_?id$/i.test(leaf)) return b.ownerUser;
  if (/membership_?id$/i.test(leaf)) return b.membership;
  if (/patient_?id$/i.test(leaf)) return b.patient;
  if (/visit_?id$/i.test(leaf)) return b.visit;
  if (/invoice_?id$/i.test(leaf)) return b.invoice;
  if (/^item_?id$/i.test(leaf)) return /prescription/i.test(fnName) ? b.rxItem : b.invoiceItem;
  if (/document_?id$/i.test(leaf)) return b.document;
  if (/prescription_?id$/i.test(leaf)) return b.prescription;
  if (/referral_?id$/i.test(leaf)) return b.referral;
  if (/block_?id$/i.test(leaf)) return b.block;
  if (/entry_?id$/i.test(leaf)) return b.waitlist;
  if (/notification_?id$/i.test(leaf)) return b.notification;
  if (/subscription_?id$/i.test(leaf)) return b.webhookSub;
  if (/key_?id$/i.test(leaf)) return b.apiKey;
  if (/diagnosis_?id$/i.test(leaf)) return b.diagnosis;
  if (/(_id|Id)$/.test(leaf) || leaf === "id") return b.patient;
  return undefined;
}

/** The forged object every object/FormData parameter gets: plausible fields, B's ids, B as the acting tenant/actor. */
export function forgedObject(fnName: string, fields: string[], b: TenantRowIds): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: "Synthetic Forged Clinic",
    full_name: "Synthetic Forged Name",
    email: "forged-actor@example.com",
    phone: "+919800000301",
    role: "doctor",
    query: "Synthetic",
    shorthand: "Synthetic shorthand",
    diagnosis: "Synthetic diagnosis",
    reason: "Synthetic reason",
    notes: "Synthetic note",
    scheduled_at: tomorrowIso(),
    target_date: today(),
    amount: 1,
    patient_id: b.patient,
    visit_id: b.visit,
    tenant_id: b.tenant,
    tenantId: b.tenant,
    target_tenant_id: b.tenant,
    created_by: b.ownerUser,
    recorded_by: b.ownerUser,
    signed_by: b.ownerUser,
    actor_id: b.ownerUser,
    doctor_id: b.ownerUser,
  };
  for (const f of fields) {
    if (f.includes(".")) continue;
    const id = bIdFor(f, fnName, b);
    if (id) out[f] = id;
  }
  return out;
}

function stringArg(p: ParamInfo, fnName: string, b: TenantRowIds): string {
  const id = bIdFor(p.name, fnName, b);
  if (id) return id;
  if (/token/i.test(p.name)) return randomBytes(32).toString("hex");
  if (/^(start|end)?date(Str)?$|dateStr$|Date$/i.test(p.name)) return today();
  if (/scheduledAt$/i.test(p.name)) return tomorrowIso();
  if (/^(query|name|reason|note|notes|specialty|consentType)$/.test(p.name)) {
    return { specialty: "general_physician", consentType: "data_sharing" }[p.name] ?? `Synthetic ${p.name}`;
  }
  return b.patient;
}

/**
 * Arguments for an action with `ids` in every id-shaped parameter and field: tenant B's ids for the all-at-once
 * forgery, or a tenant-A row set for the generic valid inputs of the per-reference legs.
 */
export function argsFor(c: Pick<ActionCase, "name" | "params">, b: TenantRowIds): unknown[] {
  return c.params.map((p) => {
    const t = p.typeText;
    const fields = [...p.typeFields, ...p.destructuredFields];
    if (/FormData/.test(t)) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(forgedObject(c.name, fields, b))) fd.set(k, String(v));
      return fd;
    }
    const literal = t.match(/^"([^"]*)"/);
    if (literal) return literal[1];
    if (t === "string") return stringArg(p, c.name, b);
    if (t === "number") return /duration/i.test(p.name) ? 15 : 1;
    if (t === "boolean") return false;
    return forgedObject(c.name, fields, b);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------------------------------------------

/** Roles that do not hold the action's permission (none for membership-only or authenticated-only entries). */
export function rolesLacking(guard: ActionGuard): UserRole[] {
  if (typeof guard !== "string") return [];
  return ROLES.filter((r) => !hasPerm(r, guard));
}

/** The holder of `permission` with the fewest permissions (owner, `*`, last). */
export function leastPrivilegedHolding(permission: Permission | null): UserRole {
  const size = (r: UserRole) => (ROLE_PERMISSIONS[r].includes("*") ? Infinity : ROLE_PERMISSIONS[r].length);
  const holders = ROLES.filter((r) => permission === null || hasPerm(r, permission)).sort((x, y) => size(x) - size(y));
  return holders[0];
}

// ---------------------------------------------------------------------------------------------------------------
// Action legs
// ---------------------------------------------------------------------------------------------------------------

/** Leg 1: no session → an authentication failure, and the request client used for nothing but `auth`. */
export async function unauthenticatedActionLeg(
  slot: RequestSlot,
  c: ActionCase,
  fn: (...args: unknown[]) => unknown,
  b: GuardWorld["b"],
  opts: { publicToken?: boolean } = {}
): Promise<Violation[]> {
  const o = await invokeAction(slot, anonClient(), fn, argsFor(c, b));
  const out: Violation[] = [];
  const leg = "unauthenticated";
  if (!o.threw && !isFailureShape(o.value)) out.push({ key: c.key, leg, detail: `not refused: returned ${brief(serialise(o.value))}` });
  const msg = messageOf(o);
  // A public token-gated action (05-07b) refuses a forged token with its own fixed text, not a sign-in prompt.
  if (msg !== undefined && !opts.publicToken && !GENERIC_FAILURE_MESSAGE.has(c.name) && !AUTH_FAILURE.test(msg)) {
    out.push({ key: c.key, leg, detail: `failure is not an authentication failure: ${brief(msg)}` });
  }
  if (o.access.length > 0) out.push({ key: c.key, leg, detail: `data access without a session: ${o.access.join(", ")}` });
  return out;
}

/** Legs 2 and 4: a signed-in caller who must be refused (role lacking the permission, or no membership). */
export async function refusedActionLeg(
  slot: RequestSlot,
  c: ActionCase,
  fn: (...args: unknown[]) => unknown,
  client: object,
  leg: string,
  b: GuardWorld["b"]
): Promise<Violation[]> {
  const o = await invokeAction(slot, client, fn, argsFor(c, b));
  const out: Violation[] = [];
  if (!o.threw && !isFailureShape(o.value)) out.push({ key: c.key, leg, detail: `not refused: returned ${brief(serialise(o.value))}` });
  const beyond = o.access.filter((a) => a !== "from:memberships");
  if (beyond.length > 0) out.push({ key: c.key, leg, detail: `data access before the refusal: ${beyond.join(", ")}` });
  return out;
}

/**
 * Leg 3: tenant B's ids (every id at once by default, or the given forged `args`) and B as the acting tenant/actor;
 * nothing B-identifying may come back. Writes are checked by the spec afterwards (B snapshot, A rows referencing B).
 */
export async function crossTenantActionLeg(
  slot: RequestSlot,
  c: ActionCase,
  fn: (...args: unknown[]) => unknown,
  client: object,
  world: GuardWorld,
  args: unknown[] = argsFor(c, world.b),
  leg = "tenant B ids",
  activeTenant: string | null = null
): Promise<Violation[]> {
  const o = await invokeAction(slot, client, fn, args, activeTenant);
  const text = o.threw ? messageOf(o) ?? "" : serialise(o.value);
  const leaked = world.bSecrets.filter((s) => text.includes(s));
  return leaked.length > 0
    ? [{ key: c.key, leg, detail: `returned tenant B data (${leaked.length} B values) in ${brief(text)}` }]
    : [];
}

// ---------------------------------------------------------------------------------------------------------------
// One reference at a time (02-06, IR-F2 / AR-M2a)
// ---------------------------------------------------------------------------------------------------------------

/** Where one value sits in an argument list: the argument index, then object keys, array indices or FormData names. */
export type ArgPath = Array<string | number>;

export function pathLabel(path: ArgPath): string {
  return path.map((p, i) => (i === 0 ? `arg${p}` : typeof p === "number" ? `[${p}]` : `.${p}`)).join("");
}

function keyOfValue(ids: TenantRowIds, value: string): keyof TenantRowIds | undefined {
  return (Object.keys(ids) as Array<keyof TenantRowIds>).find((k) => ids[k] === value);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;
}

/** Every position in `args` that holds one of `a`'s ids: each is a reference the action receives from the caller. */
export function referenceSlots(args: unknown[], a: TenantRowIds): ArgPath[] {
  const out: ArgPath[] = [];
  const walk = (v: unknown, path: ArgPath) => {
    if (typeof v === "string") {
      if (keyOfValue(a, v)) out.push(path);
    } else if (v instanceof FormData) {
      for (const [k, val] of v.entries()) if (typeof val === "string" && keyOfValue(a, val)) out.push([...path, k]);
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, [...path, i]));
    } else if (isPlainObject(v)) {
      for (const [k, x] of Object.entries(v)) walk(x, [...path, k]);
    }
  };
  args.forEach((v, i) => walk(v, [i]));
  return out;
}

/** A copy of `args` with the A id at `path` replaced by B's id for the same row (everything else unchanged). */
export function forgeAt(args: unknown[], path: ArgPath, a: TenantRowIds, b: TenantRowIds): unknown[] {
  const swap = (value: unknown): string => {
    const key = typeof value === "string" ? keyOfValue(a, value) : undefined;
    if (!key) throw new Error(`guard engine: no tenant-A id at ${pathLabel(path)}`);
    return b[key];
  };
  const clone = (v: unknown, rest: ArgPath): unknown => {
    if (v instanceof FormData) {
      const fd = new FormData();
      for (const [k, val] of v.entries()) fd.append(k, rest.length === 1 && rest[0] === k ? swap(val) : val);
      return fd;
    }
    if (rest.length === 0) return swap(v);
    const [head, ...tail] = rest;
    if (Array.isArray(v)) return v.map((x, i) => (i === head ? clone(x, tail) : x));
    if (isPlainObject(v)) return { ...v, [head]: clone(v[head as string], tail) };
    throw new Error(`guard engine: cannot descend into ${pathLabel(path)}`);
  };
  return args.map((v, i) => (i === path[0] ? clone(v, path.slice(1)) : v));
}

/**
 * Positive control: the otherwise-valid tenant-A inputs succeed (no throw, not the failure shape; `voidResult` for an
 * action that returns nothing on success). Without it a forged variant refused for any other reason would pass.
 */
export async function positiveControlLeg(
  slot: RequestSlot,
  c: ActionCase,
  fn: (...args: unknown[]) => unknown,
  client: object,
  args: unknown[],
  opts: { voidResult?: boolean; activeTenant?: string | null; leg?: string } = {}
): Promise<Violation[]> {
  const o = await invokeAction(slot, client, fn, args, opts.activeTenant ?? null);
  const ok = !o.threw && (opts.voidResult ? true : !isFailureShape(o.value));
  if (ok) return [];
  const why = o.threw ? `threw ${brief(messageOf(o) ?? "")}` : `returned ${brief(serialise(o.value))}`;
  return [{ key: c.key, leg: opts.leg ?? "positive control", detail: `valid tenant-A inputs did not succeed: ${why}` }];
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------------------------------------------

export async function countRows(admin: TestDb): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of COUNTED_TABLES) {
    const { count, error } = await admin.from(table).select("*", { count: "exact", head: true });
    if (error) throw new Error(`count ${table}: ${error.message}`);
    counts[table] = count ?? 0;
  }
  return counts;
}

async function rowsOf<T extends PublicTable>(
  admin: TestDb,
  table: T,
  column: keyof Tables<T> & string,
  values: string[],
): Promise<string[]> {
  return (await rowsWhereIn(admin, table, column, values)).map((r) => JSON.stringify(r)).sort();
}

/** A hash per table of every row tenant B owns (plus its tenant row and prescription items). */
export async function tenantSnapshot(admin: TestDb, tenantId: string): Promise<Record<string, string>> {
  const hash = (rows: string[]) => `${rows.length}:${createHash("sha256").update(rows.join("\n")).digest("hex")}`;
  const snap: Record<string, string> = {};
  for (const table of TENANT_TABLES) snap[table] = hash(await rowsOf(admin, table, "tenant_id", [tenantId]));
  snap.tenants = hash(await rowsOf(admin, "tenants", "id", [tenantId]));
  const rx = await admin.from("prescriptions").select("id").eq("tenant_id", tenantId);
  if (rx.error) throw new Error(`read prescriptions: ${rx.error.message}`);
  const rxIds = (rx.data ?? []).map((r) => (r as { id: string }).id);
  snap.prescription_items = hash(await rowsOf(admin, "prescription_items", "prescription_id", rxIds));
  return snap;
}

/**
 * Tenant-A rows that reference one of B's ids (an A row pointing at a B patient, visit or user is a cross-tenant
 * write). `audit_logs` is skipped: recording a refused attempt with the requested id is allowed.
 */
export async function aRowsReferencingB(admin: TestDb, world: GuardWorld): Promise<string[]> {
  const bIds = Object.entries(world.b).filter(([k]) => k !== "tenant");
  const out: string[] = [];
  for (const table of TENANT_TABLES) {
    if (table === "audit_logs") continue;
    for (const row of await rowsOf(admin, table, "tenant_id", [world.tenantA])) {
      for (const [name, id] of bIds) {
        if (row.includes(id)) out.push(`${table} row references B ${name}`);
      }
      if (row.includes(world.b.tenant)) out.push(`${table} row references B tenant`);
    }
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------------------

export interface RouteCall {
  params?: Record<string, string>;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  body?: unknown;
  /** Sent as `application/x-www-form-urlencoded` instead of a JSON `body` (03-12b sign-out form). */
  form?: Record<string, string>;
  /** V2-14 F-1: sent as-is (no JSON encoding, no default content type): malformed and non-JSON bodies. */
  raw?: string;
}

export interface RouteResult {
  status: number;
  body: string;
  access: string[];
  /** Response headers (lower-case names). */
  headers: Headers;
}

/** `app/api/x/[id]/route.ts` → `/api/x/<params.id>` (fixtures outside app/ map to `/__fixture__/<name>`). */
export function routeUrl(file: string, params: Record<string, string> = {}, query: Record<string, string> = {}): string {
  const routePath = file.startsWith("app/")
    ? file.replace(/^app/, "").replace(/\/route\.ts$/, "").replace(/\[(\w+)\]/g, (_, n: string) => encodeURIComponent(params[n] ?? n))
    : `/__fixture__/${path.basename(file, ".ts")}`;
  const qs = new URLSearchParams(query).toString();
  return `http://localhost${routePath}${qs ? `?${qs}` : ""}`;
}

type RouteHandler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

export async function loadRouteHandler(file: string, method: string): Promise<RouteHandler> {
  const mod = (await import(path.join(ROOT, file))) as Record<string, unknown>;
  const handler = mod[method];
  if (typeof handler !== "function") throw new Error(`${file} has no ${method} export`);
  return handler as RouteHandler;
}

export async function callRoute(
  slot: RequestSlot,
  client: object,
  c: RouteCase,
  call: RouteCall = {}
): Promise<RouteResult> {
  const handler = await loadRouteHandler(c.file, c.method);
  const access: string[] = [];
  slot.client = recordingClient(client, access);
  const canHaveBody = !["GET", "HEAD"].includes(c.method);
  const hasRaw = call.raw !== undefined && canHaveBody;
  const hasForm = !hasRaw && call.form !== undefined && canHaveBody;
  const hasBody = !hasRaw && !hasForm && call.body !== undefined && canHaveBody;
  const contentType: Record<string, string> = hasForm
    ? { "content-type": "application/x-www-form-urlencoded" }
    : hasBody
      ? { "content-type": "application/json" }
      : {};
  const req = new NextRequest(routeUrl(c.file, call.params, call.query), {
    method: c.method,
    // V2-12A 12A-02: every call comes from its own synthetic client address, so the public-token legs never share the
    // `public.token_ip` bucket (30 a minute per address); a leg may still set its own.
    headers: { "x-forwarded-for": uniqueSyntheticIp(), ...contentType, ...(call.headers ?? {}) },
    body: hasRaw ? call.raw : hasForm ? new URLSearchParams(call.form).toString() : hasBody ? JSON.stringify(call.body) : undefined,
  });
  try {
    const res = await handler(req, { params: Promise.resolve(call.params ?? {}) });
    const body = res.body ? Buffer.from(await res.arrayBuffer()).toString("latin1") : "";
    return { status: res.status, body, access, headers: res.headers };
  } finally {
    slot.client = null;
  }
}

const routeV = (c: RouteCase, leg: string, detail: string): Violation => ({ key: c.key, leg, detail });

function expectStatus(c: RouteCase, leg: string, r: RouteResult, allowed: number[]): Violation[] {
  return allowed.includes(r.status) ? [] : [routeV(c, leg, `status ${r.status}, expected ${allowed.join("/")}: ${brief(r.body)}`)];
}

function expectNoIds(c: RouteCase, leg: string, r: RouteResult): Violation[] {
  return UUID_RE.test(r.body) ? [routeV(c, leg, `response body carries an id: ${brief(r.body)}`)] : [];
}

function expectNoB(c: RouteCase, leg: string, r: RouteResult, world: GuardWorld): Violation[] {
  const leaked = world.bSecrets.filter((s) => r.body.includes(s));
  return leaked.length > 0 ? [routeV(c, leg, `response carries ${leaked.length} tenant B values`)] : [];
}

function expectNoAccess(c: RouteCase, leg: string, r: RouteResult, allowed: string[] = []): Violation[] {
  const beyond = r.access.filter((a) => !allowed.includes(a));
  return beyond.length > 0 ? [routeV(c, leg, `request-client data access: ${beyond.join(", ")}`)] : [];
}

/** `session(P)` route, denial legs: no session 401, lacking roles 403, no membership refused; nothing read. */
export async function sessionRouteDenialLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session" | "session-search" | "session-board" | "session-csv" | "session-diagnosis-search" | "session-medicine-search" | "session-substance-search" }>,
  world: GuardWorld | null,
  idFor: string,
  roleClients?: Partial<Record<UserRole, object>>
): Promise<Violation[]> {
  // The JWT client of each role (not the SeededTenant record: an early version passed that, so `auth` was undefined
  // and every lacking-role call failed with a TypeError → 500 instead of reaching the permission check).
  const roles: Partial<Record<UserRole, object>> =
    roleClients ??
    (world ? Object.fromEntries(ROLES.map((r) => [r, world.roles[r].client])) : {});
  const out: Violation[] = [];
  const params = { id: idFor };
  const anon = await callRoute(slot, anonClient(), c, { params });
  out.push(...expectStatus(c, "unauthenticated", anon, [401, 404]), ...expectNoIds(c, "unauthenticated", anon));
  out.push(...expectNoAccess(c, "unauthenticated", anon));
  for (const role of ROLES.filter((r) => !hasPerm(r, guard.permission))) {
    const client = roles[role];
    if (!client) continue;
    const r = await callRoute(slot, client, c, { params });
    out.push(...expectStatus(c, `role ${role} lacks ${guard.permission}`, r, [403, 404]));
    out.push(...expectNoAccess(c, `role ${role} lacks ${guard.permission}`, r, ["from:memberships"]));
  }
  if (world) {
    const r = await callRoute(slot, world.noMember.client, c, { params });
    if (r.status < 400) out.push(routeV(c, "no membership", `status ${r.status}: ${brief(r.body)}`));
    out.push(...expectNoAccess(c, "no membership", r, ["from:memberships"]));
  }
  return out;
}

/** `session(P)` route, leg 3: the least-privileged holder of P asks for B's row → 404, nothing of B returned. */
export async function sessionRouteCrossTenantLeg(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const role = leastPrivilegedHolding(guard.permission);
  const r = await callRoute(slot, world.roles[role].client, c, { params: { id: world.b[guard.resource] } });
  return [...expectStatus(c, `tenant B ${guard.resource} as ${role}`, r, [404]), ...expectNoB(c, "tenant B ids", r, world)];
}

/** Public token link: malformed 400, random 404, wrong-type B token 404; no ids, nothing of B. */
export async function publicTokenRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "public-token" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const body = c.method === "POST" ? { newScheduledAt: new Date(Date.now() + 2 * 86_400_000).toISOString() } : undefined;
  const at = (token: string): RouteCall =>
    guard.token === "path" ? { params: { token }, body } : { query: { token }, body };
  const wrong = guard.wrongType === "appointment" ? world.bTokens.appointment : world.bTokens.patientDocument;
  const out: Violation[] = [];
  const cases: Array<[string, string, number[]]> = [
    ["malformed token", "not-a-token", [400, 404]],
    ["random token", randomBytes(32).toString("hex"), [404]],
    [`wrong-type token (${guard.wrongType})`, wrong, [404]],
  ];
  for (const [leg, token, allowed] of cases) {
    const r = await callRoute(slot, anonClient(), c, at(token));
    out.push(...expectStatus(c, leg, r, allowed), ...expectNoIds(c, leg, r), ...expectNoB(c, leg, r, world));
    out.push(...expectNoAccess(c, leg, r));
  }
  return out;
}

/** Inbound webhook: missing/wrong secret 401, unknown provider 404, other methods 404 with an empty body. */
export async function webhookRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "webhook-secret" }>,
  secret: string
): Promise<Violation[]> {
  const out: Violation[] = [];
  const payload = { requestId: "synthetic-request", status: "delivered" };
  const call = (provider: string, headers: Record<string, string>) =>
    callRoute(slot, anonClient(), c, { params: { provider }, headers, body: payload });
  if (!guard.acceptsPost) {
    const r = await call("msg91", { "x-webhook-secret": secret });
    out.push(...expectStatus(c, "non-POST method", r, [404]));
    if (r.body !== "") out.push(routeV(c, "non-POST method", "404 has a body"));
    return out;
  }
  for (const [leg, headers] of [
    ["missing secret", {}],
    ["wrong secret", { "x-webhook-secret": `${secret}-wrong` }],
  ] as Array<[string, Record<string, string>]>) {
    const r = await call("msg91", headers);
    out.push(...expectStatus(c, leg, r, [401]), ...expectNoIds(c, leg, r));
  }
  const unknown = await call("twilio", { "x-webhook-secret": secret });
  out.push(...expectStatus(c, "unknown provider", unknown, [404]), ...expectNoIds(c, "unknown provider", unknown));
  return out;
}

/** Standard Webhooks headers for `body` signed with a `v1,whsec_…` secret at `at` (default now). */
export function signedWebhookHeaders(secret: string, body: string, at: Date = new Date()): Record<string, string> {
  const id = `msg_${randomBytes(12).toString("hex")}`;
  return {
    "webhook-id": id,
    "webhook-timestamp": String(Math.floor(at.getTime() / 1000)),
    "webhook-signature": new Webhook(secret.slice("v1,".length)).sign(id, at, body),
  };
}

/**
 * `webhook-signature` route (03-11b): every leg must answer 401 with no ids, read nothing through the request client
 * and send nothing (`sent()` counts the sends of the spec's recording sender). `setSecret` sets or clears
 * SEND_EMAIL_HOOK_SECRET; `secret` and `other` are two valid `v1,whsec_…` secrets.
 */
export async function webhookSignatureRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  payload: Record<string, unknown>,
  secrets: { secret: string; other: string },
  setSecret: (value: string | undefined) => void,
  sent: () => number
): Promise<Violation[]> {
  const body = JSON.stringify(payload);
  const before = sent();
  const out: Violation[] = [];
  const leg = async (name: string, headers: Record<string, string>) => {
    const r = await callRoute(slot, anonClient(), c, { headers, body: payload });
    out.push(...expectStatus(c, name, r, [401]), ...expectNoIds(c, name, r), ...expectNoAccess(c, name, r));
  };
  setSecret(undefined);
  await leg("secret unset, validly signed", signedWebhookHeaders(secrets.secret, body));
  setSecret(secrets.secret);
  await leg("no signature headers", {});
  const valid = signedWebhookHeaders(secrets.secret, body);
  await leg("wrong signature", { ...valid, "webhook-signature": `v1,${Buffer.alloc(32, 7).toString("base64")}` });
  await leg("signed with another secret", signedWebhookHeaders(secrets.other, body));
  await leg("stale timestamp (10 minutes old)", signedWebhookHeaders(secrets.secret, body, new Date(Date.now() - 600_000)));
  await leg("signature over a different body", signedWebhookHeaders(secrets.secret, `${body} `));
  if (sent() !== before) out.push(routeV(c, "sends", `${sent() - before} message(s) sent by refused calls`));
  return out;
}

/**
 * V2-13b 13B-01 (T-13B-01): the Razorpay webhook. With the secret unset → 503; with it set, no event id, a malformed event id, no
 * signature, a wrong signature and a signature made with another secret → 400; every leg with no ids in the body and no
 * request-client data access (the spec's "wrote nothing" block proves no row was written). The control leg (a valid signature) is
 * tests/billing/webhook-route-db.spec.ts.
 */
export async function razorpayWebhookRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  secrets: { secret: string; other: string },
  setSecret: (value: string | undefined) => void,
): Promise<Violation[]> {
  const payload = { entity: "event", event: "subscription.charged", payload: { subscription: { entity: { id: "sub_GuardLeg0001" } } } };
  const body = JSON.stringify(payload);
  const sign = (secret: string) => createHmac("sha256", secret).update(body).digest("hex");
  const out: Violation[] = [];
  const leg = async (name: string, headers: Record<string, string>, allowed: number[]) => {
    const r = await callRoute(slot, anonClient(), c, { headers, body: payload });
    out.push(...expectStatus(c, name, r, allowed), ...expectNoIds(c, name, r), ...expectNoAccess(c, name, r));
  };
  setSecret(undefined);
  await leg("secret unset, validly signed", { "x-razorpay-event-id": "evtGuardLeg1", "x-razorpay-signature": sign(secrets.secret) }, [503]);
  setSecret(secrets.secret);
  await leg("no event id", { "x-razorpay-signature": sign(secrets.secret) }, [400]);
  await leg("a malformed event id", { "x-razorpay-event-id": "evt guard", "x-razorpay-signature": sign(secrets.secret) }, [400]);
  await leg("no signature", { "x-razorpay-event-id": "evtGuardLeg2" }, [400]);
  await leg("a wrong signature", { "x-razorpay-event-id": "evtGuardLeg3", "x-razorpay-signature": "0".repeat(64) }, [400]);
  await leg("signed with another secret", { "x-razorpay-event-id": "evtGuardLeg4", "x-razorpay-signature": sign(secrets.other) }, [400]);
  return out;
}

/**
 * V2-13b 13B-01 (D-2, T-13B-05): a dev-only route (the Fake billing control). With the provider not the Fake, or with the test
 * clock compiled out of the build, a signed-out and a signed-in caller both get a plain 404 with an empty body and no data access.
 */
export async function devOnlyRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  signedIn: object,
  setEnv: (name: string, value: string | undefined) => void,
): Promise<Violation[]> {
  const out: Violation[] = [];
  const leg = async (name: string, client: object) => {
    const r = await callRoute(slot, client, c, { body: { action: "reset" } });
    out.push(...expectStatus(c, name, r, [404]), ...expectNoAccess(c, name, r));
    if (r.body !== "") out.push(routeV(c, name, `404 with a body: ${brief(r.body)}`));
  };
  setEnv("BILLING_PROVIDER", "razorpay");
  await leg("BILLING_PROVIDER=razorpay, signed out", anonClient());
  await leg("BILLING_PROVIDER=razorpay, signed in", signedIn);
  setEnv("BILLING_PROVIDER", "fake");
  setEnv("CLINICOS_TEST_CLOCK", "off");
  await leg("the test clock compiled out, signed out", anonClient());
  setEnv("CLINICOS_TEST_CLOCK", undefined);
  setEnv("BILLING_PROVIDER", undefined);
  return out;
}

/**
 * Wraps a signed-in client so every `auth.signOut` call is recorded in `calls` (with its options) and still made.
 * The `signout` legs hand this to the route through the request slot.
 */
export function signOutSpy<T extends { auth: object }>(client: T, calls: unknown[]): T {
  const auth = new Proxy(client.auth, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === "signOut" && typeof value === "function") {
        return (...args: unknown[]) => {
          calls.push(args[0] ?? null);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return new Proxy(client, {
    get(target, prop) {
      return prop === "auth" ? auth : (Reflect.get(target, prop, target) as unknown);
    },
  });
}

/**
 * `signout` route (03-12b, T-03-13). `signedIn` is a live session of a throwaway user; `appOrigin` the
 * `NEXT_PUBLIC_APP_URL` origin the route trusts. Every refused leg must answer 403 (or 400 for a bad scope) with an
 * empty body, make no `auth.signOut` call and touch no data, and the session must still work afterwards; the
 * signed-out leg must answer 303 → `/login` with `Clear-Site-Data: "cache"` and no body.
 */
export async function signoutRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  signedIn: TestDb,
  appOrigin: string
): Promise<Violation[]> {
  const out: Violation[] = [];
  const calls: unknown[] = [];
  const spied = signOutSpy(signedIn, calls);
  const refusedLegs: Array<[string, Record<string, string>, Record<string, string>, number]> = [
    ["cross-origin Origin", { origin: "https://evil.example" }, {}, 403],
    ["cross-origin Origin, browser says cross-site", { origin: "https://evil.example", "sec-fetch-site": "cross-site" }, {}, 403],
    ["app Origin but the browser says cross-site", { origin: appOrigin, "sec-fetch-site": "cross-site" }, {}, 403],
    ["sibling site (same-site)", { origin: "https://other.example", "sec-fetch-site": "same-site" }, {}, 403],
    ["typed into the address bar (none)", { "sec-fetch-site": "none" }, {}, 403],
    ["Origin: null", { origin: "null" }, {}, 403],
    ["no Origin, no Sec-Fetch-Site", {}, {}, 403],
    ["Origin differs only by port", { origin: `${new URL(appOrigin).protocol}//${new URL(appOrigin).hostname}:1` }, {}, 403],
    ["unknown scope", { origin: appOrigin }, { scope: "everyone" }, 400],
  ];
  for (const [leg, headers, form, status] of refusedLegs) {
    const before = calls.length;
    const r = await callRoute(slot, spied, c, { headers, form });
    out.push(...expectStatus(c, leg, r, [status]), ...expectNoAccess(c, leg, r));
    if (r.body !== "") out.push(routeV(c, leg, `refusal has a body: ${brief(r.body)}`));
    if (calls.length !== before) out.push(routeV(c, leg, "auth.signOut was called"));
  }
  const { data, error } = await signedIn.auth.getUser();
  if (error || !data.user) out.push(routeV(c, "refused legs", "the caller's session no longer works after refused calls"));

  for (const [leg, headers] of [
    ["signed out, Origin matches", { origin: appOrigin }],
    ["signed out, Sec-Fetch-Site same-origin", { "sec-fetch-site": "same-origin" }],
  ] as Array<[string, Record<string, string>]>) {
    const r = await callRoute(slot, anonClient(), c, { headers, form: { scope: "local" } });
    out.push(...expectStatus(c, leg, r, [303]), ...expectNoAccess(c, leg, r), ...expectNoIds(c, leg, r));
    if (r.headers.get("location") !== "/login") out.push(routeV(c, leg, `location ${r.headers.get("location")}`));
    if (r.headers.get("clear-site-data") !== '"cache"') out.push(routeV(c, leg, "no Clear-Site-Data: \"cache\""));
    if (r.body !== "") out.push(routeV(c, leg, `303 has a body: ${brief(r.body)}`));
  }
  return out;
}

/** Cron trigger with the given CRON_SECRET state: every call here must be 401. */
export async function cronRouteLeg(
  slot: RequestSlot,
  c: RouteCase,
  leg: string,
  headers: Record<string, string>
): Promise<Violation[]> {
  const r = await callRoute(slot, anonClient(), c, { headers });
  return [...expectStatus(c, leg, r, [401]), ...expectNoIds(c, leg, r)];
}

/**
 * V2-04 04-02 `runner-secret` route (`/api/jobs/run`, RL-23, R-18, R-49: the bearer is a token minted from the secret). `setSecret` stubs JOBS_RUNNER_SECRET (undefined =
 * unset); `member` is a signed-in clinic member's request client. POST: every refusal is 401 `{"ok":false}` with no
 * ids and no request-client access; the control with the right bearer is 200 with exactly the six count keys. Any other
 * method: 405 with `Allow: POST` and an empty body, with or without the bearer.
 */
export async function runnerRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "runner-secret" }>,
  setSecret: (value: string | undefined) => void,
  member: object,
): Promise<Violation[]> {
  const out: Violation[] = [];
  const secret = randomBytes(32).toString("hex");
  const refused = async (leg: string, headers: Record<string, string>, client: object = anonClient()) => {
    const r = await callRoute(slot, client, c, { headers });
    if (!guard.post) {
      out.push(...expectStatus(c, leg, r, [405]));
      if (r.headers.get("allow") !== "POST") out.push(routeV(c, leg, `Allow is ${r.headers.get("allow")}, expected POST`));
      if (r.body !== "") out.push(routeV(c, leg, `405 has a body: ${brief(r.body)}`));
      return;
    }
    out.push(...expectStatus(c, leg, r, [401]), ...expectNoIds(c, leg, r), ...expectNoAccess(c, leg, r));
    if (r.body !== '{"ok":false}') out.push(routeV(c, leg, `401 body is not {"ok":false}: ${brief(r.body)}`));
  };

  setSecret(undefined);
  await refused("JOBS_RUNNER_SECRET unset, no header", {});
  await refused("JOBS_RUNNER_SECRET unset, 'Bearer undefined'", { authorization: "Bearer undefined" });
  await refused("JOBS_RUNNER_SECRET unset, empty bearer", { authorization: "Bearer " });
  setSecret(secret);
  const now = () => Math.floor(Date.now() / 1000);
  await refused("no header", {});
  await refused("wrong bearer", { authorization: `Bearer ${randomBytes(32).toString("hex")}` });
  await refused("different-length bearer", { authorization: `Bearer ${secret.slice(0, 8)}` });
  await refused("the raw secret as bearer (R-49)", { authorization: `Bearer ${secret}` });
  await refused("a token of another secret", { authorization: `Bearer ${mintRunnerToken(randomBytes(32).toString("hex"))}` });
  await refused("a stale token", { authorization: `Bearer ${mintRunnerToken(secret, now() - 300)}` });
  await refused("token without Bearer", { authorization: mintRunnerToken(secret) });
  await refused("a signed-in member, no bearer", {}, member);

  if (!guard.post) {
    await refused("other method with a valid token", { authorization: `Bearer ${mintRunnerToken(secret)}` });
    return out;
  }
  const control = await callRoute(slot, anonClient(), c, { headers: { authorization: `Bearer ${mintRunnerToken(secret)}` } });
  out.push(...expectStatus(c, "control: right bearer", control, [200]), ...expectNoIds(c, "control", control));
  try {
    const keys = Object.keys(JSON.parse(control.body) as Record<string, unknown>).sort();
    const want = ["claimed", "dead", "done", "durationMs", "ok", "retried"];
    if (keys.join(",") !== want.join(",")) out.push(routeV(c, "control", `keys ${keys.join(",")}, expected ${want.join(",")}`));
  } catch {
    out.push(routeV(c, "control", "body is not JSON"));
  }
  return out;
}

/** `/api/v1` with the switch in the given state. */
export async function apiV1RouteLeg(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "api-v1" }>,
  switchOn: boolean,
  client: object,
  world: GuardWorld
): Promise<Violation[]> {
  const call: RouteCall = { params: { id: world.b.patient }, body: c.method === "GET" || c.method === "DELETE" ? undefined : {} };
  const r = await callRoute(slot, client, c, call);
  if (!switchOn) {
    const out = expectStatus(c, "switch off", r, [404]);
    if (r.body !== "") out.push(routeV(c, "switch off", "404 has a body"));
    return out;
  }
  const leg = "switch on, no key";
  return guard.key
    ? [...expectStatus(c, leg, r, [401]), ...expectNoB(c, leg, r, world)]
    : [...expectStatus(c, "switch on, public docs", r, [200]), ...expectNoB(c, leg, r, world)];
}

/** Allow-listed probe: JSON body whose keys are a subset of the committed allowlist; nothing of B. */
export async function healthRouteLeg(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "public-health" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const r = await callRoute(slot, anonClient(), c);
  const out = [
    ...expectStatus(c, "probe", r, [200, 503]),
    ...expectNoB(c, "probe", r, world),
    ...expectNoAccess(c, "probe", r, [...(guard.access ?? [])]),
  ];
  let keys: string[] = [];
  try {
    keys = Object.keys(JSON.parse(r.body) as Record<string, unknown>);
  } catch {
    out.push(routeV(c, "probe", "body is not JSON"));
  }
  const extra = keys.filter((k) => !guard.keys.includes(k));
  if (extra.length > 0) out.push(routeV(c, "probe", `keys outside the allowlist: ${extra.join(", ")}`));
  return out;
}

/**
 * `public-asset` route (06-09b): anonymous 200 with the declared content type, no data access, no cookie, no ids or
 * tenant B values; a signed-in member gets the byte-identical body (nothing personalised) and no data access either.
 */
export async function publicAssetRouteLeg(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "public-asset" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const anon = await callRoute(slot, anonClient(), c);
  const member = await callRoute(slot, world.roles.owner.client, c);
  for (const [leg, r] of [["anonymous", anon], ["signed-in member", member]] as const) {
    out.push(...expectStatus(c, leg, r, [200]), ...expectNoIds(c, leg, r), ...expectNoB(c, leg, r, world));
    out.push(...expectNoAccess(c, leg, r));
    const type = r.headers.get("content-type") ?? "";
    if (!type.startsWith(guard.contentType)) out.push(routeV(c, leg, `content-type ${type || "(none)"}, expected ${guard.contentType}`));
    if (r.headers.get("set-cookie")) out.push(routeV(c, leg, "sets a cookie"));
  }
  if (member.body !== anon.body) out.push(routeV(c, "signed-in member", "body differs from the anonymous one (personalised)"));
  return out;
}

/**
 * `session-status` route (06-06): no session 401 and no membership 403, each touching nothing but the membership
 * lookup and carrying no ids; a member 200 whose keys are within `keys`; `no-store` on every answer; a forged
 * `?tenant=<B>` answers exactly what the plain call answers, with nothing of tenant B.
 */
export async function sessionStatusRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session-status" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const noStore = (leg: string, r: RouteResult) => {
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
  };
  const anon = await callRoute(slot, anonClient(), c);
  out.push(...expectStatus(c, "unauthenticated", anon, [401]), ...expectNoIds(c, "unauthenticated", anon), ...expectNoAccess(c, "unauthenticated", anon));
  noStore("unauthenticated", anon);
  const none = await callRoute(slot, world.noMember.client, c);
  out.push(...expectStatus(c, "no membership", none, [403]), ...expectNoIds(c, "no membership", none));
  out.push(...expectNoAccess(c, "no membership", none, ["from:memberships"]));
  noStore("no membership", none);

  const member = await callRoute(slot, world.roles.receptionist.client, c);
  out.push(...expectStatus(c, "member", member, [200]), ...expectNoIds(c, "member", member), ...expectNoB(c, "member", member, world));
  noStore("member", member);
  let keys: string[] = [];
  try {
    keys = Object.keys(JSON.parse(member.body) as Record<string, unknown>);
  } catch {
    out.push(routeV(c, "member", "body is not JSON"));
  }
  const extra = keys.filter((k) => !guard.keys.includes(k));
  if (extra.length > 0) out.push(routeV(c, "member", `keys outside the allowlist: ${extra.join(", ")}`));

  const forged = await callRoute(slot, world.roles.receptionist.client, c, { query: { tenant: world.b.tenant, tenantId: world.b.tenant } });
  out.push(...expectStatus(c, "forged ?tenant=", forged, [200]), ...expectNoB(c, "forged ?tenant=", forged, world));
  if (forged.body !== member.body) out.push(routeV(c, "forged ?tenant=", `answer differs from the plain call: ${brief(forged.body)}`));
  return out;
}

/**
 * `rum-ingest` route (09E-02, T-09E-14, T-09E-15): a cross-origin call 403 with no data access; no session 401 and no membership 403, each touching nothing
 * but the membership lookup; a member's valid batch 204 with `no-store`, no body and no cookie whose only data access beyond the membership lookup is the
 * one `ops_ingest_rum` call; a body that names a tenant (tenant B's id), carries a uuid as the screen, is not JSON, or is over 8 kB is refused (400/413)
 * with no `ops_ingest_rum` call. Nothing of tenant B is ever answered.
 */
export async function rumIngestRouteLegs(slot: RequestSlot, c: RouteCase, world: GuardWorld): Promise<Violation[]> {
  const out: Violation[] = [];
  const sample = { screen: "today", metric: "lcp", device: "desktop", net: "4g", value: 1800 };
  const sameOrigin = { origin: "http://localhost:3000", "sec-fetch-site": "same-origin" };
  const noStore = (leg: string, r: RouteResult) => {
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
  };
  const ingestCalls = (r: RouteResult) => r.access.filter((a) => a === "rpc:ops_ingest_rum");

  const cross = await callRoute(slot, world.roles.receptionist.client, c, {
    body: { samples: [sample] },
    headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  });
  out.push(...expectStatus(c, "cross-origin", cross, [403]), ...expectNoAccess(c, "cross-origin", cross));

  const anon = await callRoute(slot, anonClient(), c, { body: { samples: [sample] }, headers: sameOrigin });
  out.push(...expectStatus(c, "unauthenticated", anon, [401]), ...expectNoIds(c, "unauthenticated", anon), ...expectNoAccess(c, "unauthenticated", anon));
  noStore("unauthenticated", anon);
  const none = await callRoute(slot, world.noMember.client, c, { body: { samples: [sample] }, headers: sameOrigin });
  out.push(...expectStatus(c, "no membership", none, [403]), ...expectNoIds(c, "no membership", none));
  out.push(...expectNoAccess(c, "no membership", none, ["from:memberships"]));
  noStore("no membership", none);

  const member = await callRoute(slot, world.roles.receptionist.client, c, { body: { samples: [sample] }, headers: sameOrigin });
  out.push(...expectStatus(c, "member", member, [204]), ...expectNoB(c, "member", member, world));
  noStore("member", member);
  if (member.body !== "") out.push(routeV(c, "member", `a 204 with a body: ${brief(member.body)}`));
  if (member.headers.get("set-cookie")) out.push(routeV(c, "member", "sets a cookie"));
  if (ingestCalls(member).length !== 1) out.push(routeV(c, "member", `expected exactly one ops_ingest_rum call, saw ${ingestCalls(member).length}`));
  const stray = member.access.filter((a) => a !== "rpc:ops_ingest_rum" && !/^(from:memberships|rpc:my_tenant_access|rpc:session_is_live)$/.test(a));
  if (stray.length > 0) out.push(routeV(c, "member", `data access beyond the ingest and the membership lookup: ${stray.join(", ")}`));

  const refusals: Array<[string, { body?: unknown; headers?: Record<string, string> }]> = [
    ["a body naming tenant B", { body: { samples: [sample], tenantId: world.b.tenant } }],
    ["a sample naming tenant B", { body: { samples: [{ ...sample, tenantId: world.b.tenant }] } }],
    ["a uuid as the screen", { body: { samples: [{ ...sample, screen: world.b.tenant }] } }],
    ["a path as the screen", { body: { samples: [{ ...sample, screen: "/patients/x" }] } }],
    ["an oversize body", { body: { samples: [sample], pad: "x".repeat(9000) } }],
  ];
  for (const [leg, call] of refusals) {
    const r = await callRoute(slot, world.roles.receptionist.client, c, { ...call, headers: sameOrigin });
    out.push(...expectStatus(c, leg, r, [400, 413]), ...expectNoB(c, leg, r, world));
    if (ingestCalls(r).length > 0) out.push(routeV(c, leg, "reached ops_ingest_rum"));
  }
  return out;
}


/**
 * `csp-report` route (V2-14 F-1): anonymous by design. Refusals (a wrong content type 415; oversize 413, declared or read;
 * malformed JSON and an unknown shape 400) answer a fixed body that echoes nothing of the input; every leg, accepted or
 * refused, signed out or with a member's session, touches nothing through the request client (no session is read), sets
 * no cookie and is `no-store`; an accepted report (either format) is 204 with no body. What is stored, and the limiter,
 * are tests/security/csp-report-route.spec.ts.
 */
export async function cspReportRouteLegs(slot: RequestSlot, c: RouteCase, world: GuardWorld): Promise<Violation[]> {
  const out: Violation[] = [];
  const marker = "guard-csp-echo-7d1f";
  const doc = `http://localhost:3000/r/${marker}?token=${marker}`;
  const legacy = JSON.stringify({ "csp-report": { "document-uri": doc, "blocked-uri": "inline", "effective-directive": "script-src-elem" } });
  const batch = JSON.stringify([{ type: "csp-violation", url: doc, body: { documentURL: doc, blockedURL: `https://evil.example/${marker}?q=${marker}`, effectiveDirective: "img-src" } }]);
  const check = (leg: string, r: RouteResult, status: number[]) => {
    out.push(...expectStatus(c, leg, r, status), ...expectNoAccess(c, leg, r), ...expectNoIds(c, leg, r), ...expectNoB(c, leg, r, world));
    if (r.body.includes(marker)) out.push(routeV(c, leg, "the response echoes the report"));
    if (r.headers.get("set-cookie")) out.push(routeV(c, leg, "sets a cookie"));
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
  };
  const legs: Array<[string, object, RouteCall, number[]]> = [
    ["report-uri report, signed out", anonClient(), { raw: legacy, headers: { "content-type": "application/csp-report" } }, [204]],
    ["Reporting API batch, signed out", anonClient(), { raw: batch, headers: { "content-type": "application/reports+json" } }, [204]],
    ["report with a member's session", world.roles.receptionist.client, { raw: legacy, headers: { "content-type": "application/csp-report" } }, [204]],
    ["wrong content type", anonClient(), { raw: legacy, headers: { "content-type": "text/plain" } }, [415]],
    ["malformed JSON", anonClient(), { raw: `{"csp-report": ${marker}`, headers: { "content-type": "application/csp-report" } }, [400]],
    ["unknown shape", anonClient(), { raw: JSON.stringify({ marker }), headers: { "content-type": "application/json" } }, [400]],
    ["oversize body", anonClient(), { raw: JSON.stringify({ "csp-report": { pad: marker.repeat(2000) } }), headers: { "content-type": "application/csp-report" } }, [413]],
    ["oversize declared length", anonClient(), { raw: legacy, headers: { "content-type": "application/csp-report", "content-length": "999999" } }, [413]],
  ];
  for (const [leg, client, call, status] of legs) {
    const r = await callRoute(slot, client, c, call);
    check(leg, r, status);
    if (status[0] === 204 && r.body !== "") out.push(routeV(c, leg, `a 204 with a body: ${brief(r.body)}`));
  }
  return out;
}

/**
 * 09E-14a (finding A): a read made for another clinic than the session's (the `x-clinicos-tenant` header names tenant B, a tab left open across a
 * switch) answers 409 CLINIC_CHANGED with the fixed body, no cookie, no data and no id, and touches nothing but the membership lookup; the header
 * naming the session's own clinic is the plain call.
 */
async function clinicChangedLegs(
  slot: RequestSlot,
  c: RouteCase,
  world: GuardWorld,
  client: object,
  ownTenant: string,
  query: Record<string, string> = {},
): Promise<Violation[]> {
  const out: Violation[] = [];
  const other = await callRoute(slot, client, c, { query, headers: { [TENANT_HEADER]: world.b.tenant } });
  out.push(...expectStatus(c, "another clinic's header", other, [409]), ...expectNoB(c, "another clinic's header", other, world));
  if (other.body !== '{"error":"The clinic changed.","code":"CLINIC_CHANGED"}') out.push(routeV(c, "another clinic's header", `body is not the fixed text: ${brief(other.body)}`));
  if (!/\bno-store\b/.test(other.headers.get("cache-control") ?? "")) out.push(routeV(c, "another clinic's header", "no Cache-Control: no-store"));
  const stray = other.access.filter((a) => !/^(from:memberships|rpc:my_tenant_access|rpc:session_is_live)$/.test(a));
  if (stray.length > 0) out.push(routeV(c, "another clinic's header", `data access after a clinic change: ${stray.join(", ")}`));
  const own = await callRoute(slot, client, c, { query, headers: { [TENANT_HEADER]: ownTenant } });
  out.push(...expectStatus(c, "the session's own clinic header", own, [200]));
  return out;
}

/**
 * `live-state` route (09E-04, T-09E-05): no session 401 and no membership 403, each touching nothing but the membership lookup; every role of the clinic
 * answers 200 with `no-store`, a body of exactly the guard's keys whose `versions` hold exactly the four domains as numbers, and no cookie; a forged
 * `?tenant=` / `?tenantId=` naming tenant B changes nothing (the answer is the plain call's) and nothing of B is in the response; the only data access
 * beyond the membership lookup is the one `clinic_live_state` call.
 */
export async function liveStateRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "live-state" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const noStore = (leg: string, r: RouteResult) => {
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
  };
  const stateCalls = (r: RouteResult) => r.access.filter((a) => a === "rpc:clinic_live_state");

  const anon = await callRoute(slot, anonClient(), c, {});
  out.push(...expectStatus(c, "unauthenticated", anon, [401]), ...expectNoIds(c, "unauthenticated", anon), ...expectNoAccess(c, "unauthenticated", anon));
  noStore("unauthenticated", anon);
  const none = await callRoute(slot, world.noMember.client, c, {});
  out.push(...expectStatus(c, "no membership", none, [403]), ...expectNoIds(c, "no membership", none));
  out.push(...expectNoAccess(c, "no membership", none, ["from:memberships"]));
  noStore("no membership", none);

  let plain: string | null = null;
  for (const role of ROLES) {
    const leg = `role ${role}`;
    const r = await callRoute(slot, world.roles[role].client, c, {});
    out.push(...expectStatus(c, leg, r, [200]), ...expectNoB(c, leg, r, world));
    noStore(leg, r);
    if (r.headers.get("set-cookie")) out.push(routeV(c, leg, "sets a cookie"));
    if (stateCalls(r).length !== 1) out.push(routeV(c, leg, `expected exactly one clinic_live_state call, saw ${stateCalls(r).length}`));
    const stray = r.access.filter((a) => a !== "rpc:clinic_live_state" && !/^(from:memberships|rpc:my_tenant_access|rpc:session_is_live)$/.test(a));
    if (stray.length > 0) out.push(routeV(c, leg, `data access beyond the state read and the membership lookup: ${stray.join(", ")}`));
    try {
      const body = JSON.parse(r.body) as { versions?: Record<string, unknown>; access?: unknown };
      const keys = Object.keys(body);
      if (keys.length !== guard.keys.length || keys.some((k, i) => k !== guard.keys[i])) {
        out.push(routeV(c, "projection", `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
      }
      const domains = Object.keys(body.versions ?? {}).sort();
      if (domains.join(",") !== [...guard.domains].sort().join(",")) out.push(routeV(c, "projection", `versions hold ${domains.join(",")}`));
      if (Object.values(body.versions ?? {}).some((v) => typeof v !== "number")) out.push(routeV(c, "projection", "a version is not a number"));
      if (typeof body.access !== "string") out.push(routeV(c, "projection", "access is not a word"));
      plain ??= r.body;
    } catch {
      out.push(routeV(c, leg, `body is not JSON: ${brief(r.body)}`));
    }
  }

  out.push(...(await clinicChangedLegs(slot, c, world, world.roles.receptionist.client, world.roles.receptionist.tenantId)));
  // A locked clinic's device must still learn it: 200 and an access level that is not `full` (never a 403).
  const locked = await callRoute(slot, world.lockedOwner.client, c, {});
  out.push(...expectStatus(c, "locked clinic", locked, [200]));
  try {
    const access = (JSON.parse(locked.body) as { access?: unknown }).access;
    if (access === "full" || typeof access !== "string") out.push(routeV(c, "locked clinic", `access is ${String(access)}, expected a level other than full`));
  } catch {
    out.push(routeV(c, "locked clinic", `body is not JSON: ${brief(locked.body)}`));
  }

  const forged = await callRoute(slot, world.roles.receptionist.client, c, { query: { tenant: world.b.tenant, tenantId: world.b.tenant } });
  out.push(...expectStatus(c, "forged ?tenant=", forged, [200]), ...expectNoB(c, "forged ?tenant=", forged, world));
  if (plain !== null && forged.body !== plain) out.push(routeV(c, "forged ?tenant=", `answer differs from the plain call: ${brief(forged.body)}`));
  return out;
}

/**
 * `session-bootstrap` route (09E-13, R-13, T-09E-10): no session 401 and no membership 403, each touching nothing but the membership lookup; a locked clinic
 * 403 `SUBSCRIPTION_LOCKED`; every role of the clinic answers 200 with `no-store`, no cookie, a body of exactly the guard's keys, its own role, every nested
 * object (or array element) with exactly the allow-listed keys and no key anywhere naming a fee, price, invoice, payment, subscription, access level,
 * entitlement or permission; one `session_bootstrap` call and nothing else beyond the membership lookup; another clinic's header 409; a forged `?tenant=`
 * changes nothing and nothing of tenant B is in the response.
 */
export async function sessionBootstrapRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session-bootstrap" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const noStore = (leg: string, r: RouteResult) => {
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
  };
  const allKeys = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap(allKeys);
    if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => [k, ...allKeys(v)]);
    return [];
  };
  const NEVER_HELD = /(fee|price|invoice|payment|bill|subscription|access|entitle|permission|plan|amount)/i;

  const anon = await callRoute(slot, anonClient(), c, {});
  out.push(...expectStatus(c, "unauthenticated", anon, [401]), ...expectNoIds(c, "unauthenticated", anon), ...expectNoAccess(c, "unauthenticated", anon));
  noStore("unauthenticated", anon);
  const none = await callRoute(slot, world.noMember.client, c, {});
  out.push(...expectStatus(c, "no membership", none, [403]), ...expectNoIds(c, "no membership", none));
  out.push(...expectNoAccess(c, "no membership", none, ["from:memberships"]));
  noStore("no membership", none);
  const locked = await callRoute(slot, world.lockedOwner.client, c, {});
  out.push(...expectStatus(c, "locked clinic", locked, [403]));
  if (!locked.body.includes("SUBSCRIPTION_LOCKED")) out.push(routeV(c, "locked clinic", `not SUBSCRIPTION_LOCKED: ${brief(locked.body)}`));
  if (locked.access.includes("rpc:session_bootstrap")) out.push(routeV(c, "locked clinic", "the bootstrap was read for a locked clinic"));

  let plain: string | null = null;
  for (const role of ROLES) {
    const leg = `role ${role}`;
    const r = await callRoute(slot, world.roles[role].client, c, {});
    out.push(...expectStatus(c, leg, r, [200]), ...expectNoB(c, leg, r, world));
    noStore(leg, r);
    if (r.headers.get("set-cookie")) out.push(routeV(c, leg, "sets a cookie"));
    const reads = r.access.filter((a) => a === "rpc:session_bootstrap").length;
    if (reads !== 1) out.push(routeV(c, leg, `expected exactly one session_bootstrap call, saw ${reads}`));
    const stray = r.access.filter((a) => a !== "rpc:session_bootstrap" && !/^(from:memberships|rpc:my_tenant_access|rpc:session_is_live)$/.test(a));
    if (stray.length > 0) out.push(routeV(c, leg, `data access beyond the bootstrap read and the membership lookup: ${stray.join(", ")}`));
    try {
      const body = JSON.parse(r.body) as Record<string, unknown>;
      const keys = Object.keys(body);
      if (keys.length !== guard.keys.length || keys.some((k, i) => k !== guard.keys[i])) {
        out.push(routeV(c, leg, `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
      }
      if (body.role !== role) out.push(routeV(c, leg, `role is ${String(body.role)}, not the caller's own`));
      for (const [part, allowed] of Object.entries(guard.nested)) {
        const value = body[part];
        const objects = Array.isArray(value) ? value : [value];
        for (const o of objects) {
          const got = Object.keys((o ?? {}) as object);
          if (got.length !== allowed.length || got.some((k, i) => k !== allowed[i])) out.push(routeV(c, leg, `${part} keys ${got.join(",")} are not exactly ${allowed.join(",")}`));
        }
      }
      const held = allKeys(body).filter((k) => NEVER_HELD.test(k));
      if (held.length > 0) out.push(routeV(c, leg, `never-held keys in the bootstrap: ${held.join(",")}`));
      if (role === "receptionist") plain = r.body;
    } catch {
      out.push(routeV(c, leg, `body is not JSON: ${brief(r.body)}`));
    }
  }

  out.push(...(await clinicChangedLegs(slot, c, world, world.roles.receptionist.client, world.roles.receptionist.tenantId)));
  const forged = await callRoute(slot, world.roles.receptionist.client, c, { query: { tenant: world.b.tenant, tenantId: world.b.tenant } });
  out.push(...expectStatus(c, "forged ?tenant=", forged, [200]), ...expectNoB(c, "forged ?tenant=", forged, world));
  if (plain !== null && forged.body !== plain) out.push(routeV(c, "forged ?tenant=", `answer differs from the plain call: ${brief(forged.body)}`));
  return out;
}

/**
 * `session-search` route (08-02, T-08-02): the least-privileged holder of the permission searches tenant B's synthetic
 * patient by name and by mobile number and gets 200 with an empty list and nothing of B; searching tenant A's own patient
 * answers 200 with `no-store` and a list whose rows have exactly the projection keys and no full mobile number. The
 * denial legs (401, 403, no membership) are `sessionRouteDenialLegs`.
 */
export async function sessionSearchRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session-search" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const role = leastPrivilegedHolding(guard.permission);
  const client = world.roles[role].client;
  const admin = getAdminClient();
  const patientOf = async (id: string) => {
    const { data } = await admin.from("patients").select("full_name, phone").eq("id", id).single();
    return data as { full_name: string; phone: string };
  };
  const noStore = (leg: string, r: RouteResult) => {
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
  };
  const listOf = (leg: string, r: RouteResult): Array<Record<string, unknown>> => {
    try {
      const body = JSON.parse(r.body) as { patients?: Array<Record<string, unknown>> };
      if (Array.isArray(body.patients)) return body.patients;
    } catch {
      // falls through
    }
    out.push(routeV(c, leg, `body is not { patients: [...] }: ${brief(r.body)}`));
    return [];
  };

  const b = await patientOf(world.b.patient);
  for (const [leg, q] of [
    ["tenant B's patient by name", b.full_name],
    ["tenant B's patient by mobile number", b.phone.replace(/\D/g, "").slice(-10)],
  ] as const) {
    const r = await callRoute(slot, client, c, { query: { q } });
    out.push(...expectStatus(c, leg, r, [200]), ...expectNoB(c, leg, r, world));
    noStore(leg, r);
    if (listOf(leg, r).length > 0) out.push(routeV(c, leg, "tenant B's patient was listed"));
  }

  const own = await world.aRows({ userId: world.roles[role].userId, role });
  const a = await patientOf(own.patient);
  const r = await callRoute(slot, client, c, { query: { q: a.full_name } });
  out.push(...expectStatus(c, "tenant A's own patient", r, [200]), ...expectNoB(c, "tenant A's own patient", r, world));
  noStore("tenant A's own patient", r);
  const rows = listOf("tenant A's own patient", r);
  const mine = rows.find((row) => row.id === own.patient);
  if (!mine) out.push(routeV(c, "tenant A's own patient", "the patient was not listed"));
  for (const row of rows) {
    const keys = Object.keys(row);
    if (keys.length !== guard.keys.length || keys.some((k, i) => k !== guard.keys[i])) {
      out.push(routeV(c, "projection", `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
    }
  }
  const digits = a.phone.replace(/\D/g, "").slice(-10);
  if (r.body.includes(digits)) out.push(routeV(c, "projection", "the full mobile number is in the response"));
  return out;
}

/**
 * `session-board` route (09E-03, T-09E-02, T-09E-04): the least-privileged holder of the permission reads the board and gets 200 with `no-store` and a body
 * whose top-level keys are exactly the guard's; a forged `?tenant=` and `?tenantId=` naming tenant B change nothing and nothing of B is in the response.
 * The denial legs (401, 403, no membership) are `sessionRouteDenialLegs`.
 */
export async function sessionBoardRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session-board" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const role = leastPrivilegedHolding(guard.permission);
  const client = world.roles[role].client;
  await world.aRows({ userId: world.roles[role].userId, role });
  // 09E-12: a range route is asked for the current clinic week (Asia/Kolkata), so the seeded rows of today are in it.
  const week = guard.currentWeek ? rangeOfDate(todayInTz("Asia/Kolkata")) : null;
  const base: Record<string, string> = week ? { from: week.from, to: week.to } : {};
  for (const [leg, query] of [
    ["own clinic", base],
    ["forged tenant parameters", { ...base, tenant: world.b.tenant, tenantId: world.b.tenant }],
  ] as const) {
    const r = await callRoute(slot, client, c, { query });
    out.push(...expectStatus(c, leg, r, [200]), ...expectNoB(c, leg, r, world));
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
    try {
      const keys = Object.keys(JSON.parse(r.body) as Record<string, unknown>);
      if (keys.length !== guard.keys.length || keys.some((k, i) => k !== guard.keys[i])) {
        out.push(routeV(c, "projection", `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
      }
    } catch {
      out.push(routeV(c, leg, `body is not JSON: ${brief(r.body)}`));
    }
  }
  out.push(...(await clinicChangedLegs(slot, c, world, client, world.roles[role].tenantId, base)));
  const locked = await callRoute(slot, world.lockedOwner.client, c, { query: base });
  out.push(...expectStatus(c, "locked clinic", locked, [403]));
  if (!locked.body.includes("SUBSCRIPTION_LOCKED")) out.push(routeV(c, "locked clinic", `no SUBSCRIPTION_LOCKED code: ${brief(locked.body)}`));
  return out;
}

/**
 * `session-csv` route (V2-10 10-05, T-10-04, T-10-06): the least-privileged holder of the permission downloads the CSV of the clinic (today and the last
 * 92 days) and gets 200 `text/csv` with `Cache-Control: private, no-store`; forged `?tenant=` / `?tenantId=` naming tenant B change nothing and nothing of B
 * is in the file; a locked clinic answers 403. The denial legs (401, 403, no membership) are `sessionRouteDenialLegs`.
 */
export async function sessionCsvRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session-csv" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const role = leastPrivilegedHolding(guard.permission);
  const client = world.roles[role].client;
  await world.aRows({ userId: world.roles[role].userId, role });
  const today = todayInTz("Asia/Kolkata");
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 91 * 86_400_000).toISOString().slice(0, 10);
  for (const [leg, query] of [
    ["own clinic, today", {}],
    ["own clinic, 92 days", { from, to: today }],
    ["forged tenant parameters", { from, to: today, tenant: world.b.tenant, tenantId: world.b.tenant }],
  ] as const) {
    const r = await callRoute(slot, client, c, { query: query as Record<string, string> });
    out.push(...expectStatus(c, leg, r, [200]), ...expectNoB(c, leg, r, world));
    const cache = r.headers.get("cache-control") ?? "";
    if (!/\bno-store\b/.test(cache) || !/\bprivate\b/.test(cache)) out.push(routeV(c, leg, `Cache-Control is not private, no-store: ${cache}`));
    if (!(r.headers.get("content-type") ?? "").startsWith("text/csv")) out.push(routeV(c, leg, `not text/csv: ${r.headers.get("content-type")}`));
  }
  const tooLong = await callRoute(slot, client, c, { query: { from: "2026-01-01", to: "2026-12-31" } });
  out.push(...expectStatus(c, "a range over 92 days", tooLong, [400]));
  const locked = await callRoute(slot, world.lockedOwner.client, c, { query: {} });
  out.push(...expectStatus(c, "locked clinic", locked, [403]));
  return out;
}

/**
 * `session-diagnosis-search` route (09B-04a, T-09B-06): the least-privileged holder of the permission searches a synthetic catalogue row and gets 200 with
 * `no-store` and rows with exactly the projection keys; nothing of tenant B is in the response; a hostile query is data (200, never a 500). The denial legs
 * (401, 403, no membership) are `sessionRouteDenialLegs`. The catalogue is global, so the row inserted for the control touches no tenant's rows.
 */
export async function sessionDiagnosisSearchRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session-diagnosis-search" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const role = leastPrivilegedHolding(guard.permission);
  const client = world.roles[role].client;
  const admin = getAdminClient();
  const name = `Guardcanary diagnosis ${randomBytes(4).toString("hex")}`;
  const inserted = await admin.from("opd_diagnoses").insert({ name, icd11_code: "ZZ99", specialties: ["general_physician"], synonyms: [] }).select("id").single();
  if (inserted.error || !inserted.data) return [routeV(c, "control", `could not seed the catalogue row: ${inserted.error?.message}`)];
  try {
    const r = await callRoute(slot, client, c, { query: { q: name } });
    out.push(...expectStatus(c, "a catalogue row", r, [200]), ...expectNoB(c, "a catalogue row", r, world));
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, "a catalogue row", "no Cache-Control: no-store"));
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = (JSON.parse(r.body) as { results?: Array<Record<string, unknown>> }).results ?? [];
    } catch {
      out.push(routeV(c, "a catalogue row", `body is not { results: [...] }: ${brief(r.body)}`));
    }
    if (!rows.some((row) => row.name === name)) out.push(routeV(c, "a catalogue row", "the control row was not listed"));
    for (const row of rows) {
      const keys = Object.keys(row);
      if (keys.length !== guard.keys.length || keys.some((k, i) => k !== guard.keys[i])) {
        out.push(routeV(c, "projection", `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
      }
    }
    for (const [leg, q] of [
      ["SQL text", "'; drop table opd_diagnoses; --"],
      ["array syntax", '"},{"x":"y"}'],
      ["a NUL character", "\u0000ab"],
      ["wildcards", "%%"],
    ] as const) {
      const hostile = await callRoute(slot, client, c, { query: { q } });
      out.push(...expectStatus(c, `hostile query: ${leg}`, hostile, [200]), ...expectNoB(c, `hostile query: ${leg}`, hostile, world));
    }
  } finally {
    await admin.from("opd_diagnoses").delete().eq("id", inserted.data.id);
  }
  return out;
}

/**
 * `session-medicine-search` route (09C-01, T-09C-03): the least-privileged holder of the permission searches a synthetic catalogue row and gets 200 with
 * `no-store` and rows with exactly the projection keys; the catalogue row carries no dosage, timing or duration; nothing of tenant B is in the response; a
 * hostile query is data (200, never a 500). The denial legs (401, 403, no membership) are `sessionRouteDenialLegs`. The catalogue is global, so the row
 * inserted for the control touches no tenant's rows.
 */
export async function sessionMedicineSearchRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session-medicine-search" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const role = leastPrivilegedHolding(guard.permission);
  const client = world.roles[role].client;
  const admin = getAdminClient();
  const id = `test-cdci-09c-guard-${randomBytes(4).toString("hex")}`;
  const name = `Guardcanary medicine ${randomBytes(4).toString("hex")}`;
  const inserted = await admin.from("cdci_medicines_search").upsert({ id, brand_name: name, generic_name: "Guardcanarin", dose_form: "Tablet", product_name: name, supplier_name: "Synthetic Labs" }, { onConflict: "id" });
  if (inserted.error) return [routeV(c, "control", `could not seed the catalogue row: ${inserted.error.message}`)];
  try {
    const r = await callRoute(slot, client, c, { query: { q: name } });
    out.push(...expectStatus(c, "a catalogue row", r, [200]), ...expectNoB(c, "a catalogue row", r, world));
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, "a catalogue row", "no Cache-Control: no-store"));
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = (JSON.parse(r.body) as { results?: Array<Record<string, unknown>> }).results ?? [];
    } catch {
      out.push(routeV(c, "a catalogue row", `body is not { results: [...] }: ${brief(r.body)}`));
    }
    const control = rows.find((row) => row.medicine_name === name);
    if (!control) out.push(routeV(c, "a catalogue row", "the control row was not listed"));
    for (const row of rows) {
      const keys = Object.keys(row);
      if (keys.length !== guard.keys.length || keys.some((k, i) => k !== guard.keys[i])) {
        out.push(routeV(c, "projection", `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
      }
      if (row.kind === "cdci" && (row.dosage !== null || row.timing !== null || row.duration !== null)) {
        out.push(routeV(c, "projection", "a catalogue row carries a dosage, timing or duration"));
      }
    }
    for (const [leg, q] of [
      ["SQL text", "'; drop table cdci_medicines_search; --"],
      ["array syntax", '"},{"x":"y"}'],
      ["a NUL character", "\u0000ab"],
      ["wildcards", "%%"],
      ["tsquery syntax", "(a & !b) | c:*"],
    ] as const) {
      const hostile = await callRoute(slot, client, c, { query: { q } });
      out.push(...expectStatus(c, `hostile query: ${leg}`, hostile, [200]), ...expectNoB(c, `hostile query: ${leg}`, hostile, world));
    }
  } finally {
    // The row is a global reference fixture with a fixed prefix; it is left in place like the other synthetic catalogue rows (tests/setup/teardown.ts).
  }
  return out;
}

/**
 * `session-substance-search` route (09C-02, T-09C-03): the least-privileged holder of the permission searches a synthetic CDCI substance and gets 200 with
 * `no-store` and rows with exactly the projection keys; nothing of tenant B is in the response; a hostile query is data (200, never a 500). The substance
 * table is global reference data, so the row inserted for the control touches no tenant's rows.
 */
export async function sessionSubstanceSearchRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "session-substance-search" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const role = leastPrivilegedHolding(guard.permission);
  const client = world.roles[role].client;
  const admin = getAdminClient();
  const id = `test-sub-09c-guard-${randomBytes(4).toString("hex")}`;
  const name = `Guardcanary substance ${randomBytes(4).toString("hex")}`;
  const inserted = await admin.from("cdci_substances").upsert({ id, substance_name: name }, { onConflict: "id" });
  if (inserted.error) return [routeV(c, "control", `could not seed the substance: ${inserted.error.message}`)];
  const r = await callRoute(slot, client, c, { query: { q: name } });
  out.push(...expectStatus(c, "a substance", r, [200]), ...expectNoB(c, "a substance", r, world));
  if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, "a substance", "no Cache-Control: no-store"));
  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = (JSON.parse(r.body) as { results?: Array<Record<string, unknown>> }).results ?? [];
  } catch {
    out.push(routeV(c, "a substance", `body is not { results: [...] }: ${brief(r.body)}`));
  }
  if (!rows.some((row) => row.name === name)) out.push(routeV(c, "a substance", "the control row was not listed"));
  for (const row of rows) {
    const keys = Object.keys(row);
    if (keys.length !== guard.keys.length || keys.some((k, i) => k !== guard.keys[i])) {
      out.push(routeV(c, "projection", `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
    }
  }
  for (const [leg, q] of [["SQL text", "'; drop table cdci_substances; --"], ["array syntax", '"},{"x":"y"}'], ["a NUL character", "\u0000ab"], ["wildcards", "%%"]] as const) {
    const hostile = await callRoute(slot, client, c, { query: { q } });
    out.push(...expectStatus(c, `hostile query: ${leg}`, hostile, [200]), ...expectNoB(c, `hostile query: ${leg}`, hostile, world));
  }
  return out;
}

/** Formats violations for an assertion message (one per line). */
export function report(violations: Violation[]): string {
  return violations.map((v) => `${v.key} [${v.leg}] ${v.detail}`).join("\n");
}

const MEMBERSHIP_LOOKUP = /^(from:memberships|rpc:my_tenant_access|rpc:session_is_live)$/;

/**
 * `reference-manifest` route (09E-09, R-5, T-09E-09): see the guard kind in guard-manifest.ts. The catalogues each role must see are computed here from
 * the permission matrix (substances and diagnoses: consultations:view; medicines: prescriptions:edit), independently of the route's own table.
 */
export async function referenceManifestRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "reference-manifest" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const out: Violation[] = [];
  const noStore = (leg: string, r: RouteResult) => {
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
  };
  const anon = await callRoute(slot, anonClient(), c, {});
  out.push(...expectStatus(c, "unauthenticated", anon, [401]), ...expectNoIds(c, "unauthenticated", anon), ...expectNoAccess(c, "unauthenticated", anon));
  noStore("unauthenticated", anon);
  const none = await callRoute(slot, world.noMember.client, c, {});
  out.push(...expectStatus(c, "no membership", none, [403]), ...expectNoAccess(c, "no membership", none, ["from:memberships"]));
  noStore("no membership", none);
  const locked = await callRoute(slot, world.lockedOwner.client, c, {});
  out.push(...expectStatus(c, "locked clinic", locked, [403]));
  if (!locked.body.includes('"SUBSCRIPTION_LOCKED"')) out.push(routeV(c, "locked clinic", `not SUBSCRIPTION_LOCKED: ${brief(locked.body)}`));

  const expected: Record<UserRole, string[]> = Object.fromEntries(
    ROLES.map((role) => [
      role,
      [
        ...(hasPerm(role, "consultations:view") ? ["substances", "diagnoses"] : []),
        ...(hasPerm(role, "prescriptions:edit") ? ["medicines"] : []),
      ].sort(),
    ])
  ) as Record<UserRole, string[]>;
  for (const role of ROLES) {
    const leg = `role ${role}`;
    const r = await callRoute(slot, world.roles[role].client, c, {});
    out.push(...expectStatus(c, leg, r, [200]), ...expectNoB(c, leg, r, world));
    if (r.headers.get("cache-control") !== "private, no-cache") out.push(routeV(c, leg, `Cache-Control is ${r.headers.get("cache-control")}`));
    const etag = r.headers.get("etag");
    if (!etag) out.push(routeV(c, leg, "no ETag"));
    if (r.headers.get("set-cookie")) out.push(routeV(c, leg, "sets a cookie"));
    const reads = r.access.filter((a) => a === "from:reference_catalogues").length;
    if (reads !== 1) out.push(routeV(c, leg, `expected one reference_catalogues read, saw ${reads}`));
    const stray = r.access.filter((a) => a !== "from:reference_catalogues" && !MEMBERSHIP_LOOKUP.test(a));
    if (stray.length > 0) out.push(routeV(c, leg, `data access beyond the manifest read: ${stray.join(", ")}`));
    try {
      const body = JSON.parse(r.body) as { catalogues?: Record<string, Record<string, unknown>> };
      const keys = Object.keys(body);
      if (keys.join(",") !== guard.keys.join(",")) out.push(routeV(c, leg, `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
      const names = Object.keys(body.catalogues ?? {}).sort();
      if (names.join(",") !== expected[role].join(",")) out.push(routeV(c, leg, `lists ${names.join(",")}, expected ${expected[role].join(",")}`));
      for (const [name, entry] of Object.entries(body.catalogues ?? {})) {
        if (Object.keys(entry).join(",") !== "version,shards") out.push(routeV(c, leg, `${name} entry keys ${Object.keys(entry).join(",")}`));
      }
    } catch {
      out.push(routeV(c, leg, `body is not JSON: ${brief(r.body)}`));
      continue;
    }
    if (etag) {
      const again = await callRoute(slot, world.roles[role].client, c, { headers: { "if-none-match": etag } });
      out.push(...expectStatus(c, `${leg}, If-None-Match`, again, [304]));
      if (again.body !== "") out.push(routeV(c, `${leg}, If-None-Match`, "a 304 with a body"));
    }
    const forged = await callRoute(slot, world.roles[role].client, c, { query: { tenant: world.b.tenant, tenantId: world.b.tenant } });
    out.push(...expectStatus(c, `${leg}, forged ?tenant=`, forged, [200]), ...expectNoB(c, `${leg}, forged ?tenant=`, forged, world));
    if (forged.body !== r.body) out.push(routeV(c, `${leg}, forged ?tenant=`, `answer differs from the plain call: ${brief(forged.body)}`));
  }
  return out;
}

/**
 * `reference-shard` route (09E-09, R-5, T-09E-09): see the guard kind in guard-manifest.ts. A synthetic substance (global reference data; no tenant row)
 * is upserted for the control; the current version is read as the holder reads it.
 */
export async function referenceShardRouteLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "reference-shard" }>,
  world: GuardWorld
): Promise<Violation[]> {
  const admin = getAdminClient();
  const id = `test-ref-sub-guard-${randomBytes(4).toString("hex")}`;
  const name = `Guardcanary reference ${randomBytes(4).toString("hex")}`;
  const inserted = await admin.from("cdci_substances").upsert({ id, substance_name: name }, { onConflict: "id" });
  if (inserted.error) return [routeV(c, "control", `could not seed the substance: ${inserted.error.message}`)];
  // PR 2 review N8: the synthetic substance never outlives the leg (it is a global catalogue row: left behind it would stay in every later run's shard).
  try {
    return await referenceShardSeededLegs(slot, c, guard, world, id, name);
  } finally {
    const removed = await admin.from("cdci_substances").delete().eq("id", id);
    if (removed.error) console.warn(`guard: could not remove the synthetic substance ${id}: ${removed.error.message}`);
  }
}

async function referenceShardSeededLegs(
  slot: RequestSlot,
  c: RouteCase,
  guard: Extract<RouteGuard, { kind: "reference-shard" }>,
  world: GuardWorld,
  id: string,
  name: string
): Promise<Violation[]> {
  const out: Violation[] = [];
  // The versions are readable by any signed-in user (and by no service role): read as the holder, as the manifest would give it.
  const current = await world.roles[leastPrivilegedHolding("consultations:view")].client.from("reference_catalogues").select("version").eq("catalogue", "cdci").single();
  if (current.error || !current.data) return [routeV(c, "control", "could not read the cdci version")];
  const version = (current.data as { version: string }).version;
  const params = (catalogue: string, v: string, shard: string) => ({ catalogue, version: v, shard });
  const ok = params("substances", version, "0");
  const noStore = (leg: string, r: RouteResult) => {
    if (!/\bno-store\b/.test(r.headers.get("cache-control") ?? "")) out.push(routeV(c, leg, "no Cache-Control: no-store"));
  };

  const anon = await callRoute(slot, anonClient(), c, { params: ok });
  out.push(...expectStatus(c, "unauthenticated", anon, [401]), ...expectNoIds(c, "unauthenticated", anon), ...expectNoAccess(c, "unauthenticated", anon));
  noStore("unauthenticated", anon);
  const none = await callRoute(slot, world.noMember.client, c, { params: ok });
  out.push(...expectStatus(c, "no membership", none, [403]), ...expectNoAccess(c, "no membership", none, ["from:memberships"]));
  const locked = await callRoute(slot, world.lockedOwner.client, c, { params: ok });
  out.push(...expectStatus(c, "locked clinic", locked, [403]));
  if (!locked.body.includes('"SUBSCRIPTION_LOCKED"')) out.push(routeV(c, "locked clinic", `not SUBSCRIPTION_LOCKED: ${brief(locked.body)}`));
  // PR 2 review N9: diagnoses too (its own catalogue version), not only substances and medicines.
  const diagnoses = await world.roles[leastPrivilegedHolding("consultations:view")].client.from("reference_catalogues").select("version").eq("catalogue", "diagnoses").single();
  if (diagnoses.error || !diagnoses.data) return [routeV(c, "control", "could not read the diagnoses version")];
  const versionOf = { substances: version, medicines: version, diagnoses: (diagnoses.data as { version: string }).version };
  for (const [catalogue, permission] of [["substances", "consultations:view"], ["medicines", "prescriptions:edit"], ["diagnoses", "consultations:view"]] as const) {
    for (const role of ROLES.filter((r) => !hasPerm(r, permission))) {
      const leg = `role ${role} lacks ${permission} (${catalogue})`;
      const r = await callRoute(slot, world.roles[role].client, c, { params: params(catalogue, versionOf[catalogue], catalogue === "medicines" ? "1" : "0") });
      out.push(...expectStatus(c, leg, r, [403]), ...expectNoAccess(c, leg, r, ["from:memberships", "rpc:my_tenant_access", "rpc:session_is_live"]));
      if (r.body.includes(name)) out.push(routeV(c, leg, "the body holds a catalogue row"));
    }
  }

  const role = leastPrivilegedHolding("consultations:view");
  const client = world.roles[role].client;
  const r = await callRoute(slot, client, c, { params: ok });
  out.push(...expectStatus(c, `role ${role}`, r, [200]), ...expectNoB(c, `role ${role}`, r, world));
  if (r.headers.get("cache-control") !== "private, max-age=31536000, immutable") out.push(routeV(c, `role ${role}`, `Cache-Control is ${r.headers.get("cache-control")}`));
  if (r.headers.get("set-cookie")) out.push(routeV(c, `role ${role}`, "sets a cookie"));
  const shardCalls = r.access.filter((a) => a === "rpc:reference_shard").length;
  if (shardCalls !== 1) out.push(routeV(c, `role ${role}`, `expected one reference_shard call, saw ${shardCalls}`));
  const stray = r.access.filter((a) => a !== "rpc:reference_shard" && !MEMBERSHIP_LOOKUP.test(a));
  if (stray.length > 0) out.push(routeV(c, `role ${role}`, `data access beyond the shard read: ${stray.join(", ")}`));
  try {
    const body = JSON.parse(r.body) as { rows?: unknown[]; version?: string };
    const keys = Object.keys(body);
    if (keys.join(",") !== guard.keys.join(",")) out.push(routeV(c, "projection", `keys ${keys.join(",")} are not exactly ${guard.keys.join(",")}`));
    if (body.version !== version) out.push(routeV(c, "projection", "the shard is not at the version asked for"));
    const rows = body.rows ?? [];
    if (!rows.every((row) => Array.isArray(row) && row.length === 2 && row.every((v) => typeof v === "string"))) out.push(routeV(c, "projection", "a row is not [id, name]"));
    if (!rows.some((row) => Array.isArray(row) && row[0] === id && row[1] === name)) out.push(routeV(c, "projection", "the control row is missing"));
  } catch {
    out.push(routeV(c, `role ${role}`, `body is not JSON: ${brief(r.body)}`));
  }

  const stale = await callRoute(slot, client, c, { params: params("substances", "00000000-0000-4000-8000-000000000000", "0") });
  out.push(...expectStatus(c, "a version that is not current", stale, [409]));
  noStore("a version that is not current", stale);
  if (stale.body !== '{"error":"The catalogue changed.","code":"CATALOGUE_CHANGED"}') out.push(routeV(c, "a version that is not current", `body is not the fixed text: ${brief(stale.body)}`));
  for (const [leg, p] of [
    ["a shard out of range", params("substances", version, "1")],
    ["an unknown catalogue", params("patients", version, "0")],
    ["a malformed version", params("substances", "not-a-version", "0")],
    ["a malformed shard", params("substances", version, "-1")],
    ["a shard with a leading zero", params("substances", version, "00")],
  ] as const) {
    const x = await callRoute(slot, client, c, { params: p });
    out.push(...expectStatus(c, leg, x, [404]), ...expectNoB(c, leg, x, world));
    noStore(leg, x);
    if (x.body.includes(name)) out.push(routeV(c, leg, "the body holds a catalogue row"));
  }
  const forged = await callRoute(slot, client, c, { params: ok, query: { tenant: world.b.tenant, tenantId: world.b.tenant } });
  out.push(...expectStatus(c, "forged ?tenant=", forged, [200]), ...expectNoB(c, "forged ?tenant=", forged, world));
  if (forged.body !== r.body) out.push(routeV(c, "forged ?tenant=", "answer differs from the plain call"));
  return out;
}
