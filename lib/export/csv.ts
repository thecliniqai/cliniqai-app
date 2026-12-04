/**
 * V2-13c 13C-03 (SUB-06, D-6): RFC 4180 CSV for the whole-clinic data export.
 *
 * - Records end in CRLF; a field containing `,`, `"`, CR or LF is wrapped in double quotes with `"` doubled.
 * - null/undefined → empty field; Date → ISO 8601 (an invalid Date → empty); boolean → true/false; bigint/number →
 *   String(); objects and arrays → JSON.stringify (then quoted as needed).
 * - Formula-injection guard (OWASP "CSV Injection"): a string field whose first character is `=`, `+`, `-`, `@`, TAB or
 *   CR is prefixed with a single quote `'` so a spreadsheet opening the file shows it as text instead of evaluating it.
 *   Only string values are guarded: numbers (e.g. -5), dates and JSON are produced by us and never start a formula.
 * - No UTF-8 BOM: the export is machine-readable first (re-import, scripts, other software), where a BOM corrupts the
 *   first header name; the bundle's README tells spreadsheet users to import the file as UTF-8.
 */

const NEEDS_QUOTES = /[",\r\n]/;
const FORMULA_START = /^[=+\-@\t\r]/;

/** One field, escaped and guarded (no trailing separator). */
export function csvField(value: unknown): string {
  let text: string;
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    text = FORMULA_START.test(value) ? `'${value}` : value;
  } else if (value instanceof Date) {
    text = Number.isNaN(value.getTime()) ? "" : value.toISOString();
  } else if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    text = String(value);
  } else if (typeof value === "object") {
    text = JSON.stringify(value) ?? "";
  } else {
    text = String(value);
  }
  return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One record, terminated by CRLF. */
export function csvRow(values: readonly unknown[]): string {
  return `${values.map(csvField).join(",")}\r\n`;
}

/**
 * The header record, then one record per row with the values taken in header order (a key missing from a row is an
 * empty field; keys not in the header are dropped). Yields one string per record so callers stream it into the ZIP.
 */
export async function* csvStream(
  header: readonly string[],
  rows: AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>,
): AsyncGenerator<string> {
  yield csvRow(header);
  for await (const row of rows) {
    yield csvRow(header.map((key) => (Object.hasOwn(row, key) ? row[key] : undefined)));
  }
}
