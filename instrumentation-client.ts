/**
 * V2-14 14-01 (14-NOTES D-14a-17): runs in the browser before any app module (Next.js loads it ahead of hydration).
 *
 * zod 4 (the AI SDK, 12A/12B) probes `new Function("")` when it builds its first object schema; the nonce CSP refuses
 * eval and reports the caught probe as a violation. zod's documented `jitless` switch, read from
 * `globalThis.__zod_globalConfig` when zod loads, skips the probe and the eval fast path. It is set here rather than in an
 * inline script because Next's async chunks can run before a later inline script in the document (CI 46312903848: the
 * dashboard not-found loaded with warm chunks).
 */
const zodGlobal = globalThis as typeof globalThis & { __zod_globalConfig?: Record<string, unknown> };
zodGlobal.__zod_globalConfig = Object.assign(zodGlobal.__zod_globalConfig ?? {}, { jitless: true });
