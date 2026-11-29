import { z } from "zod";

/**
 * Keyset pagination (V2-10 10-05, D-13; V2-11 registers reuse it): a page position is the (at, id) of a row the database answered, never an offset, so rows
 * written between two page reads neither repeat nor skip a row already listed. The database read answers `next_cursor` / `prev_cursor` objects; the URL
 * carries one of them as an opaque `cursor` parameter (base64url JSON). A cursor that does not decode is no cursor (the first page), never an error.
 */
export const keysetCursorSchema = z
  .object({
    at: z.string().datetime({ offset: true }),
    id: z.string().guid(),
    dir: z.enum(["next", "prev"]),
  })
  .strict();

export type KeysetCursor = z.infer<typeof keysetCursorSchema>;

/** The longest encoded cursor accepted from a URL (a cursor is about 120 characters). */
const MAX_ENCODED = 256;

// `btoa`/`atob` (not Buffer): the module is used by server pages and client components alike; a cursor is ASCII JSON.
function toBase64Url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): string {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  return atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

/** The URL form of a cursor. */
export function encodeCursor(cursor: KeysetCursor): string {
  return toBase64Url(JSON.stringify({ at: cursor.at, id: cursor.id, dir: cursor.dir }));
}

/** A cursor from the URL, or null when absent or not a cursor this module wrote. */
export function decodeCursor(value: string | null | undefined): KeysetCursor | null {
  if (!value || value.length > MAX_ENCODED || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed = keysetCursorSchema.safeParse(JSON.parse(fromBase64Url(value)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A cursor object the database answered (`next_cursor` / `prev_cursor`), or null. */
export function cursorFromRow(value: unknown): KeysetCursor | null {
  const parsed = keysetCursorSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
