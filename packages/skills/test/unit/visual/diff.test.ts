import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { VisualDiffInput, visualDiffSkill } from '../../../src/visual/diff.js';
import { skills } from '../../../src/index.js';

const baseCtx = {
  workflowId: 'wf-test',
  projectMemory: '',
  prior: {},
  // Only systemPrompt / userPrompt / confidenceFn are exercised here.
  auditLogger: null as never,
  llm: null as never,
};

const stubInput: VisualDiffInput = {
  snapshotName: 'home',
  route: '/',
  state: 'default',
  baselineImage: '.qaira/baselines/desktop/home.png',
  currentImage: '.qaira/runs/01R/desktop/home.png',
  diffImage: '.qaira/diffs/01R/desktop/home.png',
  diffStats: {
    pixelsChanged: 100,
    totalPixels: 10_000,
    percentageChanged: 1.0,
    changedRegions: [{ x: 0, y: 0, width: 50, height: 20 }],
  },
};

describe('visualDiffSkill — metadata', () => {
  it('matches QAIRA_SkillPromptLibrary.md §11', () => {
    expect(visualDiffSkill.id).toBe('visual.diff');
    expect(visualDiffSkill.phase).toBe('SPECIALIZED');
    expect(visualDiffSkill.modelTier).toBe(2);
    expect(visualDiffSkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['visual.diff']).toBe(visualDiffSkill);
  });
});

describe('VisualDiffInput schema', () => {
  it('accepts a minimal valid input', () => {
    const parsed = VisualDiffInput.parse({
      snapshotName: 'x',
      route: '/x',
      baselineImage: 'a',
      currentImage: 'b',
      diffImage: 'c',
      diffStats: {
        pixelsChanged: 0,
        totalPixels: 1,
        percentageChanged: 0,
        changedRegions: [],
      },
    });
    expect(parsed.recentChanges).toBeUndefined();
    expect(parsed.state).toBeUndefined();
  });

  it('preserves recentChanges when supplied', () => {
    const parsed = VisualDiffInput.parse({
      ...stubInput,
      recentChanges: {
        commitMessages: ['fix: x', 'feat: y'],
        changedFiles: ['a.ts', 'b.ts'],
      },
    });
    expect(parsed.recentChanges?.commitMessages).toEqual(['fix: x', 'feat: y']);
    expect(parsed.recentChanges?.changedFiles).toEqual(['a.ts', 'b.ts']);
  });

  it('rejects a non-numeric pixelsChanged', () => {
    expect(() =>
      VisualDiffInput.parse({
        ...stubInput,
        diffStats: { ...stubInput.diffStats, pixelsChanged: '100' as unknown as number },
      }),
    ).toThrow();
  });

  it('the local VisualDiffInput is a Zod object', () => {
    expect(VisualDiffInput).toBeInstanceOf(z.ZodObject);
  });
});

describe('Prompt composition', () => {
  it('system prompt injects projectMemory verbatim', () => {
    const ctx = {
      ...baseCtx,
      projectMemory: '## Visual Conventions\n- snapshot at desktop+mobile\n',
    };
    const sys = visualDiffSkill.systemPrompt(ctx, stubInput);
    expect(sys).toContain('## Visual Conventions');
    expect(sys).toContain('snapshot at desktop+mobile');
  });

  it('system prompt enumerates the four verdicts with cues', () => {
    const sys = visualDiffSkill.systemPrompt(baseCtx, stubInput);
    for (const verdict of ['intentional', 'regression', 'noise', 'ambiguous']) {
      expect(sys).toContain(verdict);
    }
  });

  it('system prompt names the submit tool and the noise threshold', () => {
    const sys = visualDiffSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain('submit');
    expect(sys).toMatch(/< 0\.05% of pixels/);
  });

  it('system prompt has no leftover {placeholder} braces', () => {
    const sys = visualDiffSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).not.toMatch(/\{[a-z_]+\}/);
  });

  it('user prompt embeds snapshot/route/state/diff stats and changed regions', () => {
    const user = visualDiffSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain('Snapshot: home');
    expect(user).toContain('Route: /');
    expect(user).toContain('State: default');
    expect(user).toContain('Pixel diff: 1.0000% changed across 1 region(s).');
    expect(user).toContain('x=0 y=0 w=50 h=20');
  });

  // Defect 12: paths are useless to the model — images go as content blocks.
  it('user prompt does not pass image file paths as text', () => {
    const user = visualDiffSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toContain('.qaira/baselines/desktop/home.png');
    expect(user).not.toContain('.qaira/runs/01R/desktop/home.png');
    expect(user).not.toContain('.qaira/diffs/01R/desktop/home.png');
    expect(user).toMatch(/attached/i);
  });

  it('user prompt renders "(none provided)" when recentChanges is absent', () => {
    const user = visualDiffSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain('Recent commits:\n(none provided)');
    expect(user).toContain('Changed files in recent commits:\n(none provided)');
  });

  it('user prompt embeds commit messages + changed files when provided', () => {
    const user = visualDiffSkill.userPrompt(baseCtx, {
      ...stubInput,
      recentChanges: {
        commitMessages: ['feat: redesign header', 'chore: deps'],
        changedFiles: ['Header.tsx', 'Header.module.css'],
      },
    });
    expect(user).toContain('- feat: redesign header');
    expect(user).toContain('- chore: deps');
    expect(user).toContain('- Header.tsx');
    expect(user).toContain('- Header.module.css');
  });

  it('user prompt omits the State line when input.state is undefined', () => {
    const user = visualDiffSkill.userPrompt(baseCtx, {
      ...stubInput,
      state: undefined,
    });
    expect(user).not.toMatch(/^State:/m);
  });

  it('user prompt has no leftover {placeholder} braces', () => {
    const user = visualDiffSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toMatch(/\{[a-z_]+\}/);
  });
});

// ── Confidence vectors per the doc ────────────────────────────────

describe('confidenceFn — vectors from QAIRA_SkillPromptLibrary.md §11', () => {
  function out(
    verdict: 'intentional' | 'regression' | 'noise' | 'ambiguous',
    classificationConfidence: number,
    reported: number,
    suggestedAction:
      | 'auto_update_baseline'
      | 'human_review'
      | 'file_defect'
      | 'ignore_as_noise' = 'human_review',
  ) {
    return {
      classification: {
        verdict,
        confidence: classificationConfidence,
        reasoning: 'r',
        affectedAreas: ['a'],
        suggestedAction,
      },
      selfReportedConfidence: reported,
    };
  }

  // The confidenceFn reads ctx.input.diffStats.percentageChanged for the
  // noise-bound guard. Build a ctx with a configurable pct (default tiny,
  // so the noise bound never trips unless a test asks for it).
  function conf(output: ReturnType<typeof out>, pct = 0.001): number {
    const ctx = {
      input: {
        snapshotName: 's',
        route: '/',
        baselineImage: 'b.png',
        currentImage: 'c.png',
        diffImage: 'd.png',
        diffStats: {
          pixelsChanged: 1,
          totalPixels: 1000,
          percentageChanged: pct,
          changedRegions: [],
        },
      },
      // modelMeta is unused by this confidenceFn; cast for the test.
    } as unknown as Parameters<typeof visualDiffSkill.confidenceFn>[1];
    return visualDiffSkill.confidenceFn(output, ctx);
  }

  it('high-confidence intentional → reported * c (no sanity)', () => {
    const result = conf(out('intentional', 0.92, 0.92, 'auto_update_baseline'));
    expect(result).toBeCloseTo(0.92 * 0.92);
  });

  it('high-confidence regression → reported * c (no sanity)', () => {
    const result = conf(out('regression', 0.81, 0.81, 'file_defect'));
    expect(result).toBeCloseTo(0.81 * 0.81);
  });

  it('high-confidence noise → reported * c (no sanity)', () => {
    const result = conf(out('noise', 0.88, 0.88, 'ignore_as_noise'));
    expect(result).toBeCloseTo(0.88 * 0.88);
  });

  it('low-confidence ambiguous (both <= 0.6) → no sanity penalty', () => {
    const result = conf(out('ambiguous', 0.55, 0.55));
    expect(result).toBeCloseTo(0.55 * 0.55);
  });

  it('overconfident "ambiguous" (reported > 0.6) triggers 0.5 sanity', () => {
    const result = conf(out('ambiguous', 0.5, 0.9));
    expect(result).toBeCloseTo(0.9 * 0.5 * 0.5);
  });

  it('overconfident "ambiguous" (c > 0.6) triggers 0.5 sanity', () => {
    const result = conf(out('ambiguous', 0.9, 0.5));
    expect(result).toBeCloseTo(0.5 * 0.9 * 0.5);
  });

  it('overconfident "ambiguous" with both = 1.0 caps at 0.5', () => {
    const result = conf(out('ambiguous', 1, 1));
    expect(result).toBe(0.5);
  });

  it('"noise" verdict on a tiny (<0.05%) diff is NOT penalised', () => {
    const result = conf(out('noise', 0.9, 0.9, 'ignore_as_noise'), 0.01);
    expect(result).toBeCloseTo(0.9 * 0.9);
  });

  it('"noise" verdict on a LARGER (>=0.05%) diff collapses confidence (0.3 bound)', () => {
    // A model calling a 5% diff "noise" contradicts the prompt's <0.05%
    // rule — confidence is slashed so the gate routes to human review.
    const result = conf(out('noise', 0.9, 0.9, 'ignore_as_noise'), 5.0);
    expect(result).toBeCloseTo(0.9 * 0.9 * 0.3);
  });

  it('the noise bound does NOT affect non-noise verdicts on big diffs', () => {
    const result = conf(out('regression', 0.9, 0.9, 'file_defect'), 5.0);
    expect(result).toBeCloseTo(0.9 * 0.9);
  });

  it('ambiguous at exact boundary (reported = c = 0.6) does NOT trigger', () => {
    const result = visualDiffSkill.confidenceFn(out('ambiguous', 0.6, 0.6));
    expect(result).toBeCloseTo(0.6 * 0.6);
  });

  it('clamps to 0 when reported is 0', () => {
    const result = visualDiffSkill.confidenceFn(out('regression', 0.9, 0, 'file_defect'));
    expect(result).toBe(0);
  });

  it('clamps to 1 when reported = c = 1 with non-ambiguous verdict', () => {
    const result = visualDiffSkill.confidenceFn(out('intentional', 1, 1, 'auto_update_baseline'));
    expect(result).toBe(1);
  });
});

describe('images hook (defect 12)', () => {
  it('attaches baseline, current and diff as three PNG images', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qaira-vd-'));
    try {
      // A valid 1x1 PNG; pngjs is a runtime dependency, not a skills one.
      const onePx = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      );
      const file = (n: string): string => {
        const p = path.join(dir, n);
        writeFileSync(p, onePx);
        return p;
      };
      const input: VisualDiffInput = {
        ...stubInput,
        baselineImage: file('b.png'),
        currentImage: file('c.png'),
        diffImage: file('d.png'),
      };
      const images = await visualDiffSkill.images!(baseCtx, input);
      expect(images).toHaveLength(3);
      expect(images.map((i) => i.mediaType)).toEqual(['image/png', 'image/png', 'image/png']);
      expect(images.map((i) => i.label)).toEqual([
        expect.stringMatching(/Image 1: baseline/),
        expect.stringMatching(/Image 2: current/),
        expect.stringMatching(/Image 3: diff/),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Schema interop with @qaira/shared output schema', () => {
  it('output schema accepts a doc-style example', () => {
    const example = {
      classification: {
        verdict: 'intentional',
        confidence: 0.92,
        reasoning: 'header redesigned',
        affectedAreas: ['site header'],
        suggestedAction: 'auto_update_baseline',
      },
      selfReportedConfidence: 0.92,
    };
    expect(() => visualDiffSkill.outputSchema.parse(example)).not.toThrow();
  });
});
