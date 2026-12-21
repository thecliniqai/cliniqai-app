/**
 * V2-10 10-05 (D-13): the keyset cursor and the URL-filter helpers every register uses (V2-11 reuses them). A cursor survives the URL exactly; anything that
 * is not a cursor this module wrote is no cursor (the first page), never an error; a filter value that does not parse is dropped; the URL is written in the
 * spec's order, so the same filters give the same address.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { cursorFromRow, decodeCursor, encodeCursor } from "@/lib/pagination/keyset";
import { readUrlFilters, urlWith } from "@/lib/pagination/url-filters";
import { COLLECTION_FILTER_SPEC } from "@/features/billing/collections-schema";

const CURSOR = { at: "2026-06-12T07:33:00.123456+00:00", id: "c1440000-0000-4000-8000-000000004103", dir: "next" } as const;

describe("keyset cursor", () => {
  it("round-trips through the URL form exactly (microseconds and offset kept)", () => {
    const text = encodeCursor(CURSOR);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(text)).toEqual(CURSOR);
    expect(decodeCursor(encodeCursor({ ...CURSOR, dir: "prev" }))?.dir).toBe("prev");
  });

  it("refuses what is not a cursor: empty, not base64url, not JSON, extra keys, a bad id, a bad time, a bad direction, too long", () => {
    const enc = (v: unknown) => btoa(JSON.stringify(v)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    for (const bad of [
      null,
      undefined,
      "",
      "not a cursor!",
      enc("text"),
      enc({ ...CURSOR, tenant: "c1440000-0000-4000-8000-00000000000b" }),
      enc({ ...CURSOR, id: "x" }),
      enc({ ...CURSOR, at: "yesterday" }),
      enc({ ...CURSOR, dir: "up" }),
      "A".repeat(300),
    ]) {
      expect(decodeCursor(bad as string | null | undefined)).toBeNull();
    }
  });

  it("takes the database's next_cursor / prev_cursor objects and nothing else", () => {
    expect(cursorFromRow(CURSOR)).toEqual(CURSOR);
    expect(cursorFromRow(null)).toBeNull();
    expect(cursorFromRow({ at: CURSOR.at, id: CURSOR.id })).toBeNull();
  });
});

describe("URL filters", () => {
  it("keeps the values that parse and drops the rest (an unknown method, a bad date, a bad doctor id, an unknown key)", () => {
    const params = new URLSearchParams("from=2026-06-01&to=2026-06-31&method=upi&kind=credit&doctor=nobody&tenant=x&status=paid");
    expect(readUrlFilters(COLLECTION_FILTER_SPEC, params)).toEqual({ from: "2026-06-01", method: "upi", status: "paid" });
    expect(readUrlFilters(COLLECTION_FILTER_SPEC, { method: ["card", "cash"], kind: "refund" })).toEqual({ method: "card", kind: "refund" });
  });

  it("writes changes back in the spec's order; an empty value removes a key; extra keys (a cursor) follow", () => {
    const spec = { b: z.string(), a: z.string() } as const;
    expect(urlWith(spec, { a: "1", b: "2" })).toBe("?b=2&a=1");
    expect(urlWith(spec, { a: "1", b: "2" }, { b: undefined })).toBe("?a=1");
    expect(urlWith(spec, { a: "1" }, { a: "" })).toBe("");
    expect(urlWith(spec, { a: "1" }, {}, { cursor: "abc", page: "2" })).toBe("?a=1&cursor=abc&page=2");
  });
});
