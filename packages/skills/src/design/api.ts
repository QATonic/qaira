import { z } from 'zod';
import {
  DesignApiOutput as DesignApiOutputSchema,
  type DesignApiOutput,
  Requirement,
  RiskScoreOutput,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';
import {
  fabricatedCoverageCount,
  minimalScenarioIds,
  requirementCoverageFactor,
  restrictDesignSpec,
  withFeatureName,
} from './design-rules.js';

/**
 * Input schema for the `design.api` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §4.
 *
 * The `endpoints` array is the output of `parseOpenApi()` (W7-T1) —
 * one element per (path, method) operation, with $refs resolved
 * inline. The skill never sees the raw OpenAPI spec, only this
 * normalised view.
 */
export const DesignApiInput = z.object({
  requirements: z.array(Requirement),
  riskScore: RiskScoreOutput,
  featureName: z.string(),
  apiContext: z.object({
    baseUrl: z.string(),
    authScheme: z.enum(['none', 'bearer', 'basic', 'api_key', 'oauth2', 'custom']),
    endpoints: z.array(
      z.object({
        path: z.string(),
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']),
        operationId: z.string().optional(),
        summary: z.string().optional(),
        requestSchema: z.unknown().optional(),
        responseSchemas: z.record(z.string(), z.unknown()).optional(),
        // Every documented status, with or without a body (parseOpenApi).
        responseStatuses: z.array(z.string()).optional(),
        authRequired: z.boolean(),
        tags: z.array(z.string()).default([]),
      }),
    ),
  }),
  // F4: design scope — same semantics as design.web's scope field.
  // 'standard' is the default to preserve W7-T2 golden stability.
  scope: z.enum(['minimal', 'standard', 'exhaustive']).default('standard'),
});
export type DesignApiInput = z.infer<typeof DesignApiInput>;

/**
 * Coverage rules for the prompt. Minimal scope has its own: the standard
 * per-endpoint list, 3-per-endpoint minimum and boundary floor overrode the
 * minimal footer (live test: --scope minimal still produced 7–22 scenarios).
 */
function apiCoverageRules(scope: DesignApiInput['scope']): {
  coverage: string;
  counts: string;
  crossEndpoint: string;
} {
  if (scope === 'minimal') {
    return {
      coverage: `Required scenario coverage per endpoint (MINIMAL scope — keep the suite small):
1. Happy path: valid request → expected 2xx with documented response shape
2. One negative, only where the contract defines one: missing auth → 401 if authRequired,
   otherwise one invalid request → a 4xx status listed in the endpoint's responseStatuses.
   When the endpoint needs no auth and documents no 4xx, design the happy path only: a
   negative for an undocumented status cannot be tested, only guessed.
Do not add schema-fuzzing, boundary, idempotency, rate-limit or cross-endpoint scenarios.`,
      counts: `- At most 2 scenarios per endpoint.
`,
      crossEndpoint: '\n',
    };
  }
  return {
    coverage: `Required scenario coverage per endpoint:
1. Happy path: valid request → expected 2xx with documented response shape
2. Authentication: if authRequired, include test for missing auth → 401, and (where applicable) wrong-role → 403
3. Schema validation: invalid body shape → the documented 400/422 (use
   boundary_value_analysis or error_guessing)
4. Idempotency: for POST/PUT, include duplicate-request behavior if relevant
5. Rate limiting: include if mentioned in spec or QAIRA.md
6. Resource not found: 404 for endpoints with path params that document it
7. Error envelope: verify error response shape matches the documented schema
An error status is testable only when the endpoint documents it (responseStatuses) or it is
the 401/403 of an authRequired endpoint; skip the rows above that the contract leaves open.`,
    counts: `- For each endpoint, generate at minimum 3 scenarios; more if the endpoint is risk-tagged.
- COVERAGE FLOOR (non-negotiable): across the suite you MUST include at least one
  scenario with testType="negative" (e.g. invalid auth / a documented 4xx; when no endpoint
  requires auth or documents a 4xx, there is none to write) AND at least one with
  testType="boundary" (e.g. a min/max field length or numeric edge). Suites missing
  either are incomplete.
`,
    crossEndpoint: `- Cross-endpoint dependency tests (e.g., create then read) get their own scenario with
  testType=integration.

`,
  };
}

function buildSystemPrompt(projectMemory: string, scope: DesignApiInput['scope']): string {
  const rules = apiCoverageRules(scope);
  // Verbatim from QAIRA_SkillPromptLibrary.md §4 with ${projectMemory}
  // substituted for {project_memory}. The "Required scenario coverage
  // per endpoint" enumeration is the doc's contract — do not edit
  // without updating the SkillPromptLibrary spec first.
  return `You are a senior API QA engineer. You design API tests by analyzing an OpenAPI spec
and the requirements layered on top. You produce a DesignSpec — what to test and why
— not test code.

${rules.coverage}

Use formal techniques (same enumeration as design.web). Prefer:
- decision_table for combinations of headers + body + auth
- boundary_value_analysis for numeric/string fields
- equivalence_partitioning for body field types
- error_guessing for common API failures (timeout, malformed JSON, oversized payload)

Rules:
- steps describe HTTP interactions: "POST /api/v1/users with body {email, password}",
  not implementation details.
- oracles describe response shape + status code + observable side effects. EVERY oracle
  MUST reference an HTTP status code (e.g. "200", "201", "401", "404") AND/OR a
  response.<property> path so the writer skill can produce a deterministic assertion.
  An oracle that names neither is invalid — do not emit it.
- Oracles must follow the API contract and the description: use the status codes and fields
  they document. Do not invent exact response values (specific ids, item lists) or behaviour
  the contract does not document (e.g. a 406 for an unsupported Accept header); when the data
  is not given, the oracle asserts the documented shape and constraints.
- Preconditions must be reachable through the contract. A scenario may require state (a
  populated or empty collection, a particular record) only when an endpoint in the input
  creates it; otherwise test the state the API already has, and let the oracle hold for any
  data that matches the documented shape. Never require fixtures, seed data or setup steps
  that no listed endpoint provides: the writer cannot implement them and must block the test.
- dataNeeds describe request body categories: "valid signup payload", "payload missing
  email", "payload with email > 254 chars".
${rules.counts}- Every requirement id provided in the input MUST be referenced by at least one
  scenario's requirementIds — do not leave a stated requirement uncovered, and do not
  cite a requirement id that wasn't given.
${rules.crossEndpoint}Project context:
${projectMemory}

Output via the \`submit\` tool, matching the provided schema exactly.`;
}

function buildUserPrompt(input: DesignApiInput): string {
  const requirementsJson = JSON.stringify(input.requirements, null, 2);
  const riskScoreJson = JSON.stringify(input.riskScore, null, 2);
  const endpointsJson = JSON.stringify(input.apiContext.endpoints, null, 2);
  return `Feature: ${input.featureName}

Requirements:
${requirementsJson}

Risk:
${riskScoreJson}

API base URL: ${input.apiContext.baseUrl}
Auth scheme: ${input.apiContext.authScheme}

Endpoints to cover:
${endpointsJson}

${scopeFooterApi(input.scope)}`;
}

/**
 * F4: scope-aware footer for API design (parallel to design.web's
 * scopeFooter). The minimal variant skips schema-fuzzing variants;
 * the exhaustive variant adds per-endpoint pairwise auth + payload
 * matrices.
 */
function scopeFooterApi(scope: 'minimal' | 'standard' | 'exhaustive'): string {
  switch (scope) {
    case 'minimal':
      return [
        'Generate a MINIMAL API DesignSpec — happy_path + one negative (auth or a documented',
        '4xx) per endpoint, or the happy path alone when the contract defines no error for it.',
        '≤ 2 scenarios per endpoint. Skip schema-fuzzing variants',
        'and the cross-endpoint sequence scenarios.',
      ].join('\n');
    case 'exhaustive':
      return [
        'Generate an EXHAUSTIVE API DesignSpec — apply schema fuzzing per endpoint',
        '(missing required field, wrong type, oversized, extra field), pairwise',
        'auth × payload combinations, and end-to-end sequence scenarios that',
        'chain endpoints through realistic workflows. ≥ 4 scenarios per endpoint',
        'is normal.',
      ].join('\n');
    case 'standard':
    default:
      return 'Generate a DesignSpec for API testing.';
  }
}

/**
 * Confidence-rule penalties shared with design.web (DESIGN_SPEC_RULES
 * in the docs §"DesignSpec coverage rules"). The api-specific R-ORACLE
 * extension requires the oracle to reference a status code or a
 * response.<property> path — surfacing the API contract in the
 * design rather than glossing it as "user sees success".
 */
const STATUS_OR_RESPONSE_PATTERN = /\b[1-5]\d\d\b|response\./i;

/**
 * Number of scenarios expected per endpoint. The doc says "minimum 3
 * per endpoint, more if risk-tagged"; we use 3 as the baseline
 * threshold for the endpoint-coverage factor of the confidence
 * function. Auth scenarios are counted separately via authCoverage.
 */
const MIN_SCENARIOS_PER_ENDPOINT = 3;

/**
 * Build a regex that matches a scenario step referencing exactly this
 * (method, path) endpoint — and NOT a longer sub-path. Without the
 * trailing boundary, the parameterless `/pets` would be credited by a
 * `/pets/{id}` scenario (a substring match), inflating its coverage.
 *
 * The path may end at: end-of-string, whitespace, `?` (query), or `#`.
 * Path params (`{id}`) are treated as a wildcard segment so a designed
 * `/pets/{id}` matches a concrete step like `GET /pets/123`.
 */
export function endpointStepPattern(path: string, method: string): RegExp {
  const escaped = path
    .split('/')
    .map((seg) =>
      /^\{.*\}$/.test(seg)
        ? '[^/\\s?#]+' // path param → one non-empty segment
        : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('/');
  // \b before METHOD, then the path, then a right boundary (end / ws / ? / #).
  return new RegExp(`\\b${method}\\b[\\s\\S]*?${escaped}(?=$|[\\s?#])`, 'i');
}

/**
 * For each declared endpoint, count how many design scenarios mention
 * its (method, path) in steps. An endpoint with 0 mentions returns
 * a coverage factor of 0.6; with 1-2 returns 0.85; with ≥
 * MIN_SCENARIOS_PER_ENDPOINT returns 1. Final factor is the average
 * across endpoints — a single under-covered endpoint pulls the score
 * down proportionally rather than catastrophically.
 */
function computeEndpointCoverage(
  output: DesignApiOutput,
  endpoints: DesignApiInput['apiContext']['endpoints'],
  fullCoverageAt: number,
): number {
  if (endpoints.length === 0) return 1;
  const factors = endpoints.map((ep) => {
    const re = endpointStepPattern(ep.path, ep.method);
    // Count how many scenarios reference this exact endpoint (boundary-
    // matched, so /pets is not credited by a /pets/{id} step).
    const hits = output.designSpec.scenarios.filter((s) =>
      s.steps.some((step) => re.test(step)),
    ).length;
    if (hits >= fullCoverageAt) return 1;
    if (hits >= 1) return 0.85;
    return 0.6;
  });
  return factors.reduce((a, b) => a + b, 0) / factors.length;
}

/**
 * Whether the contract defines any error a negative scenario could assert: an
 * endpoint that requires auth (401/403), or a documented 4xx. Endpoints parsed
 * before `responseStatuses` existed carry none, so they count as testable.
 */
function negativeTestable(endpoints: DesignApiInput['apiContext']['endpoints']): boolean {
  return endpoints.some(
    (e) =>
      e.authRequired ||
      e.responseStatuses === undefined ||
      e.responseStatuses.some((code) => /^4/u.test(code)),
  );
}

/**
 * Auth coverage signal. Authentication is a SUITE-LEVEL concern: a single
 * negative scenario proving missing/invalid credentials are rejected (401/403)
 * demonstrates the auth contract is tested — it's the same mechanism across
 * endpoints, so we do NOT demand a duplicate auth test per endpoint (that
 * over-penalized otherwise-complete suites).
 *
 * Scoring:
 *   - no authRequired endpoints → 1 (nothing to test)
 *   - ≥1 negative scenario that hits an auth-required endpoint AND asserts a
 *     401/403 (oracle) or missing/invalid-credential dataNeeds → strong credit,
 *     scaled by how many distinct auth-required endpoints are exercised but
 *     FLOORED at 0.85 so a valid suite-level auth test is never punished hard.
 *   - auth required but NO such scenario anywhere → 0.5 (a real gap, but the
 *     rest of the suite may still be sound).
 */
function checkAuthScenarios(
  output: DesignApiOutput,
  endpoints: DesignApiInput['apiContext']['endpoints'],
): number {
  const authNeeded = endpoints.filter((e) => e.authRequired);
  if (authNeeded.length === 0) return 1;
  const scenarios = output.designSpec.scenarios;

  const isAuthNegative = (s: DesignApiOutput['designSpec']['scenarios'][number]): boolean => {
    if (s.testType !== 'negative') return false;
    const oracleMentionsAuthCode = /\b401\b|\b403\b|unauthor|forbidden/i.test(s.oracle);
    const dataNeedsMentionsAuth = s.dataNeeds.some((d) =>
      /\b(missing|invalid|no|expired|wrong)\b.*(token|auth|key|credential|role)/i.test(d),
    );
    return oracleMentionsAuthCode || dataNeedsMentionsAuth;
  };

  // Is there ANY auth-negative scenario that touches an auth-required endpoint?
  const anyAuthTest = authNeeded.some((ep) => {
    const re = endpointStepPattern(ep.path, ep.method);
    return scenarios.some((s) => isAuthNegative(s) && re.test(s.steps.join('\n')));
  });
  // Fallback: a generic auth-negative scenario that doesn't name a specific
  // endpoint still proves the auth path is tested.
  const hasGenericAuthTest = scenarios.some(isAuthNegative);

  if (!anyAuthTest && !hasGenericAuthTest) return 0.5;

  // How many distinct auth-required endpoints are explicitly exercised by an
  // auth-negative scenario — a secondary thoroughness signal, floored at 0.85.
  const explicitlyCovered = authNeeded.filter((ep) => {
    const re = endpointStepPattern(ep.path, ep.method);
    return scenarios.some((s) => isAuthNegative(s) && re.test(s.steps.join('\n')));
  }).length;
  const fraction = explicitlyCovered / authNeeded.length;
  return Math.max(0.85, fraction);
}

/**
 * The `design.api` skill — verbatim from QAIRA_SkillPromptLibrary.md §4
 * with the A5 confidence-function signature `(output, ctx)` where
 * `ctx.input` carries the typed input object (Architecture §6.1).
 *
 * Confidence function (per the doc §4 inline snippet):
 *
 *   reported          = output.selfReportedConfidence
 *   endpointCoverage  = avg(per-endpoint hits in scenario steps)
 *   authCoverage      = fraction of authRequired endpoints with at
 *                       least one negative-auth scenario
 *   hasNegative       = >=1 negative-typed scenario, or the contract
 *                       defines no error to test (negativeTestable) ? 1 : 0.7
 *   hasBoundary       = >=1 boundary-typed scenario           ? 1 : 0.85
 *   confidence        = clamp01(reported * the four factors above)
 *
 * The api-specific R-ORACLE extension (oracles must reference a
 * status code or response.<property> path) is enforced via a
 * subtractive penalty up to -0.3 to keep the doc's two formulations
 * (multiplicative + the shared "DesignSpec coverage rules" table)
 * compatible. Penalty: -0.1 per offending scenario, capped at -0.3.
 */
export const designApiSkill: Skill<DesignApiInput, DesignApiOutput> = {
  id: 'design.api',
  phase: 'DESIGN',
  description:
    'Generate a DesignSpec for an API feature from an OpenAPI spec + requirements (no code).',
  modelTier: 2,
  inputSchema: DesignApiInput,
  outputSchema: DesignApiOutputSchema,
  allowedTools: [],
  systemPrompt: (ctx, input) => buildSystemPrompt(ctx.projectMemory, input.scope),
  // Minimal scope is enforced, not just requested: per endpoint keep the first
  // happy path and the first negative, then cover any requirement left over.
  normalizeOutput: (output, input) => {
    const named = withFeatureName(output.designSpec, input.featureName);
    if (input.scope !== 'minimal') {
      return named === output.designSpec ? output : { ...output, designSpec: named };
    }
    const scenarios = named.scenarios;
    const mustKeep: string[] = [];
    for (const ep of input.apiContext.endpoints) {
      const re = endpointStepPattern(ep.path, ep.method);
      const hits = scenarios.filter((s) => s.steps.some((step) => re.test(step)));
      for (const type of ['happy_path', 'negative'] as const) {
        const first = hits.find((s) => s.testType === type);
        if (first !== undefined) mustKeep.push(first.id);
      }
    }
    return {
      ...output,
      designSpec: restrictDesignSpec(
        named,
        minimalScenarioIds(
          scenarios,
          input.requirements.map((r) => r.id),
          { mustKeep },
        ),
      ),
    };
  },
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output, ctx) => {
    const { input } = ctx;
    const reported = output.selfReportedConfidence;

    const endpointCoverage = computeEndpointCoverage(
      output,
      input.apiContext.endpoints,
      // Minimal scope keeps at most two per endpoint by design.
      input.scope === 'minimal' ? 1 : MIN_SCENARIOS_PER_ENDPOINT,
    );
    const authCoverage = checkAuthScenarios(output, input.apiContext.endpoints);

    // R-COV — design.api previously had NO requirement-coverage factor, so
    // a spec that mentioned endpoints but covered zero of the stated
    // requirements scored full marks. Use the SAME shared rule as
    // design.web (verified against the real scenarios array).
    const reqIds = input.requirements.map((r) => r.id);
    const reqCoverage = requirementCoverageFactor(output.designSpec, reqIds);
    const fabricated = fabricatedCoverageCount(output.designSpec);
    const coverageHonesty = fabricated === 0 ? 1 : 0.7;

    const hasNegative = output.designSpec.scenarios.some((s) => s.testType === 'negative');
    // No penalty for a missing negative when the contract defines none to test.
    const negativePossible = negativeTestable(input.apiContext.endpoints);
    const hasBoundary = output.designSpec.scenarios.some((s) => s.testType === 'boundary');

    // R-ORACLE extension: oracles must reference a status code or a
    // response.<property> path. -0.1 per offending scenario, capped
    // at -0.3 to keep individual blunders from dominating.
    const offendingOracles = output.designSpec.scenarios.filter(
      (s) => !STATUS_OR_RESPONSE_PATTERN.test(s.oracle),
    ).length;
    const oraclePenalty = Math.min(0.3, offendingOracles * 0.1);

    const multiplicative =
      reported *
      reqCoverage *
      coverageHonesty *
      endpointCoverage *
      authCoverage *
      (hasNegative || !negativePossible ? 1 : 0.7) *
      // Minimal scope asks for no boundary scenarios.
      (hasBoundary || input.scope === 'minimal' ? 1 : 0.85);

    return Math.max(0, Math.min(1, multiplicative - oraclePenalty));
  },
};
