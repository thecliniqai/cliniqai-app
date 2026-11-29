import type { z } from "zod";

/**
 * Register filters in the URL (V2-10 10-05, M4.7 "filters in the URL"; V2-11 registers reuse it). A spec maps each URL parameter to a zod schema of its
 * value; `readUrlFilters` keeps the parameters whose value parses and drops the rest (a hand-edited or stale URL shows the register without that filter,
 * never an error), `urlWith` writes a change back as a query string (an empty value removes the parameter). Keys are written in the spec's order, so the
 * same filters always give the same URL.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type UrlFilterSpec = Readonly<Record<string, z.ZodType<string, any, any>>>;

export type UrlFilterValues<S extends UrlFilterSpec> = { [K in keyof S]?: z.infer<S[K]> };

type ParamSource = URLSearchParams | Readonly<Record<string, string | string[] | undefined>>;

function first(source: ParamSource, key: string): string | undefined {
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const value = source[key];
  return Array.isArray(value) ? value[0] : value;
}

export function readUrlFilters<S extends UrlFilterSpec>(spec: S, source: ParamSource): UrlFilterValues<S> {
  const out: UrlFilterValues<S> = {};
  for (const key of Object.keys(spec) as Array<keyof S & string>) {
    const raw = first(source, key);
    if (raw === undefined || raw === "") continue;
    const parsed = spec[key].safeParse(raw);
    if (parsed.success) out[key] = parsed.data as UrlFilterValues<S>[typeof key];
  }
  return out;
}

/** `?a=1&b=2` for the filters with `changes` applied (undefined or "" removes a key); "" when nothing is set. Extra keys (a cursor) follow the spec's. */
export function urlWith<S extends UrlFilterSpec>(
  spec: S,
  current: UrlFilterValues<S>,
  changes: Partial<Record<keyof S & string, string | undefined>> = {},
  extra: Readonly<Record<string, string | undefined>> = {},
): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(spec) as Array<keyof S & string>) {
    const value = key in changes ? changes[key] : current[key];
    if (value !== undefined && value !== "") params.set(key, value);
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== "") params.set(key, value);
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}
