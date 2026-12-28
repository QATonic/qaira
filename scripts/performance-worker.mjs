#!/usr/bin/env node

import { fork } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { budgets, compilerWorkload, summarizeLatencySamples } from './lib/performance-policy.mjs';
import {
  AuditLogger,
  Orchestrator,
  Storage,
  VALIDATION_LIMITS,
} from '../packages/runtime/dist/index.js';
import {
  MockLlmClient,
  installPlaywrightTypeFixture,
} from '../packages/runtime/dist/test-helpers/index.js';

// Resolve the schema dependency from the workspace package that declares it.
// pnpm's strict layout does not expose runtime dependencies at the repo root.
const runtimeRequire = createRequire(new URL('../packages/runtime/package.json', import.meta.url));
const { z } = runtimeRequire('zod');

const mode = process.argv[2];
const SEED = 'qaira-perf-v1';

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Peak memory of the compiler process for this batch. Validation runs there, so this process's
 * own peak misses it; the same worker runs the same batch again and reports its peak.
 */
function compilerPeakRssMb(input) {
  const script = fileURLToPath(
    new URL('../packages/runtime/dist/validation/worker.js', import.meta.url),
  );
  return new Promise((resolve, reject) => {
    const worker = fork(script, [], {
      execArgv: [`--max-old-space-size=${VALIDATION_LIMITS.heapMb}`],
      serialization: 'advanced',
    });
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`compiler worker exited (${code}), no reply`)));
    worker.once('message', (reply) => {
      if (reply.ok && reply.report.status === 'passed') resolve(reply.peakRssKb / 1024);
      else reject(new Error(`compiler memory sample failed: ${JSON.stringify(reply)}`));
    });
    worker.send(input);
  });
}

function auditInput(index, workflowId = 'perf-audit-workflow') {
  return {
    workflowId,
    phase: 'EXECUTION',
    skillId: 'perf.seeded',
    event: 'tool.called',
    payload: { seed: SEED, index, operation: 'benchmark' },
    actor: 'system',
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index % 60)).toISOString(),
  };
}

function runAuditTrial(trial) {
  const workflowId = `perf-audit-workflow-${trial}`;
  const tempRoot = mkdtempSync(path.join(tmpdir(), `qaira-perf-audit-${trial}-`));
  const storage = Storage.open(path.join(tempRoot, 'audit.db'));
  const audit = new AuditLogger(storage.db);
  const storageSettings = {
    journalMode: String(storage.db.pragma('journal_mode', { simple: true })),
    synchronous: Number(storage.db.pragma('synchronous', { simple: true })),
    walAutoCheckpoint: Number(storage.db.pragma('wal_autocheckpoint', { simple: true })),
  };
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      workflowId,
      'benchmark',
      JSON.stringify({ seed: SEED }),
      'created',
      'LITE',
      'running',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );

  try {
    for (let index = 0; index < 50; index += 1) {
      audit.append(auditInput(index, workflowId));
    }

    const samplesMs = [];
    for (let index = 0; index < 1_000; index += 1) {
      const startedAt = performance.now();
      audit.append(auditInput(index + 50, workflowId));
      samplesMs.push(performance.now() - startedAt);
    }

    const verification = audit.verifyChain();
    if (!verification.valid || verification.totalChecked !== 1_050) {
      throw new Error(`audit benchmark produced an invalid chain: ${JSON.stringify(verification)}`);
    }

    return {
      ...summarizeLatencySamples(samplesMs, budgets.auditAppendP99Ms),
      storageSettings,
    };
  } finally {
    storage.close();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function runAuditBenchmark() {
  const trialResults = Array.from({ length: 3 }, (_, index) => runAuditTrial(index + 1));
  const trialP99Ms = trialResults.map((trial) => trial.p99Ms);
  return {
    seed: SEED,
    trials: trialP99Ms.length,
    warmupsPerTrial: 50,
    samplesPerTrial: 1_000,
    samples: trialP99Ms.length * 1_000,
    trialP99Ms,
    trialResults,
    p99Ms: median(trialP99Ms),
  };
}

function stubSkill(id, phase) {
  return {
    id,
    phase,
    description: `seeded performance skill ${id}`,
    modelTier: 2,
    inputSchema: z.unknown(),
    outputSchema: z.record(z.string(), z.unknown()),
    allowedTools: [],
    systemPrompt: () => 'seeded performance system prompt',
    userPrompt: () => 'seeded performance user prompt',
    confidenceFn: () => 0.9,
  };
}

function enqueueSubmit(llm, id, input) {
  llm.enqueue({ toolCalls: [{ id: `tool-${id}`, name: 'submit', input }] });
}

async function runWorkflowBenchmark() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-perf-generation-'));
  installPlaywrightTypeFixture(cwd);
  const storage = Storage.open(':memory:');
  const audit = new AuditLogger(storage.db);
  const llm = new MockLlmClient();
  const skills = {
    'requirements.intake': stubSkill('requirements.intake', 'REQUIREMENTS'),
    'risk.score': stubSkill('risk.score', 'REQUIREMENTS'),
    'design.web': stubSkill('design.web', 'DESIGN'),
    'design.api': stubSkill('design.api', 'DESIGN'),
    'design.visual': stubSkill('design.visual', 'DESIGN'),
    'write.web': stubSkill('write.web', 'WRITING'),
    'write.api': stubSkill('write.api', 'WRITING'),
  };

  const requirements = Array.from({ length: 30 }, (_, index) => ({
    id: `req-${index + 1}`,
    text: `Seeded requirement ${index + 1}`,
  }));
  const scenarios = Array.from({ length: 60 }, (_, index) => ({
    id: `scenario-${index + 1}`,
    name: `Seeded scenario ${index + 1}`,
    requirementId: `req-${(index % requirements.length) + 1}`,
  }));
  // Keep a representative payload while exercising the real no-emit compiler boundary.
  // This typed fixture is never executed and is not real-framework acceptance evidence.
  const generatedSpec =
    `// ${SEED}\nimport { test, expect } from '@playwright/test';\n` +
    scenarios
      .map(
        (scenario) =>
          `test('${scenario.id}', async ({ page }) => { await page.goto('/'); await expect(page.getByRole('button')).toBeVisible(); });\n`,
      )
      .join('') +
    '// seeded workflow behavior\n'.repeat(3_000);

  enqueueSubmit(llm, 'requirements', { requirements, detectedFeatureName: 'seeded-feature' });
  enqueueSubmit(llm, 'risk', { score: 'MEDIUM', factors: ['seeded-complexity'] });
  enqueueSubmit(llm, 'design', { designSpec: { feature: 'seeded-feature', scenarios } });
  enqueueSubmit(llm, 'write', {
    files: [{ kind: 'spec', path: 'tests/seeded.spec.ts', contents: generatedSpec }],
  });

  const orchestrator = new Orchestrator({ storage, auditLogger: audit, llm, skills });

  try {
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { cwd, testDir: 'tests', description: 'seeded representative web workflow' },
    });
    const verification = audit.verifyChain();
    if (result.finalState !== 'completed' || !verification.valid) {
      throw new Error(`workflow benchmark failed: ${JSON.stringify({ result, verification })}`);
    }
    const validationRow = storage.db
      .prepare(
        "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'generation.validated'",
      )
      .get(result.workflowId);
    const validation = validationRow ? JSON.parse(validationRow.payload_json).report : undefined;
    if (validation?.status !== 'passed' || validation.compiler?.performed !== true) {
      throw new Error('workflow benchmark did not perform successful compiler validation');
    }

    const memory = process.memoryUsage();
    const cliPeakRssMb = process.resourceUsage().maxRSS / 1024;
    const compilerPeak = await compilerPeakRssMb({
      cwd,
      testDir: 'tests',
      files: [{ kind: 'spec', path: 'tests/seeded.spec.ts', contents: generatedSpec }],
    });
    return {
      id: compilerWorkload.id,
      seed: SEED,
      validationProfile: validation.profile,
      compilerVersion: validation.compiler.version,
      sourceSha256: createHash('sha256').update(generatedSpec).digest('hex'),
      declarationsSha256: createHash('sha256')
        .update(readFileSync(path.join(cwd, 'node_modules', '@playwright', 'test', 'index.d.ts')))
        .digest('hex'),
      requirements: requirements.length,
      scenarios: scenarios.length,
      generatedBytes: Buffer.byteLength(generatedSpec),
      auditEntries: verification.totalChecked,
      rssMb: memory.rss / 1024 / 1024,
      cliPeakRssMb,
      compilerPeakRssMb: compilerPeak,
      // Both processes are alive during validation: the sum is the workflow's upper bound.
      peakRssMb: cliPeakRssMb + compilerPeak,
    };
  } finally {
    storage.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

let result;
if (mode === 'audit') result = runAuditBenchmark();
else if (mode === 'workflow') result = await runWorkflowBenchmark();
else throw new Error('usage: node scripts/performance-worker.mjs <audit|workflow>');

process.stdout.write(`${JSON.stringify(result)}\n`);
