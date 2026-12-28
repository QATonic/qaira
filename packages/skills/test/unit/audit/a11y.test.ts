import { describe, expect, it } from 'vitest';
import { A11yAuditInput, auditA11ySkill } from '../../../src/audit/a11y.js';
import { skills } from '../../../src/index.js';
import type { A11yAuditOutput } from '@qaira/shared';

const baseCtx = {
  workflowId: 'wf-test',
  projectMemory: '',
  prior: {},
  auditLogger: null as never,
  llm: null as never,
};

const stubInput: A11yAuditInput = {
  url: 'https://example.com',
  wcagLevel: 'AA',
  findings: [
    {
      kind: 'violation',
      id: 'color-contrast',
      impact: 'serious',
      description: 'Elements must meet minimum color contrast',
      help: 'contrast',
      helpUrl: 'https://x',
      tags: ['wcag2aa', 'wcag143'],
      nodes: [{ html: '<a>x</a>', target: ['.link'], failureSummary: 'contrast 2:1' }],
    },
    {
      kind: 'violation',
      id: 'image-alt',
      impact: 'critical',
      description: 'Images must have alt text',
      help: 'alt',
      helpUrl: 'https://y',
      tags: ['wcag2a', 'wcag111'],
      nodes: [{ html: '<img>', target: ['img'], failureSummary: 'add alt' }],
    },
  ],
};

// One of each bucket — exercises kind preservation + non-gating buckets.
const bucketInput: A11yAuditInput = {
  url: 'https://example.com',
  wcagLevel: 'AA',
  findings: [
    {
      kind: 'violation',
      id: 'image-alt',
      impact: 'critical',
      description: 'Images must have alt text',
      help: 'alt',
      helpUrl: 'https://y',
      tags: ['wcag2a', 'wcag111'],
      nodes: [{ html: '<img>', target: ['img'], failureSummary: 'add alt' }],
    },
    {
      kind: 'incomplete',
      id: 'color-contrast',
      impact: 'serious',
      description: 'Contrast could not be determined (background image)',
      help: 'contrast',
      helpUrl: 'https://x',
      tags: ['wcag2aa', 'wcag143'],
      nodes: [{ html: '<span>x</span>', target: ['.hero'], failureSummary: 'bg image' }],
    },
    {
      kind: 'best_practice',
      id: 'region',
      impact: 'moderate',
      description: 'Content should be in a landmark',
      help: 'region',
      helpUrl: 'https://z',
      tags: ['best-practice'],
      nodes: [{ html: '<div>x</div>', target: ['.floating'], failureSummary: 'wrap it' }],
    },
  ],
};

function mkOutput(over: Partial<A11yAuditOutput> = {}): A11yAuditOutput {
  return {
    issues: [
      {
        kind: 'violation',
        ruleId: 'color-contrast',
        axeImpact: 'serious',
        priority: 'high',
        wcagCriterion: '1.4.3',
        title: 'Low contrast link',
        affectedSelectors: ['.link'],
        remediation: 'Raise contrast to 4.5:1.',
      },
      {
        kind: 'violation',
        ruleId: 'image-alt',
        axeImpact: 'critical',
        priority: 'critical',
        wcagCriterion: '1.1.1',
        title: 'Image missing alt',
        affectedSelectors: ['img'],
        remediation: 'Add an alt attribute.',
      },
    ],
    summary: {
      total: 2,
      critical: 1,
      high: 1,
      medium: 0,
      low: 0,
      violations: 2,
      incomplete: 0,
      bestPractice: 0,
    },
    selfReportedConfidence: 0.9,
    reasoning: 'triaged both axe violations',
    ...over,
  };
}

function mkBucketOutput(over: Partial<A11yAuditOutput> = {}): A11yAuditOutput {
  return {
    issues: [
      {
        kind: 'violation',
        ruleId: 'image-alt',
        axeImpact: 'critical',
        priority: 'critical',
        wcagCriterion: '1.1.1',
        title: 'Image missing alt',
        affectedSelectors: ['img'],
        remediation: 'Add an alt attribute.',
      },
      {
        kind: 'incomplete',
        ruleId: 'color-contrast',
        axeImpact: 'serious',
        priority: 'medium',
        wcagCriterion: '1.4.3',
        title: 'Verify contrast over background image',
        affectedSelectors: ['.hero'],
        remediation: 'Manually verify the contrast ratio.',
      },
      {
        kind: 'best_practice',
        ruleId: 'region',
        axeImpact: 'moderate',
        priority: 'low',
        title: 'Wrap orphan content in a landmark',
        affectedSelectors: ['.floating'],
        remediation: 'Consider a landmark region.',
      },
    ],
    summary: {
      total: 3,
      critical: 1,
      high: 0,
      medium: 1,
      low: 1,
      violations: 1,
      incomplete: 1,
      bestPractice: 1,
    },
    selfReportedConfidence: 0.9,
    reasoning: 'triaged one of each bucket',
    ...over,
  };
}

describe('auditA11ySkill — metadata', () => {
  it('is the 13th skill, SPECIALIZED, tier 2, no tools', () => {
    expect(auditA11ySkill.id).toBe('audit.a11y');
    expect(auditA11ySkill.phase).toBe('SPECIALIZED');
    expect(auditA11ySkill.modelTier).toBe(2);
    expect(auditA11ySkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['audit.a11y']).toBe(auditA11ySkill);
  });
});

describe('A11yAuditInput schema', () => {
  it('defaults wcagLevel to AA', () => {
    const parsed = A11yAuditInput.parse({ url: 'https://x.com', findings: [] });
    expect(parsed.wcagLevel).toBe('AA');
  });

  it('accepts axe findings with nullable impact and defaults kind to violation', () => {
    const parsed = A11yAuditInput.parse({
      url: 'https://x.com',
      findings: [{ id: 'r', impact: null, description: 'd', tags: [], nodes: [] }],
    });
    expect(parsed.findings[0]?.impact).toBeNull();
    expect(parsed.findings[0]?.kind).toBe('violation');
  });

  it('accepts incomplete + best_practice kinds', () => {
    const parsed = A11yAuditInput.parse({
      url: 'https://x.com',
      findings: [
        { kind: 'incomplete', id: 'a', description: 'd', tags: [], nodes: [] },
        { kind: 'best_practice', id: 'b', description: 'd', tags: [], nodes: [] },
      ],
    });
    expect(parsed.findings.map((f) => f.kind)).toEqual(['incomplete', 'best_practice']);
  });
});

describe('audit.a11y prompt composition', () => {
  it('system prompt forbids inventing findings and explains the three buckets', () => {
    const sys = auditA11ySkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toMatch(/Do NOT invent/i);
    expect(sys).toMatch(/EXACTLY ONE triaged issue per finding/i);
    expect(sys).toMatch(/WCAG/);
    expect(sys).toMatch(/incomplete/i);
    expect(sys).toMatch(/best_practice/i);
    expect(sys).toMatch(/PRESERVE this kind verbatim/i);
  });

  it('user prompt lists every finding and reports bucket counts', () => {
    const user = auditA11ySkill.userPrompt(baseCtx, bucketInput);
    expect(user).toContain('image-alt');
    expect(user).toContain('color-contrast');
    expect(user).toContain('region');
    expect(user).toContain('1 violation(s)');
    expect(user).toContain('1 needs-review');
    expect(user).toContain('1 best-practice');
  });
});

describe('audit.a11y confidence', () => {
  it('is high when issues map 1:1, kinds preserved, and the tally is consistent', () => {
    const c = auditA11ySkill.confidenceFn(mkOutput(), { input: stubInput, modelMeta: {} as never });
    expect(c).toBeGreaterThan(0.85);
  });

  it('is high for a mixed-bucket scan when each bucket count is preserved', () => {
    const c = auditA11ySkill.confidenceFn(mkBucketOutput(), {
      input: bucketInput,
      modelMeta: {} as never,
    });
    expect(c).toBeGreaterThan(0.85);
  });

  it('drops sharply when issue count != finding count (dropped/invented)', () => {
    const out = mkOutput({
      issues: [mkOutput().issues[0]!],
      summary: {
        total: 1,
        critical: 0,
        high: 1,
        medium: 0,
        low: 0,
        violations: 1,
        incomplete: 0,
        bestPractice: 0,
      },
    });
    const c = auditA11ySkill.confidenceFn(out, { input: stubInput, modelMeta: {} as never });
    expect(c).toBeLessThan(0.6); // oneToOne factor = 0.5
  });

  it('penalizes mis-bucketing (an incomplete reported as a violation)', () => {
    // Take the correct bucket output but flip the incomplete issue to a violation.
    const out = mkBucketOutput();
    out.issues[1]!.kind = 'violation';
    out.summary.violations = 2;
    out.summary.incomplete = 0;
    const c = auditA11ySkill.confidenceFn(out, { input: bucketInput, modelMeta: {} as never });
    expect(c).toBeLessThan(0.9 * 0.61); // kindKept = 0.6
  });

  it('penalizes a summary tally that disagrees with the issues', () => {
    const out = mkOutput({
      summary: {
        total: 2,
        critical: 2,
        high: 0,
        medium: 0,
        low: 0,
        violations: 2,
        incomplete: 0,
        bestPractice: 0,
      },
    });
    const c = auditA11ySkill.confidenceFn(out, { input: stubInput, modelMeta: {} as never });
    expect(c).toBeLessThan(0.9 * 1 * 0.81); // tallyOk = 0.8
  });
});
