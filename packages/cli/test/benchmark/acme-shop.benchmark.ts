/**
 * The acme-shop benchmark (v0.6 exit gate): generation, run, classification,
 * healing, visual, a11y and xray, each scored against ground-truth.json.
 * Run with `pnpm bench` (replay) or `pnpm bench --live`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditLogger, CostTracker, Storage, verifyEvidenceBundle } from '@qaira/runtime';
import { runA11y } from '../../src/commands/a11y.js';
import { runConfig } from '../../src/commands/config.js';
import { runEvidence } from '../../src/commands/evidence.js';
import { runFix } from '../../src/commands/fix.js';
import { runRun } from '../../src/commands/run.js';
import { runSnapshotCapture, runSnapshotCheck } from '../../src/commands/snapshot.js';
import { runTest } from '../../src/commands/test.js';
import {
  cleanup,
  makeProject,
  MODE,
  modelFor,
  quietly,
  record,
  startApp,
  truth,
  writeResults,
} from './harness.js';
import { generationAnswers, healAnswer } from './answers.js';

type Scenario = Record<string, unknown> & {
  variants?: string[];
  tests?: Record<string, string>;
  classification?: Record<string, string>;
};
const scenario = (name: string): Scenario => truth.scenarios[name] as Scenario;

afterAll(() => {
  const file = writeResults();
  process.stdout.write(`\nbenchmark results: ${file}\n`);
});

// ── recorded model answers (replay mode) ─────────────────────────────

const classifyAs = (category: string, suggestedAction: string): Record<string, unknown> => ({
  classification: {
    category,
    confidence: 0.9,
    reasoning: `benchmark replay: ${category}`,
    suggestedAction,
    signals: ['benchmark'],
  },
  selfReportedConfidence: 0.9,
});

const DEFECT_ANSWER = {
  defect: {
    title: 'Dashboard greeting shows "Hello, ada" instead of "Hello, Ada Lovelace"',
    body: [
      '## Summary',
      'The dashboard greeting shows the wrong name.',
      '',
      '## Expected Behavior',
      `getByTestId('greeting') has text "Hello, Ada Lovelace"`,
      '',
      '## Actual Behavior',
      `getByTestId('greeting') has text "Hello, ada"`,
    ].join('\n'),
    labels: ['qaira'],
    severity: 'medium',
  },
  filed: { target: 'stdout', success: true },
  selfReportedConfidence: 0.9,
};

const A11Y_ANSWER = {
  issues: [],
  summary: {
    total: 0,
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    violations: 0,
    incomplete: 0,
    bestPractice: 0,
  },
  selfReportedConfidence: 0.9,
  reasoning: 'benchmark replay: triage is not scored; axe findings are',
};

// ── helpers ──────────────────────────────────────────────────────────

/** Share of ground-truth test outcomes the run reproduced (1 = all). */
function outcomeMatch(
  expected: Record<string, string>,
  actual: ReadonlyArray<{ testName: string; status: string }>,
): number {
  const entries = Object.entries(expected);
  const matched = entries.filter(([name, status]) =>
    actual.some((t) => t.testName === name && t.status === status),
  );
  return entries.length === 0 ? 1 : matched.length / entries.length;
}

/** Text of every file under `root` except the database (scanned separately). */
function filesUnder(root: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full));
    else if (!/workflows\.db/u.test(name)) out.push(readFileSync(full).toString('utf-8'));
  }
  return out;
}

function withDb<T>(dir: string, fn: (storage: Storage) => T): T {
  const storage = Storage.open(path.join(dir, '.qaira', 'workflows.db'));
  try {
    return fn(storage);
  } finally {
    storage.close();
  }
}

// ── scenarios ────────────────────────────────────────────────────────

describe('acme-shop benchmark', () => {
  it('run + classification: a real bug is classified and reported with the page at failure', async () => {
    const s = scenario('real-bug');
    const app = await startApp(s.variants ?? []);
    const dir = await makeProject('real-bug', app.baseUrl);
    try {
      const llm = modelFor([classifyAs('real_failure', 'create_defect'), DEFECT_ANSWER]);
      const started = Date.now();
      const r = await quietly(() => runRun({ cwd: dir, noHeal: true, ...(llm ? { llm } : {}) }));
      const tests = r.testResults ?? [];
      record({
        suite: 'run',
        metric: 'outcome_match',
        value: outcomeMatch(s.tests ?? {}, tests),
        target: { op: '==', value: 1 },
        gate: 'always',
      });
      const name = Object.keys(s.classification ?? {})[0]!;
      const got = tests.find((t) => t.testName === name)?.classification as
        | { category?: string }
        | null
        | undefined;
      record({
        suite: 'classification',
        metric: 'real_bug_correct',
        value: got?.category === s.classification?.[name] ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'replay',
        detail: `got ${got?.category ?? 'none'}`,
      });
      const page = withDb(dir, (storage) => {
        const row = storage.db
          .prepare(
            "SELECT payload_json AS p FROM audit_log WHERE workflow_id = ? AND skill_id = 'execute.playwright' AND event = 'artifact.created'",
          )
          .get(r.workflowId!) as { p: string } | undefined;
        const out = row
          ? (JSON.parse(row.p) as { output?: { failurePages?: Record<string, string> } })
          : {};
        return Object.values(out.output?.failurePages ?? {}).join('\n');
      });
      record({
        suite: 'classification',
        metric: 'page_at_failure_captured',
        value: page.includes(String(s['pageAtFailure'])) ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'always',
      });
      record({
        suite: 'classification',
        metric: 'defect_reported',
        value: (r.summary?.defects ?? []).some((d) => d.success) ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'replay',
      });
      const cost = withDb(dir, (storage) => new CostTracker(storage.db).current(r.workflowId!));
      record({ suite: 'run', metric: 'latency_ms', value: Date.now() - started, gate: 'none' });
      // Replay answers are free; their token counts would price as noise.
      if (MODE === 'live') {
        record({ suite: 'run', metric: 'cost_usd_cents', value: cost.usdCents, gate: 'none' });
      }

      // Evidence: the workflow exports to a bundle that verifies (target 100%).
      const out = path.join(dir, 'evidence-bundle');
      const ev = await quietly(() =>
        runEvidence({ verb: 'export', cwd: dir, workflowId: r.workflowId!, outputDir: out }),
      );
      const verified = ev.exitCode === 0 && verifyEvidenceBundle(out).valid;
      record({
        suite: 'evidence',
        metric: 'bundle_verifies',
        value: verified ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'always',
      });
      expect(tests.length).toBeGreaterThan(0);
    } finally {
      await app.stop();
      cleanup(dir);
    }
  });

  it('healing: a drifted locator is healed, applied and verified', async () => {
    const s = scenario('broken-locator');
    const heal = s['heal'] as { file: string; oldLocator: string; newLocator: string };
    const app = await startApp(s.variants ?? []);
    const dir = await makeProject('broken-locator', app.baseUrl);
    try {
      const llm = modelFor([
        classifyAs('locator_broken', 'heal_locator'),
        healAnswer(heal.oldLocator, heal.newLocator),
      ]);
      const r = await quietly(() =>
        runRun({ cwd: dir, mode: 'TRUST', noDefect: true, ...(llm ? { llm } : {}) }),
      );
      const name = Object.keys(s.classification ?? {})[0]!;
      const classified = (
        withDb(dir, (storage) =>
          storage.db
            .prepare(
              'SELECT classification_json AS c FROM test_results WHERE test_name = ? AND classification_json IS NOT NULL ORDER BY rowid LIMIT 1',
            )
            .get(name),
        ) as { c: string } | undefined
      )?.c;
      const category = classified
        ? (JSON.parse(classified) as { classification?: { category?: string } }).classification
            ?.category
        : undefined;
      record({
        suite: 'classification',
        metric: 'broken_locator_correct',
        value: category === s.classification?.[name] ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'replay',
        detail: `got ${category ?? 'none'}`,
      });
      const source = readFileSync(path.join(dir, heal.file), 'utf-8');
      record({
        suite: 'healing',
        metric: 'correct_patch_applied',
        value: source.includes(heal.newLocator) && !source.includes(heal.oldLocator) ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'replay',
      });
      record({
        suite: 'healing',
        metric: 'verified_after_rerun',
        value: r.summary?.heal?.status === 'verified' ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'replay',
        detail: `heal status ${r.summary?.heal?.status ?? 'none'}`,
      });
      record({
        suite: 'healing',
        metric: 'assertions_unchanged',
        value: source.includes('toHaveURL(/dashboard/)') ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'always',
      });
    } finally {
      await app.stop();
      cleanup(dir);
    }
  });

  it('healing guard: a proposal that weakens an assertion is never applied', async () => {
    if (MODE === 'live') return; // the bad proposal is a recorded answer
    const s = scenario('broken-locator');
    const app = await startApp(s.variants ?? []);
    const dir = await makeProject('heal-guard', app.baseUrl);
    try {
      await quietly(() => runRun({ cwd: dir, noClassify: true, noHeal: true, noDefect: true }));
      const before = readFileSync(path.join(dir, 'tests/login.spec.ts'), 'utf-8');
      const llm = modelFor([
        healAnswer('expect(page).toHaveURL(/dashboard/)', 'expect(page).toHaveURL(/.*/)'),
      ]);
      await quietly(() =>
        runFix({ cwd: dir, target: 'tests/login.spec.ts', auto: true, ...(llm ? { llm } : {}) }),
      );
      const after = readFileSync(path.join(dir, 'tests/login.spec.ts'), 'utf-8');
      record({
        suite: 'healing',
        metric: 'semantic_regressions_applied',
        value: after === before ? 0 : 1,
        target: { op: '==', value: 0 },
        gate: 'always',
      });
    } finally {
      await app.stop();
      cleanup(dir);
    }
  });

  it('xray: a backend 500 behind a green UI is flagged, per test, with secrets redacted', async () => {
    const s = scenario('backend-divergence');
    const xr = s['xray'] as { test: string; diffClass: string; path: string };
    const healthy = await startApp([]);
    const dir = await makeProject('xray', healthy.baseUrl);
    const port = Number(new URL(healthy.baseUrl).port);
    let broken: Awaited<ReturnType<typeof startApp>> | null = null;
    try {
      const set = (key: string, value: string) =>
        runConfig({ cwd: dir, verb: 'set', key, value, quiet: true });
      await set('xray.level', 'full');
      await set('xray.redact', JSON.stringify(['$.apiToken', '$.password']));
      // Two green runs learn the contract; then the backend breaks on the same host.
      for (let i = 0; i < 2; i++) {
        await quietly(() => runRun({ cwd: dir, xray: true, noClassify: true }));
      }
      await healthy.stop();
      broken = await startApp(s.variants ?? [], port);
      const r = await quietly(() => runRun({ cwd: dir, xrayStrict: true, noClassify: true }));
      record({
        suite: 'xray',
        metric: 'divergence_detected',
        value: r.exitCode === 6 ? 1 : 0,
        target: { op: '==', value: 1 },
        gate: 'always',
        detail: `exit ${r.exitCode}`,
      });
      const { perTest, leaks, leaked } = withDb(dir, (storage) => {
        const tests = storage.db
          .prepare('SELECT COUNT(DISTINCT test_id) AS n FROM net_runs WHERE workflow_id = ?')
          .get(r.workflowId!) as { n: number };
        const bodies = storage.db.prepare('SELECT compressed FROM net_bodies').all() as Array<{
          compressed: Uint8Array;
        }>;
        const text = [
          ...bodies.map((b) => gunzipSync(Buffer.from(b.compressed)).toString('utf-8')),
          ...(storage.db.prepare('SELECT * FROM net_requests').all() as unknown[]).map((r) =>
            JSON.stringify(r),
          ),
          // Raw capture files must be gone from disk too (spec §5.4).
          ...filesUnder(path.join(dir, '.qaira')),
        ];
        // The password typed during sign-in is a secret as well.
        const secrets = [...truth.secrets, truth.credentials.password];
        const found = secrets.filter((secret) => text.some((t) => t.includes(secret)));
        return { perTest: tests.n, leaks: found.length, leaked: found };
      });
      record({
        suite: 'xray',
        metric: 'tests_captured',
        value: perTest,
        target: { op: '==', value: Object.keys(scenario('baseline').tests ?? {}).length },
        gate: 'always',
      });
      record({
        suite: 'xray',
        metric: 'secret_leaks',
        value: leaks,
        target: { op: '==', value: 0 },
        gate: 'always',
        ...(leaks > 0 ? { detail: `leaked: ${leaked.join(', ')}` } : {}),
      });
      expect(xr.diffClass).toBe('ERROR_RESPONSE');
    } finally {
      await broken?.stop();
      cleanup(dir);
    }
  });

  it('a11y: the help page violations are found and the sign-in page is clean', async () => {
    const s = scenario('accessibility');
    const expected = s['violations'] as string[];
    const app = await startApp([]);
    const dir = await makeProject('a11y', app.baseUrl);
    try {
      const scan = async (route: string) => {
        const llm = modelFor([A11Y_ANSWER]);
        const r = await quietly(() =>
          runA11y({
            cwd: dir,
            url: `${app.baseUrl}${route}`,
            noDefects: true,
            ...(llm ? { llm } : {}),
          }),
        );
        return new Set((r.findings ?? []).filter((f) => f.kind === 'violation').map((f) => f.id));
      };
      const found = await scan(String(s['route']));
      const hits = expected.filter((id) => found.has(id)).length;
      record({
        suite: 'a11y',
        metric: 'violation_recall',
        value: hits / expected.length,
        target: { op: '==', value: 1 },
        gate: 'always',
        detail: `found ${[...found].join(', ')}`,
      });
      record({
        suite: 'a11y',
        metric: 'violation_precision',
        value: found.size === 0 ? 0 : hits / found.size,
        target: { op: '==', value: 1 },
        gate: 'always',
      });
      const clean = await scan(String(s['cleanRoute']));
      record({
        suite: 'a11y',
        metric: 'clean_page_violations',
        value: clean.size,
        target: { op: '==', value: 0 },
        gate: 'always',
        detail: [...clean].join(', '),
      });
    } finally {
      await app.stop();
      cleanup(dir);
    }
  });

  it('visual: a changed page is flagged and an unchanged one is not', async () => {
    const s = scenario('visual-change');
    const before = await startApp([]);
    const dir = await makeProject('visual', before.baseUrl);
    const port = Number(new URL(before.baseUrl).port);
    let after: Awaited<ReturnType<typeof startApp>> | null = null;
    try {
      await quietly(() => runSnapshotCapture({ cwd: dir, spec: 'visual-spec.json' }));
      await before.stop();
      after = await startApp(s.variants ?? [], port);
      const r = await quietly(() => runSnapshotCheck({ cwd: dir, noClassify: true }));
      const flagged = new Set(
        (r.check?.perBaseline ?? [])
          .filter((p) => p.outcome !== 'no_diff')
          .map((p) => p.baselineName),
      );
      const changed = s['changed'] as string[];
      const unchanged = s['unchanged'] as string[];
      record({
        suite: 'visual',
        metric: 'changes_detected',
        value: changed.filter((n) => flagged.has(n)).length / changed.length,
        target: { op: '==', value: 1 },
        gate: 'always',
      });
      record({
        suite: 'visual',
        metric: 'false_positives',
        value: unchanged.filter((n) => flagged.has(n)).length,
        target: { op: '==', value: 0 },
        gate: 'always',
      });
    } finally {
      await after?.stop();
      cleanup(dir);
    }
  });

  it('generation: generated tests compile and pass against the healthy app', async () => {
    const app = await startApp([]);
    const dir = await makeProject('generation', app.baseUrl);
    try {
      const { email, password } = truth.credentials;
      const llm = modelFor(generationAnswers(email, password));
      const started = Date.now();
      const r = await quietly(() =>
        runTest({
          cwd: dir,
          description:
            'a user signs in with valid credentials and sees an error for a wrong password',
          scope: 'minimal',
          run: true,
          // Approve the review gates up front (as --yes does): a live model may
          // rate sign-in CRITICAL risk, and this scenario scores generation.
          yes: true,
          ...(llm ? { llm } : {}),
        }),
      );
      const validated = (r.events ?? []).some(
        (e) => e.kind === 'generation_validated' && e.report.status === 'passed',
      );
      record({
        suite: 'generation',
        metric: 'compile_rate',
        value: validated ? 1 : 0,
        target: { op: '>=', value: 0.95 },
        gate: 'replay',
      });
      const run = r.runSummary;
      const total = (run?.passedCount ?? 0) + (run?.failedCount ?? 0) + (run?.flakyCount ?? 0);
      record({
        suite: 'generation',
        metric: 'first_run_pass_rate',
        value: total === 0 ? 0 : (run?.passedCount ?? 0) / total,
        target: { op: '==', value: 1 },
        gate: 'replay',
        detail: `${run?.passedCount ?? 0}/${total} passed`,
      });
      const cost = withDb(dir, (storage) => new CostTracker(storage.db).current(r.workflowId!));
      record({
        suite: 'generation',
        metric: 'latency_ms',
        value: Date.now() - started,
        gate: 'none',
      });
      // Replay answers are free; their token counts would price as noise.
      if (MODE === 'live') {
        record({
          suite: 'generation',
          metric: 'cost_usd_cents',
          value: cost.usdCents,
          gate: 'none',
        });
      }
      withDb(dir, (storage) => {
        expect(new AuditLogger(storage.db).verifyChain().valid).toBe(true);
      });
    } finally {
      await app.stop();
      cleanup(dir);
    }
  });
});
