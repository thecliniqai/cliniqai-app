/**
 * A real client with the answers of some reads changed: `change(table, result)` gets what the database answered and returns what the caller sees. For "this one
 * read failed" and "this row was not there", everything else being real. `storage(bucket)` may replace the download of a bucket.
 */
export type DbResult = { data: unknown; error: unknown; [key: string]: unknown };
export const READ_FAILED: DbResult = { data: null, error: { code: "57014", message: "synthetic failure" } };

function bound<T extends object>(target: T, key: string | symbol): unknown {
  const value = Reflect.get(target, key, target) as unknown;
  return typeof value === "function" ? value.bind(target) : value;
}

export function interceptDb<T extends object>(
  client: T,
  change: (table: string, result: DbResult) => DbResult,
  storage: (bucket: string) => DbResult | null = () => null,
): T {
  const real = client as unknown as { from: (t: string) => object; storage: { from: (b: string) => object } };
  const watch = (table: string, q: object): object =>
    new Proxy(q, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        if (key === "then") {
          return (ok: (r: DbResult) => unknown, no: (e: unknown) => unknown) =>
            (value as (a: (r: DbResult) => unknown, b: (e: unknown) => unknown) => unknown).call(target, (r) => ok(change(table, r)), no);
        }
        return (...args: unknown[]) => {
          const out = (value as (...a: unknown[]) => unknown).apply(target, args);
          return typeof out === "object" && out !== null ? watch(table, out) : out;
        };
      },
    });
  return new Proxy(client, {
    get(target, key) {
      if (key === "from") return (table: string) => watch(table, real.from(table));
      if (key === "storage") {
        return {
          from: (bucket: string) =>
            new Proxy(real.storage.from(bucket), {
              get: (b, k) => (k === "download" && storage(bucket) ? async () => storage(bucket) : bound(b, k)),
            }),
        };
      }
      return bound(target, key);
    },
  });
}
