// eslint-config-next 16 ships native flat configs (V2-03 03-06); the FlatCompat / @eslint/eslintrc bridge is gone.
import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * AUTH-01 gates (AUTH_REDESIGN §11, 01-06): no code path may create users through OTP or sign in by a mailbox
 * code. Login is password-only; the only OTP use is the recovery code (`verifyOtp` type `recovery`).
 * Proven by tests/security/auth-lint-gates.spec.ts against the fixtures in lint-fixtures/auth-01/.
 */
const AUTH01_GATES = [
  {
    selector: "Property[key.name=/^(shouldCreateUser|create_user)$/], Property[key.value=/^(shouldCreateUser|create_user)$/]",
    message: "AUTH-01: OTP user creation is banned. Users are created only by seeds/admin flows (AUTH-06/07).",
  },
  {
    selector:
      "MemberExpression[property.name=/^(signInWithOtp|signInWithIdToken|generateLink)$/], MemberExpression[property.value=/^(signInWithOtp|signInWithIdToken|generateLink)$/]",
    message: "AUTH-01: OTP/magic-link/ID-token sign-in and admin.generateLink are banned. Use password sign-in.",
  },
  {
    selector:
      "ObjectPattern > Property[key.name=/^(signInWithOtp|signInWithIdToken|generateLink)$/]",
    message: "AUTH-01: OTP/magic-link/ID-token sign-in and admin.generateLink are banned. Use password sign-in.",
  },
  {
    selector: "Identifier[name=/devOtp/i]",
    message: "AUTH-01: dev OTP shortcuts are banned.",
  },
];

/**
 * P0-01 gates (ADR-0005 Verification 3, plan 01-01d): no `"use server"` export accepts the acting principal from the
 * caller. On modules with the `"use server"` directive, every top-level function (exported directly, or exportable
 * through `export { … }`) is checked: a parameter, a default-assigned or rest parameter, a destructured parameter
 * field or a field of an inline parameter type named `*Override`, `actorSession`, `session`, `client`, `actorId`,
 * `createdBy`/`recordedBy`/`signedBy` (or snake_case) or an acting `tenantId`/`tenant_id` is an error. Target ids
 * (`target_tenant_id`, `doctor_id`, `patientId`) do not match. Named parameter types are covered by the type-aware
 * inventory, `scripts/inventory-server-actions.ts`. Proven by tests/security/override-lint-gates.spec.ts against
 * lint-fixtures/p0-01/.
 */
const P001_BANNED_PARAM =
  "/Override$|^(actorSession|session|client|actorId|actor_id|createdBy|created_by|recordedBy|recorded_by|signedBy|signed_by|tenantId|tenant_id)$/";
const P001_USE_SERVER = 'Program:has(> ExpressionStatement[directive="use server"])';
const P001_TOP_LEVEL_FUNCTIONS = [
  `${P001_USE_SERVER} > FunctionDeclaration`,
  `${P001_USE_SERVER} > ExportNamedDeclaration > FunctionDeclaration`,
  `${P001_USE_SERVER} > ExportDefaultDeclaration > :function`,
  `${P001_USE_SERVER} > VariableDeclaration > VariableDeclarator > :function`,
  `${P001_USE_SERVER} > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > :function`,
];
const P001_PARAM_FORMS = [
  `> Identifier.params[name=${P001_BANNED_PARAM}]`,
  `> AssignmentPattern.params > Identifier.left[name=${P001_BANNED_PARAM}]`,
  `> RestElement.params > Identifier.argument[name=${P001_BANNED_PARAM}]`,
  `> :matches(ObjectPattern.params, AssignmentPattern.params > ObjectPattern.left) Property > Identifier.key[name=${P001_BANNED_PARAM}]`,
  `> :matches(ObjectPattern.params, AssignmentPattern.params > ObjectPattern.left) Property > Literal.key[value=${P001_BANNED_PARAM}]`,
  `> :matches(Identifier, ObjectPattern, AssignmentPattern).params TSTypeAnnotation TSPropertySignature > :matches(Identifier.key[name=${P001_BANNED_PARAM}], Literal.key[value=${P001_BANNED_PARAM}])`,
];
const P001_ACTION_GATES = [
  {
    selector: P001_TOP_LEVEL_FUNCTIONS.flatMap((fn) => P001_PARAM_FORMS.map((form) => `${fn} ${form}`)).join(", "),
    message:
      "P0-01: a \"use server\" export must not accept the acting principal (override, session, client, actor or acting tenant). Derive it from requireServiceContext()/resolveServiceContext() (ADR-0005 D1).",
  },
];

/**
 * P0-01 schema gate (ADR-0005 D1 "as an input field"): zod object literals in `features/** /schema.ts` describe
 * caller input, so they must not carry the acting actor or tenant. Stored shapes that include attribution are plain
 * TypeScript types (e.g. `Vitals` in features/consultation/schema.ts), not zod input schemas. `.omit({ … })` and
 * `target_tenant_id` are allowed.
 */
const P001_BANNED_SCHEMA_KEY =
  "/^(created_by|recorded_by|signed_by|actor_id|tenant_id|createdBy|recordedBy|signedBy|actorId|tenantId)$/";
const P001_SCHEMA_GATES = [
  {
    selector: [
      `CallExpression[callee.property.name=/^(object|strictObject|extend)$/] > ObjectExpression.arguments Property > Identifier.key[name=${P001_BANNED_SCHEMA_KEY}]`,
      `CallExpression[callee.property.name=/^(object|strictObject|extend)$/] > ObjectExpression.arguments Property > Literal.key[value=${P001_BANNED_SCHEMA_KEY}]`,
      `CallExpression[callee.name=/^(object|strictObject)$/] > ObjectExpression.arguments Property > Identifier.key[name=${P001_BANNED_SCHEMA_KEY}]`,
      `CallExpression[callee.name=/^(object|strictObject)$/] > ObjectExpression.arguments Property > Literal.key[value=${P001_BANNED_SCHEMA_KEY}]`,
    ].join(", "),
    message:
      "P0-01: an input schema must not carry the acting actor or tenant (created_by/recorded_by/signed_by/actor_id/tenant_id). The server sets them from the session (ADR-0005 D1).",
  },
];

/**
 * P0-13 gates (V2-02 02-06, IR-F3/AR-M2c): every server entry point must be one the guard inventory
 * (scripts/inventory-server-actions.ts) and so tests/security/guard-*.spec.ts can see. A function-level (inline)
 * `"use server"` action and a route handler named `route.{js,jsx,tsx,mjs,cjs}` are both served by Next but not
 * inventoried. The inventory flags the same shapes. Proven by tests/security/p0-13-lint-gates.spec.ts.
 */
const P013_INLINE_ACTION_GATES = [
  {
    selector: ':function > BlockStatement > ExpressionStatement[directive="use server"]',
    message:
      "P0-13: inline \"use server\" actions are not inventoried by the guard test. Move the action to a \"use server\" module and give it a guard-manifest entry.",
  },
];
const P013_ROUTE_FILE_GATES = [
  {
    selector: "Program",
    message: "P0-13: route handlers must be named route.ts so the guard inventory and tests/security/guard-routes.spec.ts see them.",
  },
];

// Flat-config `no-restricted-syntax` options do not merge across config objects: each file set gets one combined list.
const BASE_RESTRICTED_SYNTAX = [...AUTH01_GATES, ...P001_ACTION_GATES, ...P013_INLINE_ACTION_GATES];

/**
 * V2-03 03-04 boundary gates (P1-34 / ADR-0005 D2+D4+A1, P1-21, P1-25, P1-15). Proven by
 * tests/security/p1-34-lint-gates.spec.ts against lint-fixtures/p1-34/ (README there lists the virtual paths), and
 * counted for the gate by scripts/phase-evidence.mjs (`static-checks.json`). Every message starts with its backlog id
 * (`P1-34:`, `P1-21:`, `P1-25:`, `P1-15:`) so the spec and the counters can count them.
 *
 * They apply to every linted file except the tooling set (`tests/**`, `scripts/**`, root tool configs: ADR-0005 D4
 * excepts tests and scripts, whose local-harness helpers need a privileged client, console output and env reads).
 * An allowance is granted per file set in BOUNDARY_SYNTAX_ZONES / BOUNDARY_IMPORT_ZONES below; each zone receives the
 * whole base list minus only its own allowance (flat-config option lists replace, never merge). Adding a path to the
 * system-factory allow-list or the exception register needs an ADR-0005 amendment accepted at a gate.
 */
const P134 = "P1-34:";
// V2-04 04-03a (P0-12, R-33): no request path sends a patient message; only the job runner does.
const P012 = "P0-12:";
const MESSAGING_SEND_NAMES = [
  "getMessagingProvider",
  "sendDirectSms",
  "sendDirectWhatsApp",
  "Msg91Provider",
  "TwilioProvider",
  "GupshupProvider",
  "DevLoggerProvider",
  "DisabledMessagingProvider",
  "SinkProvider",
];
const MESSAGING_SEND_WHERE =
  "lib/jobs/internal/** (the message.send and message.reply_unmatched handlers) and lib/messaging/**";
// The provider modules themselves, by alias or by any relative spelling (`../messaging/providers/msg91`).
const MESSAGING_PROVIDER_MODULE = String.raw`^(?:@\/lib\/|(?:\.{1,2}\/)+(?:.*\/)?)messaging\/(?:providers(?:\/.*)?|dev-logger)$|^(?:\.{1,2}\/)+(?:providers(?:\/.*)?|dev-logger)$`;
// V2-04 04-03b (P0-12, R-33): the webhook deliverer and its pinned transport, by alias or by any relative spelling
// (`../webhooks/dispatcher`, `./transport`, with or without an extension or `/index`).
const WEBHOOK_DELIVER_MODULE = String.raw`^(?:@\/lib\/|(?:\.{1,2}\/)+(?:.*\/)?)webhooks\/(?:dispatcher|transport)(?:\/index)?(?:\.[cm]?[jt]sx?)?$|^(?:\.{1,2}\/)+(?:dispatcher|transport)(?:\/index)?(?:\.[cm]?[jt]sx?)?$`;
const WEBHOOK_DELIVER_WHERE = "lib/jobs/internal/** (the webhook.deliver handler) and lib/webhooks/**";
// V2-12B 12B-01 (AI §4.1, 12B-PLAN D-5): the AI SDK by any spelling, and the gateway's fake provider (a test seam).
const AI_SDK_MODULE = String.raw`^(?:ai|ai\/.+|@ai-sdk\/.+)$`;
const AI_FAKE_MODULE = String.raw`^(?:@\/lib\/|(?:\.{1,2}\/)+(?:.*\/)?)(?:integrations\/ai\/)?fake(?:\/index)?(?:\.[cm]?[jt]sx?)?$`;
const AI_SDK_WHERE = "lib/integrations/ai/** (the gateway and the Vertex adapter)";
// 12B-05a (adversarial L-2): the adapter itself, so no caller outside the AI module can reach a provider without the gateway's steps.
const AI_ADAPTER_MODULE = String.raw`^(?:@\/lib\/|(?:\.{1,2}\/)+(?:.*\/)?)integrations\/ai\/(?:vertex|provider)(?:\.[cm]?[jt]sx?)?$`;
// The messaging barrel by any spelling (`@/lib/messaging`, `@/lib/messaging/index`, `../../lib/messaging`).
const MESSAGING_BARREL = String.raw`^(?:@\/lib\/|(?:\.{1,2}\/)+(?:.*\/)?)messaging(?:\/index)?$`;
const SYSTEM_TAIL = String.raw`system(?:\/index)?(?:\.[cm]?[jt]sx?)?\/?$`;
// A module specifier that is an alias (`@/`), relative (`./`, `../`) or absolute (`/`) path, never a package name.
const LOCAL_SPEC = String.raw`^(?:@|\.{1,2}|)\/`;
// Any local module named `system`: the factory, a `features/<domain>/system` module, or a non-canonical spelling of one.
const ANY_SYSTEM_MODULE = String.raw`${LOCAL_SPEC}(?:.*\/)?${SYSTEM_TAIL}`;
const JOBS_INTERNAL_MODULE = String.raw`(?:${LOCAL_SPEC}(?:.*\/)?jobs\/internal(?:\/.*)?$|^\.{1,2}\/(?:\.\.\/)*internal(?:\/.*)?$)`;
// 03-13c (M-LINT): every Supabase package, any subpath (supabase-js, ssr, postgrest-js, auth-js, storage-js, …).
const SUPABASE_CLIENT_PACKAGES = String.raw`^@supabase\/`;
const SYSTEM_ALLOWED_WHERE =
  "lib/jobs/internal/**, features/<domain>/system.ts, app/api/{jobs,webhooks}/** and the ADR-0005 exception register";
// 03-13c (M-ALLOWLIST): the tooling and document trees are never imported by app code (a factory wrapper there would
// launder the service role past every zone); alias, relative or traversing spellings.
const TOOLING_TREE_MODULE = String.raw`^(?:@\/|(?:\.\.?\/)+)(?:scripts|tests|docs|lint-fixtures|\.planning)(?:\/|$)`;
// 03-13c (M-LINT): the eslint rules that carry the boundary gates; an inline directive may not name or blanket them.
const BOUNDARY_RULE_IDS = ["@typescript-eslint/no-restricted-imports", "no-restricted-imports", "no-restricted-syntax"];

/** `no-restricted-syntax` boundary groups, keyed so a zone can name the groups it is allowed. */
const BOUNDARY_SYNTAX = {
  // ADR-0005 D4: the service-role key name only in the factory and the env modules.
  secretKey: [
    {
      selector: [
        "Identifier[name=/^SUPABASE_(SECRET|SERVICE_ROLE)_KEY$/]",
        "Literal[value=/SUPABASE_(SECRET|SERVICE_ROLE)_KEY/]",
        "TemplateElement[value.raw=/SUPABASE_(SECRET|SERVICE_ROLE)_KEY/]",
      ].join(", "),
      message: `${P134} the service-role key is read only by lib/supabase/system.ts (getSystemDb) and the env modules (ADR-0005 D4).`,
    },
    {
      // 03-13c (M-LINT, review B M-3 / IND L-3): a secret-key name built from pieces, or a computed read of the env.
      selector: [
        "Literal[value=/^(SUPABASE|SUPABASE_|SECRET|SECRET_|_SECRET|SECRET_KEY|_SECRET_KEY|SERVICE_ROLE|SERVICE_ROLE_|_SERVICE_ROLE|SERVICE_ROLE_KEY|_SERVICE_ROLE_KEY|_KEY|KEY)$/]",
        "TemplateElement[value.raw=/(^|[^A-Z_])(SECRET|SERVICE_ROLE)(_KEY)?($|[^A-Z_])/]",
        'MemberExpression[computed=true][object.type="CallExpression"][object.callee.name="serverEnv"]',
        'MemberExpression[computed=true][property.type!="Literal"][object.name=/env$/i]',
        'VariableDeclarator[init.callee.name="serverEnv"] > ObjectPattern > Property[computed=true]',
        'VariableDeclarator[init.callee.name="serverEnv"] > ObjectPattern > RestElement',
        'SpreadElement > CallExpression[callee.name="serverEnv"]',
        'CallExpression[callee.object.name=/^(Object|Reflect|JSON)$/] > CallExpression.arguments[callee.name="serverEnv"]',
      ].join(", "),
      message: `${P134} read the env through named properties (serverEnv().NAME); a computed, spread or enumerated read, or a secret-key name built from pieces, could reach the service-role key (ADR-0005 D4).`,
    },
  ],
  // ADR-0005 D4: no dynamic import()/require() of the factory, a system module, a jobs internal or a Supabase client
  // package; and no computed import() specifier, which no rule could check.
  dynamicImports: [
    {
      selector: [
        `ImportExpression[source.value=/${ANY_SYSTEM_MODULE}/]`,
        `ImportExpression[source.value=/${JOBS_INTERNAL_MODULE}/]`,
        `ImportExpression[source.value=/${SUPABASE_CLIENT_PACKAGES}/]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${ANY_SYSTEM_MODULE}/]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${JOBS_INTERNAL_MODULE}/]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${SUPABASE_CLIENT_PACKAGES}/]`,
        `TSExternalModuleReference[expression.value=/${ANY_SYSTEM_MODULE}/]`,
        `TSExternalModuleReference[expression.value=/${JOBS_INTERNAL_MODULE}/]`,
        `TSExternalModuleReference[expression.value=/${SUPABASE_CLIENT_PACKAGES}/]`,
        `ImportExpression[source.value=/${TOOLING_TREE_MODULE}/]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${TOOLING_TREE_MODULE}/]`,
      ].join(", "),
      message: `${P134} dynamic import()/require() of the service-role factory, a system module, a jobs internal or a Supabase client package is banned everywhere; use a static import from an allowed path (ADR-0005 D4).`,
    },
    {
      // 03-13c (M-LINT, review B M-3): every other way to load a module at run time, which no rule could check.
      selector: [
        'CallExpression[callee.name="require"]:not([arguments.0.type="Literal"])',
        'Identifier[name="require"]:not(CallExpression > Identifier.callee):not(Property > Identifier.key)',
        'MemberExpression[property.name="require"]',
        'MemberExpression[property.value="require"]',
        "Identifier[name=/^(createRequire|__non_webpack_require__|__webpack_require__)$/]",
      ].join(", "),
      message: `${P134} require() needs a string-literal specifier and may not be aliased, reached as module.require or built with createRequire, so the boundary rules can check it (ADR-0005 D4).`,
    },
    {
      selector: 'ImportExpression:not([source.type="Literal"])',
      message: `${P134} import() needs a string-literal specifier so the boundary rules can check it (ADR-0005 D4).`,
    },
  ],
  // V2-04 04-07a (P0-12; review B L-1): the dynamic forms of the messagingSend / webhookDeliver import gates. A request
  // path may not load the messaging barrel, a provider module or the webhook deliverer / pinned transport with import()
  // or require() either (case-insensitive, as the static gates). Allowed where the static imports are (zones below).
  messagingDynamic: [
    {
      selector: [
        `ImportExpression[source.value=/${MESSAGING_BARREL}/i]`,
        `ImportExpression[source.value=/${MESSAGING_PROVIDER_MODULE}/i]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${MESSAGING_BARREL}/i]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${MESSAGING_PROVIDER_MODULE}/i]`,
      ].join(", "),
      message: `${P012} a request path never sends a message; a dynamic import()/require() of the messaging barrel or a provider module is allowed only in ${MESSAGING_SEND_WHERE} (R-33). Enqueue through @/lib/jobs/enqueue.`,
    },
  ],
  webhookDynamic: [
    {
      selector: [
        `ImportExpression[source.value=/${WEBHOOK_DELIVER_MODULE}/i]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${WEBHOOK_DELIVER_MODULE}/i]`,
      ].join(", "),
      message: `${P012} a request path never delivers a webhook; a dynamic import()/require() of the webhook deliverer or its pinned transport is allowed only in ${WEBHOOK_DELIVER_WHERE} (R-33). Enqueue through @/lib/jobs/enqueue (enqueueWebhookEvent).`,
    },
  ],
  // V2-12B 12B-01: the AI SDK and the fake provider by dynamic import()/require() follow the static aiSdk / aiFake rules.
  aiDynamic: [
    {
      selector: [
        `ImportExpression[source.value=/${AI_SDK_MODULE}/i]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${AI_SDK_MODULE}/i]`,
        `ImportExpression[source.value=/${AI_FAKE_MODULE}/i]`,
        `CallExpression[callee.name="require"][arguments.0.value=/${AI_FAKE_MODULE}/i]`,
      ].join(", "),
      message: `12B-01 (AI §4.1): every LLM call goes through lib/integrations/ai/gateway.ts; the AI SDK is importable only from ${AI_SDK_WHERE} and the fake provider only from tests/**.`,
    },
  ],
  // P1-15 / 03-01: configuration is read through the typed env modules.
  processEnv: [
    {
      selector: [
        'MemberExpression[object.name="process"][property.name="env"]',
        'MemberExpression[object.name="process"][property.value="env"]',
        'MemberExpression[object.property.name="process"][property.name="env"]',
        'VariableDeclarator[init.name="process"] > ObjectPattern > Property[key.name="env"]',
      ].join(", "),
      message:
        "P1-15: read configuration through serverEnv() (lib/env-server.ts) or publicEnv (lib/env.ts); process.env is confined to the env modules, next.config.ts, instrumentation.ts and lib/log/client.ts (03-01).",
    },
  ],
  // P1-25 / 03-09c: the typed logger replaces console.*.
  console: [
    {
      selector: [
        'MemberExpression[object.name="console"]',
        'MemberExpression[object.property.name="console"]',
        'VariableDeclarator[init.name="console"]',
      ].join(", "),
      message:
        "P1-25: log through the typed logger (log from @/lib/log on the server, reportClientError from @/lib/log/client in client code); console is confined to lib/log/client.ts.",
    },
  ],
  // P1-25 / 03-13 (High re-verify, Low): a raw process.stdout / process.stderr write bypasses both the typed logger and
  // the console scrubber (lib/observability/console-scrub.ts cannot wrap the streams without breaking the logger).
  // Any reach of the two streams (member, computed, destructured, through globalThis or imported from node:process) is
  // confined to lib/log/** and lib/observability/**.
  rawStream: [
    {
      selector: [
        'MemberExpression[object.name="process"][property.name=/^(stdout|stderr)$/]',
        'MemberExpression[object.name="process"][property.value=/^(stdout|stderr)$/]',
        'MemberExpression[object.property.name="process"][property.name=/^(stdout|stderr)$/]',
        'VariableDeclarator[init.name="process"] > ObjectPattern > Property[key.name=/^(stdout|stderr)$/]',
        'ImportDeclaration[source.value=/^(node:)?process$/] > ImportSpecifier[imported.name=/^(stdout|stderr)$/]',
        'MemberExpression[object.callee.name="require"][object.arguments.0.value=/^(node:)?process$/][property.name=/^(stdout|stderr)$/]',
      ].join(", "),
      message:
        "P1-25: write output through the typed logger (log from @/lib/log); process.stdout / process.stderr are confined to lib/log/** and lib/observability/**, where output is scrubbed.",
    },
  ],
  // P1-25 / 03-09c handoff: the server logger (and the module that uses it) must not enter client bundles.
  clientLog: [
    {
      selector: `Program:has(> ExpressionStatement[directive="use client"]) ImportDeclaration[source.value=/^@\\/lib\\/(log(\\/index|\\/request-id)?|errors\\/client-message)$/]`,
      message:
        "P1-25: \"use client\" code reports errors through reportClientError (@/lib/log/client); @/lib/log, @/lib/log/request-id and @/lib/errors/client-message are server-only.",
    },
  ],
  // P1-21 / 03-05: clinic dates come from lib/datetime, never from a UTC timestamp's text or a fixed offset.
  utcDate: [
    {
      selector: [
        'CallExpression[callee.property.name=/^(split|slice|substring|substr)$/][callee.object.callee.property.name=/^(toISOString|toJSON)$/]',
        'CallExpression[callee.property.name="split"][arguments.0.value="T"]',
        "Literal[value=/T00:00:00|T23:59:59|\\+05:30/]",
        "TemplateElement[value.raw=/T00:00:00|T23:59:59|\\+05:30/]",
      ].join(", "),
      message:
        "P1-21: a UTC \"today\"/day-window pattern (toISOString() cut, .split(\"T\"), T00:00:00 / T23:59:59 / +05:30 literal); use lib/datetime (todayInTz, ymdOf, dayWindowUtc, weekdayOfYmd).",
    },
  ],
};
const boundarySyntax = (allow = []) =>
  Object.entries(BOUNDARY_SYNTAX)
    .filter(([group]) => !allow.includes(group))
    .flatMap(([, gates]) => gates);
const appSyntax = (allow = []) => ["error", ...BASE_RESTRICTED_SYNTAX, ...boundarySyntax(allow)];

/**
 * `@typescript-eslint/no-restricted-imports` boundary groups (static `import` / `export … from` / `import x =
 * require()`; the dynamic forms are BOUNDARY_SYNTAX.dynamicImports). Regex patterns are case-insensitive.
 */
const BOUNDARY_IMPORT_PATTERNS = {
  // 03-13c (M-LINT): a VALUE import from any Supabase package or subpath makes or reaches a client (createClient,
  // new SupabaseClient, GoTrueAdminApi, PostgrestClient, @supabase/ssr/dist/…). Only the factory and the three
  // cookie-session modules may; each of them is narrowed to its own names below. Type imports are allowed.
  supabaseValue: {
    regex: SUPABASE_CLIENT_PACKAGES,
    allowTypeImports: true,
    message: `${P134} a value import from a Supabase package (any package or subpath) creates a second client factory; the only ones are lib/supabase/system.ts (getSystemDb) and the cookie-session modules lib/supabase/{server,client}.ts and proxy.ts. Type imports are allowed (ADR-0005 D2/D4).`,
  },
  // 03-13c (M-ALLOWLIST): app code never imports scripts/, tests/, docs/, lint-fixtures/ or .planning/.
  toolingTree: {
    regex: TOOLING_TREE_MODULE,
    message: `${P134} app code may not import scripts/, tests/, docs/, lint-fixtures/ or .planning/: a helper there is outside every boundary zone (ADR-0005 D4).`,
  },
  factory: {
    regex: String.raw`^@\/lib\/supabase\/${SYSTEM_TAIL}`,
    message: `${P134} the service-role factory (@/lib/supabase/system) is importable only from ${SYSTEM_ALLOWED_WHERE} (ADR-0005 D2/D4).`,
  },
  featureSystem: {
    regex: String.raw`^@\/features\/[^/]+\/${SYSTEM_TAIL}`,
    message: `${P134} a features/<domain>/system module runs on the service role and is importable only from ${SYSTEM_ALLOWED_WHERE}; features/sharing/system also from the five ADR-0005 A1 share routes, features/auth/system also from the Send Email hook route (proposed A3) and invite acceptance (proposed A4).`,
  },
  // Relative, absolute or traversing spellings of a system module (`./system`, `../../lib/supabase/system`, …).
  otherSystem: {
    regex: String.raw`^(?!@\/lib\/supabase\/${SYSTEM_TAIL})(?!@\/features\/[^/]+\/${SYSTEM_TAIL})${ANY_SYSTEM_MODULE}`,
    message: `${P134} import a system module only by its canonical alias (@/lib/supabase/system, @/features/<domain>/system) and only from ${SYSTEM_ALLOWED_WHERE} (ADR-0005 D4).`,
  },
  // V2-04 04-03a (P0-12, R-33): the provider factory, the direct senders and the provider classes, from the barrel or
  // the provider modules, only in lib/jobs/internal/** and lib/messaging/** (04-03c deleted the inbound route's allowance;
  // sendDirectSms/sendDirectWhatsApp are deleted and stay banned by name).
  messagingSend: [
    {
      regex: MESSAGING_BARREL,
      importNames: MESSAGING_SEND_NAMES,
      allowTypeImports: true,
      message: `${P012} a request path never sends a message; enqueue through @/lib/jobs/enqueue. The provider factory and the direct senders are importable only from ${MESSAGING_SEND_WHERE} (R-33).`,
    },
    {
      regex: MESSAGING_PROVIDER_MODULE,
      allowTypeImports: true,
      message: `${P012} a request path never sends a message; enqueue through @/lib/jobs/enqueue. The messaging provider modules are importable only from ${MESSAGING_SEND_WHERE} (R-33).`,
    },
  ],
  // V2-04 04-03b (P0-12, R-33): no request path delivers a webhook (the 03-10 fire-and-forget dispatch is gone).
  webhookDeliver: {
    regex: WEBHOOK_DELIVER_MODULE,
    allowTypeImports: true,
    message: `${P012} a request path never delivers a webhook; enqueue through @/lib/jobs/enqueue (enqueueWebhookEvent). The webhook deliverer and its pinned transport are importable only from ${WEBHOOK_DELIVER_WHERE} (R-33).`,
  },
  // V2-09e 09E-03 (R-14): the client data layer is memory only. No persister (it would write patient data to storage) and no devtools.
  queryPersist: {
    regex: String.raw`^@tanstack\/(?:[^/]*persist[^/]*|react-query-devtools|query-devtools|query-broadcast-client-experimental)(?:\/|$)`,
    message: "R-14: the client data layer (@tanstack/react-query) is memory only: no persister package, no devtools and no broadcast client (a persister would put patient data into browser storage, PWA_STRATEGY D-4; a broadcast client would share one tab's cache with the others, across a clinic switch).",
  },
  // V2-12B 12B-01 (AI §4.1 "no other import path to the provider", D-5): the AI SDK only in lib/integrations/ai/**; the fake provider nowhere
  // in app code (tests are excepted from the boundary gates).
  aiSdk: {
    regex: AI_SDK_MODULE,
    message: `12B-01 (AI §4.1): every LLM call goes through lib/integrations/ai/gateway.ts; the AI SDK (ai, @ai-sdk/*) is importable only from ${AI_SDK_WHERE}.`,
  },
  aiAdapter: {
    regex: AI_ADAPTER_MODULE,
    allowTypeImports: true,
    message: `12B-05a (AI §4.1): the Vertex adapter is reached only through lib/integrations/ai/gateway.ts (deployProvider + generateScribe); importable from ${AI_SDK_WHERE} only.`,
  },
  aiFake: {
    regex: AI_FAKE_MODULE,
    message: "12B-01 (D-5): lib/integrations/ai/fake.ts is a test seam, importable from tests/** only; production code has no path to it.",
  },
  jobsInternal: {
    regex: JOBS_INTERNAL_MODULE,
    message: `${P134} lib/jobs/internal (claim, handlers, runner) is importable only from app/api/jobs/** and lib/jobs/internal/**; request paths use the lib/jobs enqueue surface (ADR-0005 D2).`,
  },
};
/** The narrowed Supabase allowance of the factory and of the cookie-session modules (zones below). */
const SUPABASE_FACTORY_ONLY = {
  paths: [
    {
      name: "@supabase/supabase-js",
      allowImportNames: ["createClient"],
      allowTypeImports: true,
      message: `${P134} the factory imports createClient only from @supabase/supabase-js (ADR-0005 D2/D4).`,
    },
  ],
  patterns: [
    {
      regex: String.raw`^@supabase\/(?!supabase-js$)`,
      allowTypeImports: true,
      message: `${P134} the factory imports createClient from the bare @supabase/supabase-js only (ADR-0005 D2/D4).`,
    },
  ],
};
const SUPABASE_SSR_ONLY = {
  paths: [
    {
      name: "@supabase/ssr",
      allowImportNames: ["createServerClient", "createBrowserClient"],
      allowTypeImports: true,
      message: `${P134} the cookie-session modules import createServerClient / createBrowserClient only (ADR-0005 D4).`,
    },
  ],
  patterns: [
    {
      regex: String.raw`^@supabase\/(?!ssr$)`,
      allowTypeImports: true,
      message: `${P134} the cookie-session modules import from the bare @supabase/ssr only (ADR-0005 D4).`,
    },
  ],
};
// ADR-0005 A1: features/sharing/system from the five public share routes, and no other features/*/system.
const A1_SHARING_ONLY = {
  regex: String.raw`^@\/features\/(?!sharing\/${SYSTEM_TAIL})[^/]+\/${SYSTEM_TAIL}`,
  message: `${P134} the ADR-0005 A1 share routes may import features/sharing/system only.`,
};
// Proposed ADR-0005 A3 (V2-04 04-03c, R-43): the Send Email hook route may import features/auth/system, and no other
// features/*/system (nor the factory itself).
const A3_AUTH_ONLY = {
  regex: String.raw`^@\/features\/(?!auth\/${SYSTEM_TAIL})[^/]+\/${SYSTEM_TAIL}`,
  message: `${P134} the Send Email hook route (proposed ADR-0005 A3) may import features/auth/system only.`,
};
// Proposed ADR-0005 A4 (V2-05 05-07b, R-44): invite acceptance (features/auth/invite-flows.ts) may import
// features/auth/system, and no other features/*/system (nor the factory itself). Owner: AUTH-06 (V2-05); review the
// allowance when invite acceptance moves off the Auth admin API.
const A4_AUTH_ONLY = {
  regex: String.raw`^@\/features\/(?!auth\/${SYSTEM_TAIL})[^/]+\/${SYSTEM_TAIL}`,
  message: `${P134} invite acceptance (proposed ADR-0005 A4) may import features/auth/system only.`,
};
// Proposed ADR-0005 A5 (V2-13b 13B-02, plan D-4): the owner billing server actions store the created provider subscription and
// apply provider truth through features/subscriptions/system after their session, role and clinic checks; that module only.
const A5_SUBSCRIPTIONS_ONLY = {
  regex: String.raw`^(@\/features\/(?!subscriptions\/${SYSTEM_TAIL})[^/]+\/${SYSTEM_TAIL}|\.\/(?!system$).*system$)`,
  message: `${P134} the owner billing actions (proposed ADR-0005 A5) may import features/subscriptions/system only.`,
};
// Proposed ADR-0005 A6 (V2-13c 13C-02, plan D-14): the platform portal actions delete a clinic member's TOTP factors through
// features/platform/system (Auth admin API) after the admin check and the audited platform.reset_member_mfa_record RPC; that module only.
const A6_PLATFORM_ONLY = {
  regex: String.raw`^(@\/features\/(?!platform\/${SYSTEM_TAIL})[^/]+\/${SYSTEM_TAIL}|\.\/(?!system$).*system$)`,
  message: `${P134} the platform portal actions (proposed ADR-0005 A6) may import features/platform/system only.`,
};
const appImports = (allow = [], extraPatterns = [], extraPaths = []) => [
  "error",
  {
    paths: extraPaths,
    patterns: [
      ...Object.entries(BOUNDARY_IMPORT_PATTERNS)
        .filter(([group]) => !allow.includes(group))
        .flatMap(([, pattern]) => [pattern].flat()),
      ...extraPatterns,
    ],
  },
];

const SYSTEM_MODULES = ["factory", "featureSystem", "otherSystem"];

/**
 * The ADR-0005 exception register: paths outside the D2 allow-list that may still acquire the system client, each with
 * an owner. V2-04 04-03c deleted the V2-04 entries (`app/api/cron/**`, `lib/messaging/dispatcher.ts`, `lib/webhooks/**`);
 * V2-12A 12A-05 (P1-37) deleted the last one, `/api/v1` (`app/api/v1/**`, `lib/api/**`): the API runs as anon-granted
 * definer RPCs. Empty; exported through P134_CENSUS so the counters (scripts/ci/p1-34-counters.mjs) report it.
 */
const ADR0005_REGISTER = [];

/**
 * Syntax allowances. Zones are disjoint from each other (except lib/log/client.ts inside lib/log/**, ordered so the
 * narrower zone wins and repeats the wider allowance) and from the schema/route zones in the config below.
 */
const BOUNDARY_SYNTAX_ZONES = [
  { files: ["lib/supabase/system.ts"], allow: ["secretKey"] },
  { files: ["lib/env.ts", "lib/env-server.ts"], allow: ["secretKey", "processEnv"] },
  { files: ["next.config.ts", "instrumentation.ts"], allow: ["processEnv"] },
  // 03-13 (High re-verify, Low): the typed logger and the scrubber own the raw output streams. Listed before
  // lib/log/client.ts, which overlaps it and so repeats the allowance (a later zone replaces the option list).
  { files: ["lib/log/**", "lib/observability/**"], allow: ["rawStream"] },
  // 03-09a: the dev-only client reporter reads NODE_ENV and writes one console.warn (03-09c census: the only site).
  { files: ["lib/log/client.ts"], allow: ["processEnv", "console", "rawStream"] },
  { files: ["lib/datetime/**"], allow: ["utcDate"] },
  // V2-04 04-07a (P0-12): the dynamic forms follow the static messagingSend / webhookDeliver allowances.
  { files: ["lib/messaging/**"], allow: ["messagingDynamic"] },
  { files: ["lib/webhooks/**"], allow: ["webhookDynamic"] },
  { files: ["lib/jobs/internal/**"], allow: ["messagingDynamic", "webhookDynamic"] },
];

/** Import allowances, in order: a later zone overrides an earlier one for the files both match. */
const BOUNDARY_IMPORT_ZONES = [
  {
    files: ["lib/supabase/system.ts"],
    allow: ["supabaseValue"],
    extraPatterns: SUPABASE_FACTORY_ONLY.patterns,
    extraPaths: SUPABASE_FACTORY_ONLY.paths,
  },
  {
    files: ["lib/supabase/server.ts", "lib/supabase/client.ts", "proxy.ts"],
    allow: ["supabaseValue"],
    extraPatterns: SUPABASE_SSR_ONLY.patterns,
    extraPaths: SUPABASE_SSR_ONLY.paths,
  },
  // ADR-0005 D2 allow-list. lib/jobs: only the internals (zone at the end), never the enqueue surface that request
  // paths import (03-13c M-ALLOWLIST).
  { files: ["features/*/system.ts", "app/api/webhooks/**"], allow: SYSTEM_MODULES },
  // V2-04 04-03a (P0-12): the messaging modules themselves (the barrel re-exports the providers it builds).
  { files: ["lib/messaging/**"], allow: ["messagingSend"] },
  // V2-04 04-03b (P0-12): the webhook modules themselves (the deliverer imports the pinned transport). Not a system
  // path: 04-03c removed lib/webhooks/** from the register (no module there acquires the system client).
  { files: ["lib/webhooks/**"], allow: ["webhookDeliver"] },
  // Proposed ADR-0005 A3 (V2-04 04-03c, R-43): the Send Email hook route records the signed webhook-id through
  // features/auth/system after its signature check; features/auth/system only (not the factory, not another domain).
  {
    files: ["app/api/auth/send-email/route.ts"],
    allow: ["featureSystem"],
    extraPatterns: [A3_AUTH_ONLY],
  },
  // Proposed ADR-0005 A4 (V2-05 05-07b, R-44): invite acceptance creates or completes the invitee's account through the
  // Auth admin API (features/auth/system) after its token, Turnstile and password checks; that module only.
  {
    files: ["features/auth/invite-flows.ts"],
    allow: ["featureSystem"],
    extraPatterns: [A4_AUTH_ONLY],
  },
  // Proposed ADR-0005 A5 (V2-13b 13B-02, D-4): the owner billing actions (features/subscriptions/commands.ts) reach provider truth
  // through features/subscriptions/system after their session, role and clinic checks; that module only.
  {
    files: ["features/subscriptions/commands.ts"],
    allow: ["featureSystem"],
    extraPatterns: [A5_SUBSCRIPTIONS_ONLY],
  },
  // Proposed ADR-0005 A6 (V2-13c 13C-02, D-14): the platform portal actions (features/platform/actions.ts) reach the Auth admin API
  // through features/platform/system after the admin check and the audited RPC; that module only.
  {
    files: ["features/platform/actions.ts"],
    allow: ["featureSystem"],
    extraPatterns: [A6_PLATFORM_ONLY],
  },
  // Proposed ADR-0005 A7 (V2-13c 13C-03, D-7): the owner's export download route signs a 15-minute URL through
  // features/subscriptions/system after the session, recent-auth and tenant_export_download checks; that module only.
  {
    files: ["app/api/billing/export/\\[id\\]/route.ts"],
    allow: ["featureSystem"],
    extraPatterns: [A5_SUBSCRIPTIONS_ONLY],
  },
  // ADR-0005 A1: the five public share routes (minimatch escapes the brackets of the dynamic segment).
  {
    files: [
      "app/api/r/\\[token\\]/route.ts",
      "app/r/\\[token\\]/page.tsx",
      "app/api/reports/view/route.ts",
      "app/reports/view/page.tsx",
      "app/api/reschedule/\\[token\\]/route.ts",
    ],
    allow: ["featureSystem"],
    extraPatterns: [A1_SHARING_ONLY],
  },
  // V2-12B 12B-01: the gateway and the Vertex adapter are the only importers of the AI SDK (never of the fake provider).
  { files: ["lib/integrations/ai/**"], allow: ["aiSdk", "aiAdapter"] },
  // ADR-0005 D2: the jobs runner route and the jobs internals (after lib/jobs/** so the internals get the superset).
  { files: ["lib/jobs/internal/**", "app/api/jobs/**"], allow: [...SYSTEM_MODULES, "jobsInternal"] },
  // P0-12 (R-33): only the internals (the message.send / webhook.deliver handlers) build a provider or deliver a
  // webhook; the runner route does not.
  { files: ["lib/jobs/internal/**"], allow: [...SYSTEM_MODULES, "jobsInternal", "messagingSend", "webhookDeliver"] },
];

// ADR-0005 D4: tests and scripts are excepted from the boundary gates; so are the root tool configs. V2-04 04-05a:
// `ops/**` (backup, restore drill and backup evidence: operator tooling run with tsx/bash, never imported by the app)
// joins with the same exceptions as `scripts/**`.
const TOOLING_FILES = [
  "tests/**",
  "scripts/**",
  "ops/**",
  "eslint.config.mjs",
  "playwright.config.ts",
  "vitest.config.ts",
  "postcss.config.mjs",
];

/**
 * 03-13c (M-LINT, review B M-3): an inline directive cannot switch a boundary gate off. Reports any `eslint-disable*`
 * comment that names a boundary rule or names no rule at all (a blanket disable), and any `/* eslint … *\/` rule
 * configuration comment for a boundary rule, in app code. The census (scripts/ci/p1-34-counters.mjs) and
 * tests/security/p1-34-lint-gates.spec.ts additionally lint with inline configuration off, so a gate silenced by a
 * directive this rule cannot see still counts.
 */
const BOUNDARY_DIRECTIVE = /^\s*(eslint-disable(?:-next-line|-line)?|eslint-enable|eslint)(?:\s+([\s\S]*?))?(?:\s+--[\s\S]*)?\s*$/;
const boundaryDirectivePlugin = {
  rules: {
    /**
     * V2-13c 13C-01 (D-1, SUB §9.1; T-13C-08): `features/platform/**` (the platform admin portal's code) is importable only from
     * `app/(platform)/**` and from `features/platform/**` itself. Any static import, re-export, `import()` or `require()` of it
     * from other app code fails, whether by the `@/` alias or a relative path. Tooling (tests, scripts) is exempt (config below).
     * Proven by tests/security/platform-boundary-lint.spec.ts against lint-fixtures/platform-boundary/.
     */
    "no-platform-import": {
      meta: { type: "problem", schema: [], docs: { description: "features/platform is importable only from app/(platform)." } },
      create(context) {
        const root = context.cwd ?? process.cwd();
        const filename = context.filename;
        const rel = path.relative(root, filename).split(path.sep).join("/");
        if (rel.startsWith("app/(platform)/") || rel.startsWith("features/platform/")) return {};
        const dir = path.dirname(filename);
        const platformDir = path.join(root, "features", "platform");
        const hits = (source) => {
          if (typeof source !== "string") return false;
          // 13C-06a (adv L4): `@/` resolves to the repository root, so `@/features/../features/platform` and `@/./features/platform` hit too.
          if (source.startsWith("@/") || source.startsWith(".")) {
            const resolved = source.startsWith("@/") ? path.resolve(root, source.slice(2)) : path.resolve(dir, source);
            return resolved.toLowerCase() === platformDir.toLowerCase() || resolved.toLowerCase().startsWith((platformDir + path.sep).toLowerCase());
          }
          return false;
        };
        const check = (node, source) => {
          if (hits(source)) {
            context.report({
              node,
              message: `${P134} features/platform is the platform admin portal's code (V2-13c D-1): import it only from app/(platform)/**.`,
            });
          }
        };
        return {
          ImportDeclaration: (node) => check(node, node.source.value),
          ExportNamedDeclaration: (node) => node.source && check(node, node.source.value),
          ExportAllDeclaration: (node) => check(node, node.source.value),
          ImportExpression: (node) =>
            node.source.type === "Literal"
              ? check(node, node.source.value)
              : node.source.type === "TemplateLiteral" && node.source.expressions.length === 0 && check(node, node.source.quasis[0].value.cooked),
          CallExpression: (node) => {
            if (node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments[0]?.type === "Literal") {
              check(node, node.arguments[0].value);
            }
          },
        };
      },
    },
    // V2-06 06-08: React Compiler rules are waived only through scripts/ci/react-compiler-waivers.json (time-boxed,
    // counted), never by an inline directive.
    "no-compiler-rule-directive": {
      meta: { type: "problem", schema: [], docs: { description: "No inline directive may disable a React Compiler rule." } },
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              const match = BOUNDARY_DIRECTIVE.exec(comment.value);
              if (!match) continue;
              const [, kind, rest = ""] = match;
              if (kind === "eslint-enable") continue;
              if (kind === "eslint" && comment.type !== "Block") continue;
              const names = kind === "eslint"
                ? [...rest.matchAll(/([@\w/-]+)\s*:/g)].map((m) => m[1])
                : rest.split(",").map((n) => n.trim()).filter(Boolean);
              if (names.some((n) => REACT_COMPILER_RULE_IDS.includes(n))) {
                context.report({
                  loc: comment.loc,
                  message: `R-30: an inline eslint directive may not disable or reconfigure the React Compiler rules (${REACT_COMPILER_RULE_IDS.join(", ")}); fix the code or add a time-boxed entry to scripts/ci/react-compiler-waivers.json.`,
                });
              }
            }
          },
        };
      },
    },
    "no-boundary-directive": {
      meta: { type: "problem", schema: [], docs: { description: "No inline directive may disable a P1-34 boundary gate." } },
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              const match = BOUNDARY_DIRECTIVE.exec(comment.value);
              if (!match) continue;
              const [, kind, rest = ""] = match;
              if (kind === "eslint-enable") continue;
              if (kind === "eslint" && comment.type !== "Block") continue;
              const names = kind === "eslint"
                ? [...rest.matchAll(/([@\w/-]+)\s*:/g)].map((m) => m[1])
                : rest.split(",").map((n) => n.trim()).filter(Boolean);
              const blanket = kind !== "eslint" && names.length === 0;
              const boundary = names.some((n) => BOUNDARY_RULE_IDS.includes(n) || n === "clinicos/no-boundary-directive");
              if (blanket || boundary) {
                context.report({
                  loc: comment.loc,
                  message: `${P134} an inline eslint directive may not disable or reconfigure the boundary gates (${BOUNDARY_RULE_IDS.join(", ")}) or blanket-disable all rules in app code; fix the code or amend ADR-0005.`,
                });
              }
            }
          },
        };
      },
    },
  },
};

/**
 * V2-06 06-08 (R-30, 03-06 carry-over): React Compiler rules of eslint-plugin-react-hooks 7 are back at "error". The
 * v1 sites that remain are time-boxed per-file waivers in scripts/ci/react-compiler-waivers.json (file, rule, exact
 * site count, owner phase, ≤ 90 days), each applied below as a per-file "warn" override; an expired entry is no
 * longer applied, so the file fails lint again. Inline directives cannot switch these rules off
 * (`clinicos/no-compiler-rule-directive`). tests/ci/react-compiler-waivers.spec.ts proves all of it.
 */
export const REACT_COMPILER_RULES = ["set-state-in-effect", "purity", "immutability"];
const REACT_COMPILER_RULE_IDS = REACT_COMPILER_RULES.map((rule) => `react-hooks/${rule}`);
export const REACT_COMPILER_WAIVERS = (() => {
  const { waivers } = JSON.parse(readFileSync(new URL("./scripts/ci/react-compiler-waivers.json", import.meta.url), "utf8"));
  if (!Array.isArray(waivers)) throw new Error("react-compiler-waivers.json: `waivers` must be an array");
  for (const w of waivers) {
    if (typeof w?.file !== "string" || !REACT_COMPILER_RULES.includes(w?.rule) || !/^\d{4}-\d{2}-\d{2}$/.test(w?.expires ?? "")) {
      throw new Error(`react-compiler-waivers.json: malformed entry ${JSON.stringify(w)}`);
    }
  }
  return waivers;
})();
/** Today's UTC date: an entry applies through its `expires` day. */
const TODAY_UTC = new Date().toISOString().slice(0, 10);
/** A literal path as a flat-config glob (app routes contain `(group)` and `[param]`). */
const literalGlob = (file) => file.replace(/[()[\]{}*?!+@]/g, "\\$&");
const REACT_COMPILER_WAIVER_CONFIGS = REACT_COMPILER_WAIVERS.filter((w) => w.expires >= TODAY_UTC).map((w) => ({
  files: [literalGlob(w.file)],
  rules: { [`react-hooks/${w.rule}`]: "warn" },
}));

/**
 * V2-06 06-01a (DESIGN_SYSTEM §8, §10) put every rule of eslint-plugin-jsx-a11y's `recommended` set at "warn" (report
 * mode); V2-11 11-06 (M5, X-4) switches them to "error", options kept, with the violations fixed. The plugin object is
 * the one eslint-config-next already registers (read from the imported config array, no second import of the package).
 */
const JSX_A11Y_RULES = (() => {
  const plugin = nextCoreWebVitals.find((c) => c.plugins?.["jsx-a11y"])?.plugins["jsx-a11y"];
  const recommended = plugin?.configs?.recommended?.rules;
  if (!recommended) throw new Error("eslint.config.mjs: eslint-config-next no longer registers jsx-a11y with a recommended config");
  return Object.fromEntries(
    Object.entries(recommended).map(([rule, level]) => [
      rule,
      Array.isArray(level) ? (level[0] === "off" || level[0] === 0 ? level : ["error", ...level.slice(1)]) : level === "off" || level === 0 ? level : "error",
    ]),
  );
})();
// A card-style label (control, then a title and a caption line) holds its text one element deeper than the rule's
// default depth of 2 looks; 3 reads it (11-06). Every other option stays the recommended one.
JSX_A11Y_RULES["jsx-a11y/label-has-associated-control"] = ["error", { depth: 3 }];

const eslintConfig = [
  {
    ignores: [
      // Generated or tool-owned (git-ignored): Next build output and the project-local GSD install.
      ".next/**",
      ".claude/**",
      "next-env.d.ts",
      // Lint-gate fixtures violate the rules on purpose; tests/security/*-lint-gates.spec.ts lint them explicitly.
      "lint-fixtures/**",
      // V2-02 02-01: tooling and report output, and docs (no app code; the vendored docs/temp template was removed in V2-11 11-06).
      "docs/**",
      "coverage/**",
      "playwright-report/**",
      "test-results/**",
      "blob-report/**",
      "playwright/.auth/**",
      ".agents/**",
      ".opencode/**",
      ".gsd/**",
      "supabase/.temp/**",
    ],
  },
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    plugins: { clinicos: boundaryDirectivePlugin },
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "no-restricted-syntax": appSyntax(),
      "@typescript-eslint/no-restricted-imports": appImports(),
      "clinicos/no-boundary-directive": "error",
      "clinicos/no-platform-import": "error",
    },
  },
  {
    // Same file set as eslint-config-next's `next` object, which is where the react-hooks plugin is registered.
    files: ["**/*.{js,jsx,mjs,ts,tsx,mts,cts}"],
    rules: {
      // eslint-plugin-react-hooks 7 (pulled in by eslint-config-next 16, V2-03 03-06) adds React Compiler rules whose
      // recommended level is "error". V2-03 set them to "warn" for 35 v1 sites (03-06-NEXT16.md); V2-06 06-08 raises
      // them back to "error" (R-30): 13 sites fixed, the rest waived per file below until their owner phase.
      ...Object.fromEntries(REACT_COMPILER_RULE_IDS.map((id) => [id, "error"])),
      "clinicos/no-compiler-rule-directive": "error",
      ...JSX_A11Y_RULES,
    },
  },
  ...REACT_COMPILER_WAIVER_CONFIGS,
  {
    files: ["features/**/schema.ts"],
    rules: {
      "no-restricted-syntax": [...appSyntax(), ...P001_SCHEMA_GATES],
    },
  },
  {
    files: ["app/**/route.js", "app/**/route.jsx", "app/**/route.tsx", "app/**/route.mjs", "app/**/route.cjs"],
    rules: {
      "no-restricted-syntax": [...appSyntax(), ...P013_ROUTE_FILE_GATES],
    },
  },
  ...BOUNDARY_SYNTAX_ZONES.map(({ files, allow }) => ({
    files,
    rules: { "no-restricted-syntax": appSyntax(allow) },
  })),
  ...BOUNDARY_IMPORT_ZONES.map(({ files, allow, extraPatterns, extraPaths }) => ({
    files,
    rules: { "@typescript-eslint/no-restricted-imports": appImports(allow, extraPatterns, extraPaths) },
  })),
  {
    // Last, so it wins over every zone above: tooling keeps the AUTH-01 / P0-01 / P0-13 gates only.
    files: TOOLING_FILES,
    rules: {
      "no-restricted-syntax": ["error", ...BASE_RESTRICTED_SYNTAX],
      "@typescript-eslint/no-restricted-imports": "off",
      "clinicos/no-boundary-directive": "off",
      "clinicos/no-platform-import": "off",
    },
  },
  // Every e2e axe scan waits for running fades (tests/e2e/support/axe.ts); a direct import would scan a colour mid-fade.
  {
    files: ["tests/e2e/**/*.ts"],
    ignores: ["tests/e2e/support/axe.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { paths: [{ name: "@axe-core/playwright", message: "Import AxeBuilder from tests/e2e/support/axe: it waits for running animations first." }] },
      ],
    },
  },
];

/**
 * Census inputs for scripts/phase-evidence.mjs (`static-checks.json`): a Supabase value-import restriction and the
 * system-module patterns of the gates above, applied to every app-code file through `overrideConfig` so ESLint itself lists the
 * service-role factory (expected `lib/supabase/system.ts` only) and every importer of a system module.
 */
export const P134_CENSUS = {
  // 03-13c: any value import from a Supabase package other than the bare @supabase/ssr (the cookie-session clients) is
  // a client factory, whatever the name (createClient, SupabaseClient, GoTrueAdminApi, PostgrestClient, a subpath).
  factoryPattern: { regex: String.raw`^@supabase\/(?!ssr$)`, allowTypeImports: true },
  boundaryRuleIds: BOUNDARY_RULE_IDS,
  // V2-04 04-03c: the exception register as configured (the zone above is built from the same list).
  exceptionRegister: ADR0005_REGISTER,
  systemPatterns: {
    factory: BOUNDARY_IMPORT_PATTERNS.factory.regex,
    featureSystem: BOUNDARY_IMPORT_PATTERNS.featureSystem.regex,
    otherSystem: BOUNDARY_IMPORT_PATTERNS.otherSystem.regex,
  },
};

export default eslintConfig;
