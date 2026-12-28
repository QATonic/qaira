/**
 * Integration: full `qaira a11y` chain end-to-end.
 *
 * Wires the REAL auditA11ySkill + REAL defectCreateSkill + REAL
 * fileDefect + REAL Storage + AuditLogger with:
 *   - an injected runAxe stub (no @axe-core/playwright needed)
 *   - MockLlmClient (deterministic triage + defect bodies)
 *
 * Proves: scan → triage → persist report → file defects (stdout) →
 * exit 1 (violations); clean scan → exit 0; axe missing → TOOL_ERROR;
 * --no-defects skips filing; audit chain stays valid.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogger, AxeRunError, Storage, type AxeFinding } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { runA11y } from '../../src/commands/a11y.js';
import { runInit } from '../../src/commands/init.js';
import { ExitCode } from '../../src/exit-codes.js';

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-a11y-int-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function quietStdout(): () => void {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return () => spy.mockRestore();
}

const TWO_VIOLATIONS: AxeFinding[] = [
  {
    kind: 'violation',
    id: 'color-contrast',
    impact: 'serious',
    description: 'Elements must meet contrast',
    help: 'contrast',
    helpUrl: 'https://x',
    tags: ['wcag2aa', 'wcag143'],
    nodes: [{ html: '<a>x</a>', target: ['.link'], failureSummary: 'low' }],
  },
  {
    kind: 'violation',
    id: 'image-alt',
    impact: 'critical',
    description: 'Images need alt',
    help: 'alt',
    helpUrl: 'https://y',
    tags: ['wcag2a', 'wcag111'],
    nodes: [{ html: '<img>', target: ['img'], failureSummary: 'no alt' }],
  },
];

// One real violation + one needs-review (incomplete) + one best-practice.
// Only the violation should gate (exit 1) and be filed as a defect.
const MIXED_BUCKETS: AxeFinding[] = [
  {
    kind: 'violation',
    id: 'image-alt',
    impact: 'critical',
    description: 'Images need alt',
    help: 'alt',
    helpUrl: 'https://y',
    tags: ['wcag2a', 'wcag111'],
    nodes: [{ html: '<img>', target: ['img'], failureSummary: 'no alt' }],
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
];

/** Enqueue a triage response (audit.a11y) for the 2-violation fixture. */
function enqueueTriage(llm: MockLlmClient): void {
  llm.enqueue({
    toolCalls: [
      {
        id: 't_triage',
        name: 'submit',
        input: {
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
          reasoning: 'both triaged',
        },
      },
    ],
  });
}

/** Triage response for MIXED_BUCKETS — one of each kind, preserved. */
function enqueueMixedTriage(llm: MockLlmClient): void {
  llm.enqueue({
    toolCalls: [
      {
        id: 't_triage_mixed',
        name: 'submit',
        input: {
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
          reasoning: 'one of each bucket',
        },
      },
    ],
  });
}

/** Enqueue a defect.create body for one issue. */
function enqueueDefect(llm: MockLlmClient, title: string): void {
  llm.enqueue({
    toolCalls: [
      {
        id: `t_defect_${title}`,
        name: 'submit',
        input: {
          defect: {
            title,
            body:
              '## Summary\ns\n## Steps to Reproduce\ns\n## Expected Behavior\ns\n' +
              '## Actual Behavior\ns\n## Severity\nhigh\n## Traceability\ns',
            labels: ['accessibility'],
            severity: 'high',
          },
          filed: { target: 'stdout', success: true },
          selfReportedConfidence: 0.9,
        },
      },
    ],
  });
}

describe('integration: qaira a11y end-to-end', () => {
  it('scans → triages → files defects (stdout) → exit 1 (violations found)', async () => {
    const restore = quietStdout();
    try {
      const llm = new MockLlmClient();
      enqueueTriage(llm);
      enqueueDefect(llm, 'Low contrast link');
      enqueueDefect(llm, 'Image missing alt');

      const result = await runA11y({
        cwd: tmpDir,
        url: 'https://example.com',
        llm,
        storage,
        runAxe: async () => TWO_VIOLATIONS,
      });

      // Violations found → CI-gateable exit 1.
      expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
      expect(result.violationCount).toBe(2);
      expect(result.issues).toHaveLength(2);
      expect(result.defectsFiled).toBe(2);

      // Report persisted with raw axe + triaged issues.
      const reportPath = path.join(
        tmpDir,
        '.qaira',
        'specs',
        result.workflowId!,
        'A11yReport.json',
      );
      expect(existsSync(reportPath)).toBe(true);
      const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as {
        findings: unknown[];
        issues: unknown[];
      };
      expect(report.findings).toHaveLength(2);
      expect(report.issues).toHaveLength(2);

      // Audit chain valid after the whole run.
      expect(
        new AuditLogger(storage.db).verifyChain({ workflowId: result.workflowId! }).valid,
      ).toBe(true);
    } finally {
      restore();
    }
  });

  it('clean scan → SUCCESS (exit 0), no triage call', async () => {
    const restore = quietStdout();
    try {
      const llm = new MockLlmClient(); // nothing enqueued — no LLM call should happen
      const result = await runA11y({
        cwd: tmpDir,
        url: 'https://example.com',
        llm,
        storage,
        runAxe: async () => [],
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.violationCount).toBe(0);
      expect(llm.callCount()).toBe(0);
    } finally {
      restore();
    }
  });

  it('--no-defects skips filing but still triages + exits 1', async () => {
    const restore = quietStdout();
    try {
      const llm = new MockLlmClient();
      enqueueTriage(llm); // only the triage call; no defect.create calls
      const result = await runA11y({
        cwd: tmpDir,
        url: 'https://example.com',
        noDefects: true,
        llm,
        storage,
        runAxe: async () => TWO_VIOLATIONS,
      });
      expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
      expect(result.defectsFiled).toBe(0);
      expect(result.issues).toHaveLength(2);
      expect(llm.callCount()).toBe(1); // triage only
    } finally {
      restore();
    }
  });

  it('axe/playwright missing → TOOL_ERROR with the install hint code', async () => {
    const restore = quietStdout();
    try {
      const result = await runA11y({
        cwd: tmpDir,
        url: 'https://example.com',
        llm: new MockLlmClient(),
        storage,
        runAxe: async () => {
          throw new AxeRunError('qaira.axe.deps_missing', 'install @axe-core/playwright');
        },
      });
      expect(result.exitCode).toBe(ExitCode.TOOL_ERROR);
      expect(result.error?.code).toBe('qaira.axe.deps_missing');
    } finally {
      restore();
    }
  });

  it('triage failure still reports raw axe violations (does not crash)', async () => {
    const restore = quietStdout();
    try {
      const llm = new MockLlmClient(); // empty → audit.a11y skill throws "no responses queued"
      const result = await runA11y({
        cwd: tmpDir,
        url: 'https://example.com',
        noDefects: true,
        llm,
        storage,
        runAxe: async () => TWO_VIOLATIONS,
      });
      // Still exits 1 (violations exist), issues empty (triage failed),
      // but the report preserves the raw axe data.
      expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
      expect(result.violationCount).toBe(2);
      expect(result.issues).toEqual([]);
      const reportPath = path.join(
        tmpDir,
        '.qaira',
        'specs',
        result.workflowId!,
        'A11yReport.json',
      );
      const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as { findings: unknown[] };
      expect(report.findings).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it('mixed buckets: only the real violation gates (exit 1) + is filed; incomplete/best-practice are reported, not filed', async () => {
    const restore = quietStdout();
    try {
      const llm = new MockLlmClient();
      enqueueMixedTriage(llm);
      enqueueDefect(llm, 'Image missing alt'); // ONLY the violation gets a defect.create

      const result = await runA11y({
        cwd: tmpDir,
        url: 'https://example.com',
        llm,
        storage,
        runAxe: async () => MIXED_BUCKETS,
      });

      // Exit 1 because there IS one real violation.
      expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
      // violationCount reflects only the real violation, not all findings.
      expect(result.violationCount).toBe(1);
      expect(result.findingCount).toBe(3);
      // All three triaged issues are reported…
      expect(result.issues).toHaveLength(3);
      // …but only the one violation is filed as a defect.
      expect(result.defectsFiled).toBe(1);
      // Exactly two LLM calls: triage + one defect.create (not three).
      expect(llm.callCount()).toBe(2);

      // Report preserves all three findings + all three triaged issues.
      const reportPath = path.join(
        tmpDir,
        '.qaira',
        'specs',
        result.workflowId!,
        'A11yReport.json',
      );
      const report = JSON.parse(readFileSync(reportPath, 'utf-8')) as {
        findings: unknown[];
        issues: { kind: string }[];
      };
      expect(report.findings).toHaveLength(3);
      expect(report.issues.map((i) => i.kind).sort()).toEqual([
        'best_practice',
        'incomplete',
        'violation',
      ]);
    } finally {
      restore();
    }
  });

  it('only incomplete/best-practice (no real violations) → SUCCESS (exit 0), nothing filed', async () => {
    const restore = quietStdout();
    try {
      const llm = new MockLlmClient();
      // Triage two non-violation findings; no defect.create should fire.
      llm.enqueue({
        toolCalls: [
          {
            id: 't_triage_nonviol',
            name: 'submit',
            input: {
              issues: [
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
                total: 2,
                critical: 0,
                high: 0,
                medium: 1,
                low: 1,
                violations: 0,
                incomplete: 1,
                bestPractice: 1,
              },
              selfReportedConfidence: 0.9,
              reasoning: 'no real violations',
            },
          },
        ],
      });

      const result = await runA11y({
        cwd: tmpDir,
        url: 'https://example.com',
        llm,
        storage,
        runAxe: async () => MIXED_BUCKETS.filter((f) => f.kind !== 'violation'),
      });

      // No real violations → does NOT fail the build.
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.violationCount).toBe(0);
      expect(result.findingCount).toBe(2);
      expect(result.issues).toHaveLength(2);
      expect(result.defectsFiled).toBe(0);
      expect(llm.callCount()).toBe(1); // triage only, no defect filing
    } finally {
      restore();
    }
  });
});
