import { describe, expect, it, vi } from 'vitest';
import { computeCostUsdCents, isPricingKnown } from '../../../src/llm/cost.js';

describe('computeCostUsdCents', () => {
  it('Sonnet 4.6: 1M input + 1M output tokens = $3 + $15 = $18 = 1800 cents', () => {
    expect(
      computeCostUsdCents('claude-sonnet-4-6', {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
    ).toBe(1800);
  });

  it('Opus 4.7: 1M input + 1M output tokens = $5 + $25 = $30 = 3000 cents', () => {
    expect(
      computeCostUsdCents('claude-opus-4-7', {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
    ).toBe(3000);
  });

  it('Haiku 4.5: 1M input + 1M output tokens = $1 + $5 = $6 = 600 cents', () => {
    expect(
      computeCostUsdCents('claude-haiku-4-5-20251001', {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
    ).toBe(600);
  });

  it('rounds UP to the nearest cent (never under-bills)', () => {
    // Sonnet: 1 input token = $0.000003 = 0.0003 cents -> ceiling = 1 cent
    expect(computeCostUsdCents('claude-sonnet-4-6', { inputTokens: 1, outputTokens: 0 })).toBe(1);
  });

  it('cache reads cost ~10% of input rate', () => {
    // Sonnet cache read = $0.30/MTok. 1M cache reads = 30 cents.
    expect(
      computeCostUsdCents('claude-sonnet-4-6', {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 1_000_000,
      }),
    ).toBe(30);
  });

  it('cache writes cost ~125% of input rate', () => {
    // Sonnet cache write = $3.75/MTok. 1M cache writes = 375 cents.
    expect(
      computeCostUsdCents('claude-sonnet-4-6', {
        inputTokens: 0,
        outputTokens: 0,
        cacheWriteTokens: 1_000_000,
      }),
    ).toBe(375);
  });

  it('sums all four components', () => {
    // Sonnet: 100k input ($0.30) + 50k output ($0.75) + 200k cache read ($0.06) + 100k cache write ($0.375)
    // Total: $1.485 = 148.5 cents -> ceil = 149
    expect(
      computeCostUsdCents('claude-sonnet-4-6', {
        inputTokens: 100_000,
        outputTokens: 50_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 100_000,
      }),
    ).toBe(149);
  });

  it('falls back to the default (Sonnet 5.5) pricing for an unknown model', () => {
    const unknown = computeCostUsdCents('claude-future-9-9', {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(unknown).toBe(1200); // Sonnet 5.5: $2 + $10
  });

  it('returns 0 for zero usage', () => {
    expect(computeCostUsdCents('claude-sonnet-4-6', { inputTokens: 0, outputTokens: 0 })).toBe(0);
  });

  it('guards against NaN / negative token counts (untyped SDK surface)', () => {
    // A NaN or negative count must not poison the cost (it would silently
    // disable the cap). Bad fields are treated as 0.
    expect(
      computeCostUsdCents('claude-sonnet-4-6', {
        inputTokens: Number.NaN,
        outputTokens: -5,
      }),
    ).toBe(0);
    // A valid field alongside a bad one still counts the valid one.
    const c = computeCostUsdCents('claude-sonnet-4-6', {
      inputTokens: 1_000_000,
      outputTokens: Number.NaN,
    });
    expect(c).toBe(300); // $3 input only
  });
});

describe('computeCostUsdCents — OpenAI models', () => {
  it('gpt-4o: 1M input + 1M output = $2.50 + $10 = $12.50 = 1250 cents', () => {
    expect(computeCostUsdCents('gpt-4o', { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(
      1250,
    );
  });

  it('gpt-4o-mini: 1M input + 1M output = $0.15 + $0.60 = $0.75 = 75 cents', () => {
    expect(
      computeCostUsdCents('gpt-4o-mini', { inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    ).toBe(75);
  });

  it('gpt-4o cached input bills at the discounted read rate, no cache-write charge', () => {
    // $1.25/MTok cache read; cache-write rate is 0 for OpenAI.
    expect(
      computeCostUsdCents('gpt-4o', {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
      }),
    ).toBe(125);
  });
});

describe('computeCostUsdCents — unknown model warning', () => {
  it('warns once (to stderr) for a model with no pricing row, then bills at default', () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      // Use a unique model name so the module-level "warned" set hasn't seen it.
      const m = 'totally-unknown-model-xyz';
      const a = computeCostUsdCents(m, { inputTokens: 1_000_000, outputTokens: 0 });
      const b = computeCostUsdCents(m, { inputTokens: 1_000_000, outputTokens: 0 });
      expect(a).toBe(b); // bills at default rate (Sonnet 5.5 input = $2 → 200 cents)
      expect(a).toBe(200);
      const warnings = writes.filter((w) => w.includes('no pricing for model'));
      expect(warnings).toHaveLength(1); // warned exactly once
    } finally {
      spy.mockRestore();
    }
  });
});

describe('isPricingKnown', () => {
  it('true for documented models (Anthropic + OpenAI)', () => {
    expect(isPricingKnown('claude-sonnet-4-6')).toBe(true);
    expect(isPricingKnown('claude-opus-4-7')).toBe(true);
    expect(isPricingKnown('claude-haiku-4-5-20251001')).toBe(true);
    expect(isPricingKnown('gpt-4o')).toBe(true);
    expect(isPricingKnown('gpt-4o-mini')).toBe(true);
  });

  it('false for unknown models', () => {
    expect(isPricingKnown('claude-future-9-9')).toBe(false);
    expect(isPricingKnown('')).toBe(false);
  });
});

// OpenAI live test: streamed responses name the dated snapshot
// ("gpt-4o-2024-08-06"), which had no pricing row, so every call billed at the
// Sonnet fallback rate and the cost cap tripped early.
describe('computeCostUsdCents — dated model snapshots', () => {
  it('prices a dated snapshot like its alias, without a warning', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(computeCostUsdCents('gpt-4o-2024-08-06', usage)).toBe(
        computeCostUsdCents('gpt-4o', usage),
      );
      expect(computeCostUsdCents('claude-sonnet-4-6-20260101', usage)).toBe(
        computeCostUsdCents('claude-sonnet-4-6', usage),
      );
      expect(spy).not.toHaveBeenCalled();
      expect(isPricingKnown('gpt-4o-2024-08-06')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('computeCostUsdCents — current models (2026-10)', () => {
  it.each([
    ['claude-sonnet-5-5', 1200],
    ['claude-opus-5-5', 2400],
    ['claude-haiku-5-5', 60],
    ['gpt-6.1-sol', 1200],
    ['gpt-6-astra', 6000],
    ['gpt-6-luna', 60],
  ])('%s: 1M input + 1M output = %i cents', (model, cents) => {
    expect(computeCostUsdCents(model, { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(
      cents,
    );
  });
});
