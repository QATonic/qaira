import type { LlmUsage } from './types.js';

/**
 * Per-million-token USD prices for the models Qaira supports (first-party API
 * rates, checked 2026-10-20: Anthropic's model reference and OpenAI's model
 * pages). Update this table when providers change pricing.
 *
 * Anthropic cache writes cost ~1.25x the input rate and cache reads ~0.1x,
 * except where a model's published read rate differs. OpenAI has no
 * cache-write charge except where listed (gpt-6-astra). Long-context
 * surcharges (gpt-6-astra above 272K input tokens) are not modelled.
 *
 * A model missing from the table is priced at the default row; the CLI warns
 * that its costs are approximate.
 */
const PRICING: Record<string, ModelPricing> = {
  // ── Anthropic ──────────────────────────────────────────────────────────
  // Sonnet 5.5: the default model since v0.6.
  'claude-sonnet-5-5': {
    inputPerMTok: 2,
    outputPerMTok: 10,
    cacheReadPerMTok: 0.2,
    cacheWritePerMTok: 2.5,
  },
  'claude-sonnet-5': {
    inputPerMTok: 2,
    outputPerMTok: 10,
    cacheReadPerMTok: 0.2,
    cacheWritePerMTok: 2.5,
  },
  'claude-opus-5-5': {
    inputPerMTok: 4,
    outputPerMTok: 20,
    cacheReadPerMTok: 0.2,
    cacheWritePerMTok: 5,
  },
  'claude-opus-5': {
    inputPerMTok: 5,
    outputPerMTok: 25,
    cacheReadPerMTok: 0.5,
    cacheWritePerMTok: 6.25,
  },
  // Haiku 5.5: prompts up to 100K tokens ($0.50 / $2.50 beyond).
  'claude-haiku-5-5': {
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    cacheReadPerMTok: 0.01,
    cacheWritePerMTok: 0.125,
  },
  'claude-fable-5-1': {
    inputPerMTok: 10,
    outputPerMTok: 50,
    cacheReadPerMTok: 0.25,
    cacheWritePerMTok: 12.5,
  },
  'claude-fable-5': {
    inputPerMTok: 10,
    outputPerMTok: 50,
    cacheReadPerMTok: 1,
    cacheWritePerMTok: 12.5,
  },
  'claude-sonnet-4-6': {
    inputPerMTok: 3,
    outputPerMTok: 15,
    cacheReadPerMTok: 0.3,
    cacheWritePerMTok: 3.75,
  },
  'claude-sonnet-4-5-20250929': {
    inputPerMTok: 3,
    outputPerMTok: 15,
    cacheReadPerMTok: 0.3,
    cacheWritePerMTok: 3.75,
  },
  'claude-opus-4-8': {
    inputPerMTok: 5,
    outputPerMTok: 25,
    cacheReadPerMTok: 0.5,
    cacheWritePerMTok: 6.25,
  },
  'claude-opus-4-7': {
    inputPerMTok: 5,
    outputPerMTok: 25,
    cacheReadPerMTok: 0.5,
    cacheWritePerMTok: 6.25,
  },
  'claude-opus-4-6': {
    inputPerMTok: 5,
    outputPerMTok: 25,
    cacheReadPerMTok: 0.5,
    cacheWritePerMTok: 6.25,
  },
  'claude-haiku-4-5': {
    inputPerMTok: 1,
    outputPerMTok: 5,
    cacheReadPerMTok: 0.1,
    cacheWritePerMTok: 1.25,
  },
  'claude-haiku-4-5-20251001': {
    inputPerMTok: 1,
    outputPerMTok: 5,
    cacheReadPerMTok: 0.1,
    cacheWritePerMTok: 1.25,
  },
  // ── OpenAI (provider: openai) ──────────────────────────────────────────
  // GPT-6.1 Sol: the OpenAI default since v0.6.
  'gpt-6.1-sol': {
    inputPerMTok: 2,
    outputPerMTok: 10,
    cacheReadPerMTok: 0.1,
    cacheWritePerMTok: 0,
  },
  'gpt-6-astra': {
    inputPerMTok: 10,
    outputPerMTok: 50,
    cacheReadPerMTok: 1,
    cacheWritePerMTok: 12.5,
  },
  'gpt-6-luna': {
    inputPerMTok: 0.1,
    outputPerMTok: 0.5,
    cacheReadPerMTok: 0.01,
    cacheWritePerMTok: 0,
  },
  'gpt-4o': { inputPerMTok: 2.5, outputPerMTok: 10, cacheReadPerMTok: 1.25, cacheWritePerMTok: 0 },
  'gpt-4o-mini': {
    inputPerMTok: 0.15,
    outputPerMTok: 0.6,
    cacheReadPerMTok: 0.075,
    cacheWritePerMTok: 0,
  },
  'gpt-4.1': { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5, cacheWritePerMTok: 0 },
  'gpt-4.1-mini': {
    inputPerMTok: 0.4,
    outputPerMTok: 1.6,
    cacheReadPerMTok: 0.1,
    cacheWritePerMTok: 0,
  },
};

interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
}

const DEFAULT_PRICING: ModelPricing = PRICING['claude-sonnet-5-5']!;

/**
 * Compute the cost of an LLM call in USD cents (integer, rounded up).
 *
 * Rounded UP intentionally so per-workflow cost tracking never under-bills —
 * better to surface "$0.05" for a $0.041 call than to report "$0.04" and
 * have totals drift below reality.
 */
/** Models we've already warned about, so the notice fires at most once each. */
const _unknownModelWarned = new Set<string>();

/**
 * The pricing row for a model id. Providers answer with dated snapshot ids
 * ("gpt-4o-2024-08-06", "claude-…-20250929"); when there is no exact row the
 * alias without the date suffix is used (OpenAI live test: every streamed
 * call billed at the fallback rate).
 */
function pricingFor(model: string): ModelPricing | undefined {
  if (Object.prototype.hasOwnProperty.call(PRICING, model)) return PRICING[model];
  const alias = model.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/u, '');
  return alias !== model && Object.prototype.hasOwnProperty.call(PRICING, alias)
    ? PRICING[alias]
    : undefined;
}

export function computeCostUsdCents(model: string, usage: LlmUsage): number {
  const p = pricingFor(model);
  if (p === undefined && !_unknownModelWarned.has(model)) {
    _unknownModelWarned.add(model);
    // A model with no pricing row (e.g. a new OpenAI model, or a typo) bills
    // at the default rate. Surface it once so a wrong-provider model can't
    // silently mis-bill the cost cap. The cost is still recorded in the audit
    // log regardless.
    process.stderr.write(
      `(qaira) warning: no pricing for model "${model}" — billing at the default rate. ` +
        `Costs in the audit log are approximate for this model.\n`,
    );
  }
  const pricing = p ?? DEFAULT_PRICING;
  // The token counts come from an untyped SDK surface — guard against
  // NaN / negative / non-finite values so cost tracking can't be poisoned
  // (a NaN would propagate into the cap and silently disable it).
  const tok = (n: number | undefined): number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
  const inputUsd = (tok(usage.inputTokens) / 1_000_000) * pricing.inputPerMTok;
  const outputUsd = (tok(usage.outputTokens) / 1_000_000) * pricing.outputPerMTok;
  const cacheReadUsd = (tok(usage.cacheReadTokens) / 1_000_000) * pricing.cacheReadPerMTok;
  const cacheWriteUsd = (tok(usage.cacheWriteTokens) / 1_000_000) * pricing.cacheWritePerMTok;
  const totalCents = (inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd) * 100;
  return Math.ceil(totalCents);
}

/**
 * Whether a model has explicit pricing in the table. Useful for tests and
 * for surfacing "unknown model — billing at default rate" warnings later.
 */
export function isPricingKnown(model: string): boolean {
  return pricingFor(model) !== undefined;
}
