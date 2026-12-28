import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { LlmError } from '@qaira/shared';
import type { ModelMeta, SchemaLike, Skill, SkillContext, SkillRunResult } from './types.js';
import { SkillError } from './errors.js';
import { readMsSetting } from '../config/env.js';
import { LLM_TIMEOUT } from '../llm/provider-errors.js';
import type { LlmCallResult, LlmImage, ToolDef } from '../llm/types.js';
import { sliceProjectMemory } from '../memory/parse.js';
import { getMemorySectionsForSkill } from '../memory/sections-per-skill.js';

const SUBMIT_TOOL_NAME = 'submit';

/**
 * Map skill model-tier to a sampling temperature. Architecture §11.1 says
 * "single tier in v0.1" but the runner still varies temperature so high-
 * stakes skills get more deterministic outputs and templating skills get
 * a touch more variation. Tweak here when v0.5 introduces real routing.
 */
/** `errorCode` / `requestId` from a QairaError's code and context, when present. */
function providerErrorFields(err: unknown): { errorCode?: string; requestId?: string } {
  const e = err as { code?: unknown; context?: { requestId?: unknown } } | null;
  return {
    ...(typeof e?.code === 'string' ? { errorCode: e.code } : {}),
    ...(typeof e?.context?.requestId === 'string' ? { requestId: e.context.requestId } : {}),
  };
}

function tempForTier(tier: 1 | 2 | 3): number {
  switch (tier) {
    case 1:
      return 0.2; // design / heal — needs depth, low variance
    case 2:
      return 0.4; // most skills — balanced
    case 3:
      return 0.1; // formatting / templating — be predictable
  }
}

/** Default idle timeout for an LLM call: abort when the provider sends nothing
 *  for this long. It used to bound the whole call (240 s), but write.web
 *  legitimately streams for 220–505 s on a real site (live test H1), so the
 *  limit now resets on every streamed chunk. Override via
 *  QAIRA_LLM_TIMEOUT_MS; 0 disables it. */
const DEFAULT_LLM_IDLE_TIMEOUT_MS = 120_000;

/** Default overall cap for one LLM call, however steadily it streams: room
 *  for a 32k-token generation at a slow ~40 tokens/s. Override via
 *  QAIRA_LLM_MAX_CALL_MS; 0 disables it. */
const DEFAULT_LLM_MAX_CALL_MS = 900_000;

/**
 * Default output-token budget for a skill's LLM call. Non-trivial
 * DesignSpec / write.web outputs run 6–12k tokens; 16k is comfortable
 * headroom for the common case without reserving a runaway's worth of cost.
 */
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

/**
 * Ceiling for the truncation-retry escalation. A genuinely large suite can
 * exceed 16k and must be allowed to grow. Calls stream, so the Anthropic
 * SDK's non-streaming guard (`max_tokens > 21_333` throws "Streaming is
 * strongly recommended…", the 0.5.1 regression) no longer applies. 32k at
 * Sonnet output pricing is ~$0.49, still inside the default $1 cost cap.
 * Providers with a lower output limit clamp it (see openai-client.ts).
 */
const MAX_OUTPUT_TOKENS_CEILING = 32_768;

type CallWatchdog = {
  /** Passed to the client; undefined when no timeout or cancel applies. */
  signal: AbortSignal | undefined;
  /** Reset the idle timer (the client's `onActivity`). */
  activity: () => void;
  /** Which limit aborted the call, if one did. */
  firedBy: () => 'idle' | 'total' | null;
  dispose: () => void;
};

const CONFIDENCE_KEYS = new Set(['confidence', 'selfReportedConfidence']);

/**
 * Bring a model's confidence values into 0..1 before validation: slightly
 * above 1 (1.05) becomes 1, a percentage (90) becomes 0.9. Each used to fail
 * the schema and cost a retry (OpenAI live run). Anything else is left for
 * the schema to reject. Confidence is advisory here: gates use the skill's
 * own confidence function.
 */
function normalizeConfidences(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeConfidences);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (CONFIDENCE_KEYS.has(key) && typeof v === 'number' && v > 1) {
      out[key] = v <= 1.5 ? 1 : v <= 100 ? v / 100 : v;
    } else {
      out[key] = normalizeConfidences(v);
    }
  }
  return out;
}

/**
 * Bound an LLM call: abort when the provider is idle for
 * QAIRA_LLM_TIMEOUT_MS or the call runs past QAIRA_LLM_MAX_CALL_MS, or when
 * the caller cancels. With both limits disabled the caller's signal is
 * passed through unchanged.
 */
function startCallWatchdog(cancelSignal?: AbortSignal): CallWatchdog {
  const idleMs = readMsSetting('QAIRA_LLM_TIMEOUT_MS', DEFAULT_LLM_IDLE_TIMEOUT_MS);
  const totalMs = readMsSetting('QAIRA_LLM_MAX_CALL_MS', DEFAULT_LLM_MAX_CALL_MS);
  if (idleMs <= 0 && totalMs <= 0) {
    return { signal: cancelSignal, activity: () => {}, firedBy: () => null, dispose: () => {} };
  }
  const controller = new AbortController();
  let fired: 'idle' | 'total' | null = null;
  const fire = (which: 'idle' | 'total'): void => {
    if (controller.signal.aborted) return;
    fired = which;
    controller.abort();
  };
  let idleTimer: NodeJS.Timeout | undefined;
  const armIdle = (): void => {
    if (idleMs <= 0) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fire('idle'), idleMs);
  };
  armIdle();
  const totalTimer = totalMs > 0 ? setTimeout(() => fire('total'), totalMs) : undefined;
  return {
    // AbortSignal.any (Node 20.3+) fires when EITHER signal aborts.
    signal:
      cancelSignal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, cancelSignal]),
    activity: armIdle,
    firedBy: () => fired,
    dispose: () => {
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
    },
  };
}

/** The error reported when a watchdog limit, not the caller, aborted the call. */
function llmTimeoutError(
  skillId: string,
  which: 'idle' | 'total',
  workflowId: string,
  cause: unknown,
): LlmError {
  const message =
    which === 'idle'
      ? `Model call for ${skillId} timed out: no response for ${Math.round(
          readMsSetting('QAIRA_LLM_TIMEOUT_MS', DEFAULT_LLM_IDLE_TIMEOUT_MS) / 1000,
        )} s. Retry, or raise QAIRA_LLM_TIMEOUT_MS (milliseconds).`
      : `Model call for ${skillId} timed out: still running after ${Math.round(
          readMsSetting('QAIRA_LLM_MAX_CALL_MS', DEFAULT_LLM_MAX_CALL_MS) / 1000,
        )} s. Narrow the scope (--scope minimal), or raise QAIRA_LLM_MAX_CALL_MS (milliseconds).`;
  return new LlmError({
    code: LLM_TIMEOUT,
    message,
    cause,
    workflowId,
    skillId,
    context: { limit: which },
  });
}

/**
 * Convert a Zod schema to a JSON Schema object suitable for an Anthropic
 * tool definition. Zod 3.25 ships dual internal shapes (see schema-mock
 * docstring), and the two converters cover non-overlapping cases:
 *   - `zod-to-json-schema` package handles legacy v3-shape (what
 *     @qaira/shared compiles to)
 *   - The built-in `schema.toJSONSchema()` method handles v4-shape (fresh
 *     `z.object(...)` from the test process)
 * Try v4-built-in first; fall back to the package; if the package returns
 * a near-empty result, accept it (the model loses structure hints but the
 * runtime still validates with Zod after the response).
 */
export function schemaToJsonSchema(schema: SchemaLike<unknown>): Record<string, unknown> {
  // Probe for the v4-builtin method without `any`. `unknown` plus the
  // `in`-narrowing keeps the duck-type honest.
  const probe = schema as { toJSONSchema?: unknown };
  if (typeof probe.toJSONSchema === 'function') {
    try {
      const out = probe.toJSONSchema.call(schema) as Record<string, unknown>;
      // Built-in result is a complete JSON Schema; accept it.
      if (out && typeof out === 'object' && Object.keys(out).length > 1) return out;
    } catch {
      /* fall through to the package */
    }
  }
  // zod-to-json-schema's parameter type is the structural ZodSchema —
  // wider than our SchemaLike<unknown> minimal interface. The cast
  // travels through `unknown` rather than `any` so we don't silently
  // accept arbitrary inputs at the type level.
  return zodToJsonSchema(schema as unknown as Parameters<typeof zodToJsonSchema>[0]) as Record<
    string,
    unknown
  >;
}

/**
 * Executes a single skill invocation against an LLM client per the
 * canonical contract (Architecture §6.2 / DataSchemas §8):
 *
 *   1. Validate input against `skill.inputSchema` — ZodError on input is
 *      a programmer error (no retry; throws immediately).
 *   2. Audit `skill.invoked`.
 *   3. Build the synthetic `submit` tool from `skill.outputSchema`.
 *   4. Call the LLM with `tool_choice: { type: 'tool', name: 'submit' }`.
 *   5. Audit `model.called` (success) or `model.failed` (LLM throw).
 *   6. Extract the submit tool's input from the response, validate
 *      against `outputSchema`. On ZodError: audit `skill.retry`, append
 *      validation feedback to the user prompt, try again — up to
 *      `skill.maxRetries` (default 2, i.e. 3 attempts total).
 *   7. On success: compute confidence, audit `skill.completed`, return.
 *   8. On terminal failure: audit `skill.failed`, throw `SkillError`.
 *
 * The runner does NOT apply gate policies (W9-T2) and does NOT resolve
 * MCP tools (W8-T1). v0.1 skills produce structured output via the
 * synthetic submit tool; multi-turn MCP-tool-using skills (explore.charter)
 * extend this in W8.
 */
export class SkillRunner {
  async run<I, O>(
    skill: Skill<I, O>,
    ctx: SkillContext,
    rawInput: unknown,
  ): Promise<SkillRunResult<O>> {
    // 1. Input validation. ZodError here is the caller's problem; surface
    //    it as a SkillError with a clear code so debugging doesn't dive
    //    into Zod internals.
    let input: I;
    try {
      // SchemaLike<I>.parse returns I — the cast is redundant here.
      input = skill.inputSchema.parse(rawInput);
    } catch (err) {
      throw new SkillError(
        'qaira.skill.invalid_input',
        `Skill ${skill.id}: invalid input — ${formatZodError(err)}`,
        { skillId: skill.id, workflowId: ctx.workflowId, cause: err },
      );
    }

    // 2. Build the effective context. If the caller supplied a parsed
    //    QAIRA.md, slice it for this specific skill (per Architecture §12 /
    //    SkillPromptLibrary cross-skill conventions: design skills get the
    //    full file, write skills get conventions + flakiness, etc.) and
    //    override `projectMemory` for prompt composition. The original
    //    `ctx` is left untouched so the caller can inspect what they
    //    passed in.
    const effectiveCtx: SkillContext =
      ctx.qairaMemoryFull !== undefined
        ? {
            ...ctx,
            projectMemory: sliceProjectMemory(
              ctx.qairaMemoryFull,
              getMemorySectionsForSkill(skill.id),
            ),
          }
        : ctx;

    // 3. Resolve images once (same bytes on every retry). A failure falls
    //    back to a text-only call, recorded below so callers relying on
    //    vision (visual.diff) can see the model never got the pixels.
    let images: readonly LlmImage[] = [];
    let imagesError: string | undefined;
    if (skill.images !== undefined) {
      try {
        images = await skill.images(effectiveCtx, input);
      } catch (err) {
        imagesError = (err as Error).message ?? String(err);
      }
    }

    // 4. Skill invoked. Image hashes and sizes only — never the bytes.
    ctx.auditLogger.append({
      workflowId: ctx.workflowId,
      phase: skill.phase,
      skillId: skill.id,
      event: 'skill.invoked',
      payload: {
        tier: skill.modelTier,
        allowedTools: skill.allowedTools,
        ...(images.length > 0 ? { images: images.map(auditImage) } : {}),
        ...(imagesError !== undefined ? { imagesError } : {}),
      },
      actor: 'agent',
    });

    const submitTool: ToolDef = {
      name: SUBMIT_TOOL_NAME,
      description: skill.description,
      input_schema: schemaToJsonSchema(skill.outputSchema),
    };

    const maxRetries = skill.maxRetries ?? 2;
    const maxAttempts = maxRetries + 1;
    let attempt = 0;
    let lastValidationError: ZodError | null = null;
    // Output-token budget for the current attempt. Starts at the default
    // and escalates when an attempt is cut off by stopReason=max_tokens —
    // a large suite (e.g. multiple Page Objects + a many-scenario spec) can
    // legitimately exceed 16k, and retrying at the SAME cap just truncates
    // again. Escalating pays for the extra tokens only when a real
    // truncation demands it, and stays well under the cost-cap's own guard.
    let currentMaxTokens = DEFAULT_MAX_OUTPUT_TOKENS;

    while (attempt < maxAttempts) {
      attempt++;

      // Budget check before every call, retries included (cost cap, live test H5).
      if (ctx.beforeModelCall !== undefined) {
        try {
          ctx.beforeModelCall();
        } catch (err) {
          ctx.auditLogger.append({
            workflowId: ctx.workflowId,
            phase: skill.phase,
            skillId: skill.id,
            event: 'skill.failed',
            payload: {
              attempts: attempt - 1,
              terminalReason: 'budget_exhausted',
              errorMessage: (err as Error).message ?? String(err),
            },
            actor: 'agent',
          });
          throw err;
        }
      }

      const userPromptBase = skill.userPrompt(effectiveCtx, input);
      const userPrompt =
        lastValidationError === null
          ? userPromptBase
          : composeRetryPrompt(userPromptBase, lastValidationError);

      let response: LlmCallResult;
      // Bound every LLM call so a stalled provider/network can't hang a
      // workflow: an idle timeout that resets on each streamed chunk plus an
      // overall cap, combined with any caller cancel (see startCallWatchdog).
      const watchdog = startCallWatchdog(ctx.cancelSignal);
      try {
        const callOpts: Parameters<typeof ctx.llm.call>[0] = {
          systemPrompt: skill.systemPrompt(effectiveCtx, input),
          userPrompt,
          ...(images.length > 0 ? { images } : {}),
          tools: [submitTool],
          toolChoice: { type: 'tool', name: SUBMIT_TOOL_NAME },
          // Real-world DesignSpec / write.web outputs run 6–12k tokens
          // for non-trivial features (multiple scenarios + coverage
          // notes + generated file contents). 4096 was the doc target
          // but Sonnet 4.6 routinely hits stopReason=max_tokens at
          // that limit — surfacing as a Zod validation error from
          // truncated tool input. Sonnet supports up to 128k output;
          // 16k is the default headroom, escalated on truncation-retry
          // (see currentMaxTokens) for genuinely large suites.
          maxTokens: currentMaxTokens,
          temperature: skill.temperature ?? tempForTier(skill.modelTier),
        };
        if (watchdog.signal !== undefined) callOpts.signal = watchdog.signal;
        callOpts.onActivity = watchdog.activity;
        response = await ctx.llm.call(callOpts);
      } catch (caught) {
        // A watchdog abort surfaces from the SDK as "Request was aborted.";
        // report which limit fired instead (live test H1).
        const fired = watchdog.firedBy();
        const err =
          fired === null ? caught : llmTimeoutError(skill.id, fired, ctx.workflowId, caught);
        // LLM-side error (rate limit, network, abort) — audit + bubble.
        ctx.auditLogger.append({
          workflowId: ctx.workflowId,
          phase: skill.phase,
          skillId: skill.id,
          event: 'model.failed',
          payload: {
            attempt,
            errorMessage: (err as Error).message ?? String(err),
            errorKind: (err as { kind?: unknown }).kind ?? null,
            // Provider request id for support (e.g. a rejected key, defect 20).
            ...providerErrorFields(err),
          },
          actor: 'agent',
        });
        ctx.auditLogger.append({
          workflowId: ctx.workflowId,
          phase: skill.phase,
          skillId: skill.id,
          event: 'skill.failed',
          payload: {
            attempts: attempt,
            terminalReason: 'llm_error',
            errorMessage: (err as Error).message ?? String(err),
          },
          actor: 'agent',
        });
        throw err;
      } finally {
        watchdog.dispose();
      }

      // 6. Audit successful model call.
      ctx.auditLogger.append({
        workflowId: ctx.workflowId,
        phase: skill.phase,
        skillId: skill.id,
        event: 'model.called',
        payload: { attempt, stopReason: response.stopReason },
        modelCall: {
          model: response.model,
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          ...(response.usage.cacheReadTokens !== undefined
            ? { cacheReadTokens: response.usage.cacheReadTokens }
            : {}),
          ...(response.usage.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: response.usage.cacheWriteTokens }
            : {}),
          latencyMs: response.latencyMs,
          costUsdCents: response.costUsdCents,
          retries: attempt - 1,
        },
        actor: 'agent',
      });

      // 6b. Truncation guard. stopReason === 'max_tokens' means the model
      // was cut off mid-output — any submit tool input is partial JSON, so
      // proceeding would surface as a confusing Zod error that hides the
      // real cause. Surface it explicitly instead (retry on remaining
      // attempts, then a clear terminal error) rather than letting a
      // silent partial-output slip through (hard rule #9).
      if (response.stopReason === 'max_tokens') {
        if (attempt < maxAttempts) {
          // Escalate the output budget before retrying — retrying at the
          // same cap would truncate identically. Double each time, capped
          // at MAX_OUTPUT_TOKENS_CEILING so a runaway can't reserve an
          // unbounded budget (the cost-cap is the ultimate backstop).
          const escalated = Math.min(currentMaxTokens * 2, MAX_OUTPUT_TOKENS_CEILING);
          ctx.auditLogger.append({
            workflowId: ctx.workflowId,
            phase: skill.phase,
            skillId: skill.id,
            event: 'skill.retry',
            payload: {
              attempt,
              reason: 'output_truncated_max_tokens',
              maxTokensWas: currentMaxTokens,
              maxTokensNext: escalated,
            },
            actor: 'agent',
          });
          currentMaxTokens = escalated;
          continue;
        }
        ctx.auditLogger.append({
          workflowId: ctx.workflowId,
          phase: skill.phase,
          skillId: skill.id,
          event: 'skill.failed',
          payload: { attempts: attempt, terminalReason: 'output_truncated_max_tokens' },
          actor: 'agent',
        });
        throw new SkillError(
          'qaira.skill.output_truncated',
          `Skill ${skill.id}: the model's output was truncated (stopReason=max_tokens) after ` +
            `${attempt} attempt(s). The generated output is too large for the token budget — ` +
            `narrow the scope (e.g. \`--scope=minimal\`) or split the feature.`,
          { skillId: skill.id, workflowId: ctx.workflowId, context: { attempts: attempt } },
        );
      }

      // 7. Extract the submit tool's input.
      const submitCall = response.toolCalls.find((t) => t.name === SUBMIT_TOOL_NAME);
      if (!submitCall) {
        const err = new SkillError(
          'qaira.skill.no_submit_tool_call',
          `Skill ${skill.id}: model did not invoke the submit tool (stopReason=${response.stopReason})`,
          { skillId: skill.id, workflowId: ctx.workflowId },
        );
        ctx.auditLogger.append({
          workflowId: ctx.workflowId,
          phase: skill.phase,
          skillId: skill.id,
          event: 'skill.failed',
          payload: { attempts: attempt, terminalReason: 'no_submit_tool_call' },
          actor: 'agent',
        });
        throw err;
      }

      // 8. Validate output. ZodError here is a candidate for retry.
      // SchemaLike<O>.parse returns O — the cast is redundant.
      let output: O;
      try {
        output = skill.outputSchema.parse(normalizeConfidences(submitCall.input));
      } catch (err) {
        lastValidationError = err as ZodError;
        if (attempt < maxAttempts) {
          ctx.auditLogger.append({
            workflowId: ctx.workflowId,
            phase: skill.phase,
            skillId: skill.id,
            event: 'skill.retry',
            payload: {
              attempt,
              reason: 'output_validation_failed',
              errorSummary: formatZodError(err),
            },
            actor: 'agent',
          });
          continue;
        }
        // Terminal: ran out of retries.
        ctx.auditLogger.append({
          workflowId: ctx.workflowId,
          phase: skill.phase,
          skillId: skill.id,
          event: 'skill.failed',
          payload: {
            attempts: attempt,
            terminalReason: 'output_validation_failed',
            errorSummary: formatZodError(err),
          },
          actor: 'agent',
        });
        throw new SkillError(
          'qaira.skill.max_retries_exceeded',
          `Skill ${skill.id}: output validation failed after ${attempt} attempts — ${formatZodError(err)}`,
          {
            skillId: skill.id,
            workflowId: ctx.workflowId,
            cause: err,
            context: { attempts: attempt },
          },
        );
      }

      // 8b. Skill-specific deterministic post-processing (e.g. --scope minimal).
      let normalized = false;
      if (skill.normalizeOutput !== undefined) {
        const next = skill.normalizeOutput(output, input);
        normalized = next !== output;
        output = next;
      }

      // 9. Compute confidence and emit skill.completed.
      const modelMeta: ModelMeta = {
        retries: attempt - 1,
        latencyMs: response.latencyMs,
        usage: response.usage,
        ...(response.usage.cacheReadTokens !== undefined
          ? { cacheHits: response.usage.cacheReadTokens }
          : {}),
      };

      let confidence: number;
      try {
        confidence = skill.confidenceFn(output, { input, modelMeta });
      } catch (err) {
        // A faulty confidenceFn shouldn't sink an otherwise-valid result.
        // Default to 0.5 and surface in the audit log so reviewers see it.
        confidence = 0.5;
        ctx.auditLogger.append({
          workflowId: ctx.workflowId,
          phase: skill.phase,
          skillId: skill.id,
          event: 'skill.retry', // misuse — but we don't want a new event type for this rare case
          payload: {
            attempt,
            reason: 'confidence_fn_threw',
            errorMessage: (err as Error).message,
          },
          actor: 'agent',
        });
      }
      // Clamp pathological returns into [0, 1].
      if (!Number.isFinite(confidence)) confidence = 0.5;
      confidence = Math.max(0, Math.min(1, confidence));

      ctx.auditLogger.append({
        workflowId: ctx.workflowId,
        phase: skill.phase,
        skillId: skill.id,
        event: 'skill.completed',
        payload: {
          attempts: attempt,
          confidence,
          stopReason: response.stopReason,
          ...(normalized ? { normalized: true } : {}),
        },
        actor: 'agent',
      });

      return { output, confidence, modelMeta, imagesAttached: images.length };
    }

    // Unreachable in normal flow (the loop returns or throws). Defensive:
    throw new SkillError(
      'qaira.skill.max_retries_exceeded',
      `Skill ${skill.id}: exhausted retry budget`,
      { skillId: skill.id, workflowId: ctx.workflowId },
    );
  }
}

function composeRetryPrompt(originalUserPrompt: string, lastError: ZodError): string {
  return [
    originalUserPrompt,
    '',
    '---',
    'Your previous response failed schema validation:',
    formatZodError(lastError),
    '',
    'Submit a corrected response that satisfies the schema exactly.',
  ].join('\n');
}

function formatZodError(err: unknown): string {
  if (err instanceof ZodError) {
    return err.issues
      .map((i) => `  - ${i.path.length > 0 ? i.path.join('.') + ': ' : ''}${i.message}`)
      .join('\n');
  }
  return (err as Error)?.message ?? String(err);
}

/** Audit-safe description of an image: identity and size, never its bytes. */
function auditImage(img: LlmImage): Record<string, unknown> {
  const bytes = Buffer.from(img.data, 'base64');
  return {
    ...(img.label !== undefined ? { label: img.label } : {}),
    mediaType: img.mediaType,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    ...(img.width !== undefined ? { width: img.width } : {}),
    ...(img.height !== undefined ? { height: img.height } : {}),
  };
}
