import { z } from 'zod';
import { Mode } from './workflow.js';

/** Configuration contract version; evolves independently from the package version. */
export const QAIRA_CONFIG_VERSION = 1 as const;

// Sections use `.prefault({})`, not `.default({})`: zod 4 returns a default as it is, so
// `.default({})` would yield an empty section instead of one filled with its own defaults.
export const QairaConfig = z.object({
  version: z
    .literal(QAIRA_CONFIG_VERSION)
    .describe('Configuration contract version, not CLI version.'),
  mode: Mode.default('LITE').describe('Gate policy: LITE, FULL, or TRUST.'),
  // The application under test. `baseUrl` is read by run / snapshot / fix /
  // test (CLI `--base-url` overrides it per run). OPTIONAL, not defaulted — a
  // `.prefault({})` would make `qaira init` serialize an empty `app: {}` stub
  // into every config, and a user later hand-adding an `app:` block would then
  // hit a duplicate-key YAML error. Callers use `config?.app?.baseUrl`.
  app: z
    .object({
      baseUrl: z
        .string()
        .url()
        .optional()
        .describe('Application under test; --base-url overrides it.'),
    })
    .optional(),
  llm: z
    .object({
      // Which LLM provider backs every skill. Default stays anthropic so
      // existing projects are unchanged. Set `openai` to use OpenAI instead;
      // the provider's own key env var (ANTHROPIC_API_KEY / OPENAI_API_KEY)
      // is read automatically — see runtime/config/env.ts + llm/factory.ts.
      provider: z
        .enum(['anthropic', 'openai'])
        .default('anthropic')
        .describe('Provider for every skill.'),
      // Optional override of the env var that holds the API key. When unset,
      // the factory picks the provider's conventional var.
      apiKeyEnv: z
        .string()
        .optional()
        .describe(
          'Environment variable NAME containing the API key, never the key itself. Defaults to ANTHROPIC_API_KEY or OPENAI_API_KEY for the selected provider.',
        ),
      // Optional explicit model id. When set, it overrides the per-tier
      // models below for ALL tiers (single-model v0.1 behavior). When unset,
      // the factory resolves the provider's default (Sonnet for anthropic,
      // gpt-6.1-sol for openai).
      model: z
        .string()
        .optional()
        .describe('Explicit model ID for all skill tiers; otherwise use the provider default.'),
      // Every tier maps to one model (claude-sonnet-5-5 for anthropic).
      // There is no real tier routing yet. The skill-declared tier (1/2/3) is
      // recorded in the audit log so v0.5 can light up real per-tier routing
      // without re-tagging skills. Do not branch on tier in skill code.
      models: z
        .object({
          tier1: z.string().default('claude-sonnet-5-5'),
          tier2: z.string().default('claude-sonnet-5-5'),
          tier3: z.string().default('claude-sonnet-5-5'),
        })
        .prefault({})
        .describe(
          'Accepted for compatibility but ignored: per-tier routing is not implemented. Use llm.model.',
        ),
      // Lower-bounded: a 0/negative cap would silently disable enforcement.
      maxRetriesPerSkill: z.number().int().nonnegative().default(2),
      // Raised from 15/50¢ after real-app e2e — a real OpenAPI spec or complex
      // site legitimately costs ~$0.70 to generate from, so the old cap aborted
      // valid single-feature generation. Still a runaway-loop guard.
      maxLlmCallsPerWorkflow: z
        .number()
        .int()
        .positive()
        .default(20)
        .describe('Hard per-workflow call cap; aborts when reached.'),
      costAlertThresholdUsdCents: z
        .number()
        .int()
        .positive()
        .default(100)
        .describe('Hard per-workflow cost cap in USD cents; 100 means $1.00.'),
    })
    .prefault({}),
  testing: z
    .object({
      framework: z.literal('playwright').default('playwright'),
      testDir: z
        .string()
        .default('tests')
        .describe('Test output directory, relative to the project.'),
      locatorPreference: z
        .array(z.string())
        .default(['data-testid', 'role', 'text'])
        .describe('Ordered locator strategies. Profile arrays replace the entire list.'),
      pomMode: z.enum(['off', 'auto', 'on']).default('auto'),
      domainSensitivity: z.enum(['low', 'medium', 'high', 'regulated']).default('medium'),
      // The HTML attribute Playwright's getByTestId() resolves against.
      // Playwright defaults to `data-testid`; apps using `data-test`,
      // `data-qa`, etc. must declare it here so generated specs emit a
      // `test.use({ testIdAttribute })` and actually find their elements.
      testIdAttribute: z.string().default('data-testid'),
      // v0.6: the project's Playwright fixtures module (`export const test =
      // base.extend({ … })`). Generated tests import `test`/`expect` from it
      // and can use its fixtures (a signed-in page, seeded data). Read with
      // the compiler's types only; never executed by Qaira.
      fixtures: z
        .string()
        .optional()
        .describe(
          'Project-relative path of a Playwright fixtures module that exports test (and optionally expect); generated tests import it and use its fixtures.',
        ),
      // v0.6: existing project modules generated tests may import and reuse
      // (page objects, data builders, API clients). Their exports are read
      // from the types and shown to write.web; never executed by Qaira.
      helpers: z
        .array(z.string().min(1))
        .max(20)
        .optional()
        .describe(
          'Project-relative paths of existing .ts modules (page objects, data builders, API clients) that generated tests may import and reuse.',
        ),
      // 0.5 DOM grounding: when true (default), `qaira test` captures the
      // live page at `app.baseUrl` before writing and feeds the real DOM
      // to write.web so it generates locators against actual elements
      // instead of guessing from the DesignSpec. Needs the app reachable
      // at generation time; when it isn't, capture fails fast (see
      // groundCaptureTimeoutMs) and falls back to blind generation. Set
      // false to skip capture entirely (also: `qaira test --no-ground`).
      groundLocators: z
        .boolean()
        .default(true)
        .describe(
          'Capture the app DOM before generation. Capture failure falls back to ungrounded generation; --no-ground disables capture.',
        ),
      // Total time for grounding's page captures before it gives up and
      // falls back. 15 s proved too tight on real sites: launching a browser
      // alone takes seconds (live test). The start page always gets at least
      // 30 s; an unreachable app still fails fast (connection refused).
      groundCaptureTimeoutMs: z.number().int().positive().default(60000),
      // Most same-origin pages grounding captures (start page, pages the
      // DesignSpec names, then links found on captured pages). The walk
      // shares groundCaptureTimeoutMs as its total time budget.
      groundMaxPages: z
        .number()
        .int()
        .positive()
        .max(50)
        .default(5)
        .describe(
          'Most same-origin pages to capture for grounding; groundCaptureTimeoutMs is the total time budget.',
        ),
      // Pages behind sign-in redirect the capture browser to the login page.
      // A Playwright storage state (cookies + local storage, usually written
      // by the project's auth setup step) lets grounding open them signed in.
      // Only the path is kept; Qaira never runs project code to sign in.
      groundStorageState: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Project-relative path of a Playwright storage state (cookies and local storage) that grounding loads, so pages behind sign-in can be captured.',
        ),
    })
    .prefault({}),
  visual: z
    .object({
      viewports: z
        .array(
          z.object({
            // Bounded — these reach Playwright setViewportSize.
            name: z.string().min(1),
            width: z.number().int().positive(),
            height: z.number().int().positive(),
          }),
        )
        .default([
          { name: 'desktop', width: 1280, height: 800 },
          { name: 'mobile', width: 375, height: 667 },
        ]),
      diffThresholdPercent: z.number().nonnegative().default(0.1),
      autoApprovePercentile: z.number().min(0).max(1).default(0.85),
    })
    .prefault({}),
  gates: z
    .object({
      timeouts: z
        .object({
          reviewMs: z.number().int().default(300000), // 5 min
        })
        .prefault({}),
      // What the runtime does when a gate's timer expires (or when --non-interactive
      // is set and a gate would otherwise prompt). See Architecture §9.4.
      autoExpireOnTimeout: z.enum(['abort', 'auto_approve', 'auto_reject']).default('abort'),
    })
    .prefault({}),
  // Qaira 0.2 agent sessions (`qaira`, `qaira -p`): budgets enforced before
  // every model call. Spend of workflows the agent starts counts too.
  agent: z
    .object({
      maxCostUsdCents: z
        .number()
        .int()
        .positive()
        .default(300)
        .describe('Most a session may spend, in US cents (default 300 = $3).'),
      maxCallsPerSession: z
        .number()
        .int()
        .positive()
        .default(150)
        .describe('Most model calls in one session.'),
      maxStepsPerTurn: z
        .number()
        .int()
        .positive()
        .max(200)
        .default(40)
        .describe('Most model calls for one user message.'),
    })
    .prefault({}),
  defects: z
    .object({
      target: z.enum(['github', 'jira', 'stdout']).default('stdout'),
      repo: z.string().optional(),
      project: z.string().optional(),
      labels: z.array(z.string()).default(['qaira', 'auto-filed']),
      // v0.6: a failure goes to GitHub/Jira only after it fails again on a
      // re-run. Setting this false is the explicit override (audited).
      reproduceBeforeFiling: z
        .boolean()
        .default(true)
        .describe(
          'Re-run a failing test before filing its defect to GitHub or Jira; file only when it fails again the same way. false files without reproduction.',
        ),
    })
    .prefault({}),
  // No `telemetry` setting: Qaira sends no telemetry, so a config option for it
  // only contradicted that (defect 9f). Older configs' blocks are reported as
  // removed by the resolver and deleted by `qaira config migrate --write`.
  evidence: z
    .object({
      signing: z
        .object({
          enabled: z.boolean().default(false),
          privateKeyEnv: z
            .string()
            .min(1)
            .default('QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY')
            .describe(
              'Environment variable NAME holding the Ed25519 private key PEM; never store the key here.',
            ),
          publicKeyEnv: z
            .string()
            .min(1)
            .default('QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY')
            .describe('Environment variable NAME holding the trusted Ed25519 public key PEM.'),
          keyId: z.string().min(1).optional(),
        })
        .strict()
        .prefault({}),
    })
    .prefault({}),
  // Network capture + API-divergence (`qaira run --xray`, `qaira explore`).
  // Safe to `.prefault({})`: every field has a defaulted scalar/array (no
  // optional probe like `app`), so `qaira init` serializes a complete block,
  // not a stub. `enabled: false` keeps capture opt-in for v0.4 — the `--xray`
  // flag turns it on per-run regardless. See Qaira xray spec §9.
  xray: z
    .object({
      enabled: z.boolean().default(false),
      level: z.enum(['off', 'headers', 'summary', 'full']).default('summary'),
      // Quiet window after an action with no new request before a step's
      // network window closes (capped at 15s by the causality engine).
      quiescenceMs: z.number().int().positive().default(500),
      // Response bodies above this are hashed/shape-summarized but not stored.
      // Spec: 16 at summary, 256 at full — the resolver bumps it when level=full.
      bodyMaxKb: z.number().int().positive().default(16),
      // Extends the built-in volatile-query-param denylist (t, ts, nonce, …).
      volatileParams: z.array(z.string()).default([]),
      // JSONPaths redacted (→ "<redacted>") BEFORE hashing/storage, so secrets
      // never touch disk. The header denylist (authorization, cookie, …) is
      // always applied regardless.
      redact: z.array(z.string()).default([]),
      // Glob hosts whose traffic is dropped at capture time (analytics noise).
      ignoreHosts: z.array(z.string()).default([]),
      // Raw rows retained per (test, browser) beyond baselines; older pruned.
      retainRuns: z.number().int().positive().default(10),
    })
    .prefault({}),
});
export type QairaConfig = z.infer<typeof QairaConfig>;
