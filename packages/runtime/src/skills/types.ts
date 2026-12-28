import type { Phase, RiskLevel } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { LlmClientLike, LlmImage, LlmUsage } from '../llm/types.js';
import type { ProjectMemory } from '../memory/parse.js';

/**
 * Minimal structural interface satisfied by any Zod schema (v3 or v4
 * internal shape — see schema-mock.ts docstring for why this matters).
 * The skill runner needs only `.parse(value)` to validate; the JSON-Schema
 * converter takes the raw schema object via a permissive cast.
 *
 * Using this instead of `z.ZodType<T>` keeps the Skill contract usable
 * across packages whose `zod` import resolves to slightly different
 * runtime classes.
 */
export interface SchemaLike<T> {
  parse(value: unknown): T;
}

/**
 * Runtime context passed to every skill invocation. Per Architecture §6.1.
 */
export interface SkillContext {
  workflowId: string;
  /**
   * Slice of the project's `QAIRA.md` already chosen by the caller and
   * ready to interpolate verbatim into the system prompt. If
   * `qairaMemoryFull` is also set, the runner OVERRIDES this with the
   * appropriate per-skill slice before calling `systemPrompt` —
   * `projectMemory` then acts as a fallback for callers that don't
   * supply the full file.
   */
  projectMemory: string;
  /**
   * Full parsed QAIRA.md (loaded via `loadProjectMemory`). When
   * supplied, the SkillRunner picks the per-skill section list (per
   * `getMemorySectionsForSkill`) and renders that slice into
   * `effectiveCtx.projectMemory` for prompt composition. The caller
   * doesn't need to know which sections each skill wants.
   */
  qairaMemoryFull?: ProjectMemory;
  /**
   * Outputs of prior skills in the same workflow, keyed by skill id.
   * The orchestrator (W3-T1) is responsible for populating this; for
   * direct unit tests of a skill, callers pass {} or stub fixtures.
   */
  prior: Record<string, unknown>;
  /** Hash-chained audit logger from W1-T4. */
  auditLogger: AuditLogger;
  /**
   * MCP client for skills that need external tools (explore.charter,
   * heal.locator). Optional in v0.1 — most skills are pure-LLM and the
   * MCP client lands in W8-T1.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mcpClient?: any;
  /** LLM client (production LlmClient or test MockLlmClient). */
  llm: LlmClientLike;
  /**
   * Cancel signal — caller (CLI Ctrl+C, cost-cap abort) signals; the
   * runner threads it through to the LLM call.
   */
  cancelSignal?: AbortSignal;
  /**
   * Called before every model call, retries included; throws to refuse it.
   * The orchestrator uses it to enforce the per-workflow cost cap (live
   * test H5: retries and per-test loops ran past the cap unchecked).
   */
  beforeModelCall?: () => void;
}

/**
 * Metadata about the model interaction available to confidence functions.
 */
export interface ModelMeta {
  /** How many retries (validation re-asks) preceded the successful call. 0 on first-try. */
  retries: number;
  /** Cache read tokens, if the model used prompt caching. */
  cacheHits?: number;
  /** Wall-clock latency of the (final, successful) LLM call. */
  latencyMs: number;
  /** Raw usage from the final successful call. */
  usage: LlmUsage;
}

/**
 * Context passed to a skill's confidenceFn. Per the A5 doc fix
 * (Architecture §6.1): every confidence function gets BOTH the validated
 * input and the model meta — many checks need to compare output coverage
 * against the input (e.g., "every requirement appears in the spec").
 */
export interface ConfidenceContext<I> {
  input: I;
  modelMeta: ModelMeta;
}

/**
 * Optional gate-policy override per skill. Not yet enforced by W2-T3 —
 * the gate engine (W9-T2) reads it. We carry the field so skills can
 * declare it now.
 */
export interface GatePolicyOverride {
  override: true;
  byMode: Record<string, Record<RiskLevel, string>>;
}

/**
 * The Skill contract. Every Qaira skill is data — a config object — not
 * a class hierarchy. New skill = new file + one entry in the registry
 * (Architecture §6.5). This shape is stable across v0.1 → v0.5 except
 * for `modelTier` semantics (mapped to a single Sonnet model in v0.1
 * per A3 / Architecture §11.1; per-tier routing lights up at v0.5).
 */
export interface Skill<I, O> {
  /** e.g., "design.web". Used in audit log + skill registry. */
  id: string;
  /** Workflow phase this skill belongs to (REQUIREMENTS, DESIGN, …). */
  phase: Phase;
  /** Human-readable summary; also used as the `submit` tool description. */
  description: string;
  /**
   * Tier hint (1 = Frontier, 2 = Balanced, 3 = Fast). All tiers map to
   * Sonnet in v0.1 (Architecture §11.1 / A3). Recorded in the audit log
   * so v0.5's tier router can light up without re-tagging skills.
   */
  modelTier: 1 | 2 | 3;
  /**
   * Sampling temperature for this skill, overriding the tier default. Set
   * it when the same input must give the same answer (classify.result: 0).
   */
  temperature?: number;
  inputSchema: SchemaLike<I>;
  outputSchema: SchemaLike<O>;
  /**
   * MCP tool names this skill is permitted to invoke. Recorded but not
   * enforced in v0.1 (no MCP client until W8-T1). For pure-LLM skills,
   * this is `[]`.
   */
  allowedTools: string[];
  systemPrompt: (ctx: SkillContext, input: I) => string;
  userPrompt: (ctx: SkillContext, input: I) => string;
  /**
   * Optional images sent with the user prompt (e.g. visual.diff's baseline,
   * current and diff screenshots). Resolved once per run. If it throws, the
   * runner records the error in the audit log and makes a text-only call;
   * `SkillRunResult.imagesAttached` tells the caller which happened.
   */
  images?: (ctx: SkillContext, input: I) => readonly LlmImage[] | Promise<readonly LlmImage[]>;
  /**
   * Output-validation retry budget. Default 2 (so up to 3 LLM calls
   * total). Only ZodError on the response triggers a retry; LLM-side
   * errors (rate limit, timeout) bubble immediately.
   */
  maxRetries?: number;
  /**
   * Deterministic post-processing of a validated output, before confidence is
   * computed and the result is stored — e.g. trimming a DesignSpec to the
   * requested `--scope minimal`. Return `output` itself when nothing changes.
   */
  normalizeOutput?: (output: O, input: I) => O;
  confidenceFn: (output: O, ctx: ConfidenceContext<I>) => number;
  gatePolicy?: GatePolicyOverride;
}

/**
 * Result of `SkillRunner.run()`. Returns the validated output plus the
 * computed confidence and a copy of the model meta for callers that
 * want to thread it forward without re-querying the audit log.
 */
export interface SkillRunResult<O> {
  output: O;
  confidence: number;
  modelMeta: ModelMeta;
  /** How many images reached the model; the runner always sets it (0 for text-only). */
  imagesAttached?: number;
}
