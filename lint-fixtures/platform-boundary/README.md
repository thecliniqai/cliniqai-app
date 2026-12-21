# platform-boundary lint fixtures (V2-13c 13C-01, D-1)

Linted by `tests/security/platform-boundary-lint.spec.ts` at virtual paths (inline configuration off):

- `imports.ts`: every spelling of an import of `features/platform` (static, namespace, re-export, `export *`, `import()`, `require()`,
  a template-literal `import()`, an `@/` path through `..`; 13C-06a adv L4).
  Fails at `app/(dashboard)/x/page.tsx`, `features/billing/x.ts`, `lib/x.ts`, `components/x.tsx`, `app/api/x/route.ts`; passes at
  `app/(platform)/platform/x/page.tsx` and `features/platform/x.ts`.
- `relative.ts`: relative paths into `features/platform` (`../../features/platform/...`, `./../../features/platform/...`). Both lines fail
  at `features/billing/x.ts` and `app/billing/x.ts`; at `app/(dashboard)/x/page.tsx` they resolve to `app/features/platform` (no hit).
