/**
 * Billing pages need a billing document. Content-Security-Policy, Cross-Origin-Opener-Policy and Permissions-Policy
 * (`lib/security/headers.ts`) are fixed when a document loads, and a client-side (soft) navigation keeps the policy of
 * the page the document was loaded on. A soft navigation from `/clinic/new`, `/today` or `/login` into a billing page
 * would therefore leave the Razorpay checkout running under a policy without Razorpay in `frame-src`/`connect-src`, a
 * `payment=()` Permissions-Policy and a `same-origin` COOP, and the browser blocks it. Two layers make every entry into a
 * billing page load its own document:
 *
 * 1. `proxy.ts` (`mustLoadBillingDocument`): a client-router fetch of a billing page made from a non-billing page is
 *    answered with an empty, non-RSC response. The Next.js router (16.x `fetchServerResponse`, and the segment-cache
 *    prefetch) treats any response whose content type is not `text/x-component` as "do a full page navigation", so the
 *    browser then loads the billing page as a document and gets the billing headers. Next strips the `RSC` and
 *    `Next-Router-*` request headers before the proxy runs, so a router fetch is recognised by what the proxy can see:
 *    `Sec-Fetch-Dest: empty` (set by the browser on every `fetch()`, never on a document load; a page cannot forge it) or
 *    a `Next-Url` header (the router's current page, sent on every navigation fetch; also forwarded on the internal
 *    fetch after a Server Action `redirect()`). `Next-Url` naming a billing page means the request comes from a billing
 *    document (its own refresh, or a move between billing pages), which already has the policy: such fetches pass.
 *    Server Action POSTs are never touched (GET only), and a request with neither header (curl, a probe, a browser
 *    without Fetch Metadata) is left alone.
 * 2. `BillingDocumentGuard` (root layout, `documentNeedsBillingReload`): if a billing page ever renders inside a document
 *    that was loaded on a non-billing page (a path the proxy did not catch, e.g. a router cache hit in a browser
 *    without Fetch Metadata whose prefetch of the page was let through), it reloads the page once so the document carries the billing headers.
 *
 * Pure and dependency-free apart from `isBillingPage`; tests/security/billing-document.spec.ts.
 */
import { isBillingPage } from "@/lib/security/headers";

/** The Next.js router's "current page" request header (not stripped before the proxy, unlike `RSC`). */
export const NEXT_URL_HEADER = "next-url";

/** The path part of a `Next-Url` value (a pathname; any query or fragment is ignored). */
function pathOf(nextUrl: string): string {
  return nextUrl.split(/[?#]/, 1)[0] ?? "";
}

/** A client-router (RSC or prefetch) fetch rather than a document load, from the headers the proxy sees. */
export function isRouterFetch(headers: Headers): boolean {
  return headers.get("sec-fetch-dest") === "empty" || headers.has(NEXT_URL_HEADER);
}

export interface BillingDocumentInput {
  method: string;
  pathname: string;
  headers: Headers;
}

/**
 * True when the proxy must answer with a non-RSC response so the router falls back to a full navigation: a GET router
 * fetch of a billing page whose `Next-Url` is absent or names a non-billing page.
 */
export function mustLoadBillingDocument({ method, pathname, headers }: BillingDocumentInput): boolean {
  if (method !== "GET") return false;
  if (!isBillingPage(pathname)) return false;
  if (!isRouterFetch(headers)) return false;
  const from = headers.get(NEXT_URL_HEADER);
  return from === null || !isBillingPage(pathOf(from));
}

/**
 * The client half: the page now shown is a billing page but the document was loaded on a non-billing page
 * (`documentUrl` is the document's own URL, `performance.getEntriesByType("navigation")[0].name`). Unknown → false
 * (never reload on a guess).
 */
export function documentNeedsBillingReload(currentPathname: string, documentUrl: string | null | undefined): boolean {
  if (!isBillingPage(currentPathname) || !documentUrl) return false;
  try {
    return !isBillingPage(new URL(documentUrl).pathname);
  } catch {
    return false;
  }
}

/** The sessionStorage key that records the billing path the backstop last reloaded (one reload per path). */
export const BILLING_RELOAD_KEY = "clinicos.billing-document-reload";

/** The part of `Storage` the backstop uses. */
export interface ReloadMarkStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Loop guard for the backstop: true (and the path is recorded) when `pathname` may be reloaded now; false when this tab already
 * reloaded it and the reload did not bring a billing document (no reload loop). `storage` is read through a function and every
 * access is guarded: storage that is missing or throws (private mode, blocked site data) falls back to `memory`, which lives
 * as long as the page's JavaScript, so a reload still happens at most once per page load.
 */
export function claimBillingReload(pathname: string, storage: () => ReloadMarkStore | null, memory: Set<string>): boolean {
  if (memory.has(pathname)) return false;
  memory.add(pathname);
  try {
    const store = storage();
    if (!store) return true;
    if (store.getItem(BILLING_RELOAD_KEY) === pathname) return false;
    store.setItem(BILLING_RELOAD_KEY, pathname);
  } catch {
    // Storage unavailable: the in-memory mark above is the guard.
  }
  return true;
}

/** A billing page shown in its own billing document: the reload worked, so a later miss on this path may reload again. */
export function clearBillingReload(storage: () => ReloadMarkStore | null): void {
  try {
    storage()?.removeItem(BILLING_RELOAD_KEY);
  } catch {
    // nothing to clear
  }
}
