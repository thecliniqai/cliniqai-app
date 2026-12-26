/**
 * Whether a storage error says that the object does not exist (404, or the 400 "not found" some Storage versions answer), as opposed to a failure that may
 * pass (a timeout, a 5xx). Pure: `error` is what storage-js returned.
 */
export function isMissingStorageObject(error: unknown): boolean {
  const cause = (error ?? null) as { statusCode?: unknown; status?: unknown; error?: unknown; message?: unknown; originalError?: { status?: unknown } } | null;
  if (!cause) return false;
  const status = String(cause.statusCode ?? cause.status ?? cause.originalError?.status ?? "");
  if (status === "404") return true;
  return /not[ _]?found/i.test(`${String(cause.error ?? "")} ${String(cause.message ?? "")}`) || (status === "400" && !cause.message);
}
