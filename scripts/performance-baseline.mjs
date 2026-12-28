#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  aggregateWorkflows,
  assessPerformance,
  auditFailed,
  auditMaxAttempts,
  chooseAuditAttempt,
  budgets,
  compilerWorkload,
  emptyCompilerBaselines,
  registerCompilerBaseline,
  round,
  seed,
} from './lib/performance-policy.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
const worker = path.join(scriptDir, 'performance-worker.mjs');
const baselinePath = path.join(repoRoot, 'test', 'perf', 'baseline.json');
const compilerBaselinePath = path.join(repoRoot, 'test', 'perf', 'compiler-baseline-v1.json');
const updateBaseline = process.argv.includes('--update-baseline');
const jsonOnly = process.argv.includes('--json');
const sampleCount = 7;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measureNode(args, firstStdout) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    let firstStdoutAt;
    let stderr = '';
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: '1' },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.once('data', () => {
      firstStdoutAt = performance.now();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(`node ${args.join(' ')} exited ${code}: ${stderr.trim()}`));
        return;
      }
      if (firstStdout && firstStdoutAt === undefined) {
        reject(new Error(`node ${args.join(' ')} exited without writing stdout`));
        return;
      }
      resolve((firstStdout ? firstStdoutAt : performance.now()) - startedAt);
    });
  });
}

async function measureStartup() {
  await measureNode(['-e', 'process.exit(0)'], false);
  await measureNode([cliBin, '--help'], true);

  const nodeSamplesMs = [];
  const cliSamplesMs = [];
  for (let index = 0; index < sampleCount; index += 1) {
    nodeSamplesMs.push(await measureNode(['-e', 'process.exit(0)'], false));
    cliSamplesMs.push(await measureNode([cliBin, '--help'], true));
  }

  const nodeMedianMs = median(nodeSamplesMs);
  const cliMedianMs = median(cliSamplesMs);
  return {
    samples: sampleCount,
    nodeMedianMs,
    cliMedianMs,
    attributableMs: Math.max(0, cliMedianMs - nodeMedianMs),
  };
}

function runWorker(mode) {
  const result = spawnSync(process.execPath, [worker, mode], {
    cwd: repoRoot,
    env: { ...process.env, NO_COLOR: '1' },
    encoding: 'utf8',
    shell: false,
  });
  if (result.status !== 0) {
    throw new Error(`${mode} benchmark failed: ${(result.stderr ?? '').trim()}`);
  }
  return JSON.parse((result.stdout ?? '').trim());
}

function readBaselines() {
  if (!existsSync(baselinePath)) return { version: 1, seed, entries: {} };
  return JSON.parse(readFileSync(baselinePath, 'utf8'));
}

function baselineKey() {
  const nodeMajor = process.versions.node.split('.')[0];
  return `${platform()}-${arch()}-node${nodeMajor}`;
}

function printHuman(summary) {
  const synchronousNames = { 0: 'OFF', 1: 'NORMAL', 2: 'FULL', 3: 'EXTRA' };
  const auditSettings = summary.audit.trialResults[0].storageSettings;
  process.stdout.write(`Qaira seeded performance gate (${summary.key}, seed ${seed})\n`);
  process.stdout.write(
    `  CLI cold start: ${round(summary.metrics.cliAttributableMs)} ms attributable ` +
      `(${round(summary.startup.cliMedianMs)} ms CLI - ${round(summary.startup.nodeMedianMs)} ms Node; budget < ${budgets.cliAttributableMs} ms)\n`,
  );
  process.stdout.write(
    `  Audit append:   ${round(summary.metrics.auditAppendP99Ms)} ms p99 ` +
      `(${summary.audit.samples} samples; budget < ${budgets.auditAppendP99Ms} ms)\n`,
  );
  process.stdout.write(
    `  Audit trials:   p99 ${summary.audit.trialResults
      .map((trial) => round(trial.p99Ms))
      .join('/')} ms; max ${summary.audit.trialResults
      .map((trial) => round(trial.maxMs))
      .join('/')} ms; >= budget ${summary.audit.trialResults
      .map((trial) => trial.overBudgetCount)
      .join('/')} samples\n`,
  );
  if (summary.audit.attemptP99Ms.length > 1) {
    process.stdout.write(
      `  Audit attempts: p99 ${summary.audit.attemptP99Ms.map(round).join(' then ')} ms ` +
        `(a missed attempt is re-run once; the fastest is scored)\n`,
    );
  }
  process.stdout.write(
    `  Audit storage:  journal=${auditSettings.journalMode}; ` +
      `synchronous=${synchronousNames[auditSettings.synchronous] ?? 'UNKNOWN'} ` +
      `(${auditSettings.synchronous}); wal_autocheckpoint=${auditSettings.walAutoCheckpoint}\n`,
  );
  process.stdout.write(
    `  Workflow memory: ${round(summary.metrics.workflowPeakRssMb)} MB peak RSS ` +
      `(${summary.workflow.requirements} requirements, ${summary.workflow.scenarios} scenarios, ` +
      `${summary.workflow.generatedBytes} generated bytes; max of ${summary.workflow.samples} processes; ` +
      `${summary.workflow.id}; budget < ${budgets.workflowPeakRssMb} MB)\n`,
  );
  if (summary.missingBaselines.length > 0) {
    process.stdout.write(
      `  Note: absolute-only checks for ${summary.key}: ${summary.missingBaselines.join(', ')}.\n`,
    );
  }
  for (const warning of summary.warnings) process.stdout.write(`  WARN: ${warning}\n`);
  for (const failure of summary.failures) process.stdout.write(`  FAIL: ${failure}\n`);
  if (summary.updatedBaseline)
    process.stdout.write(`  Registered ${compilerBaselinePath}; historical baselines unchanged.\n`);
  process.stdout.write(summary.failures.length === 0 ? 'PASS\n' : 'FAIL\n');
}

async function main() {
  if (!existsSync(cliBin)) throw new Error('CLI dist is missing; run `pnpm build` first');

  const startup = await measureStartup();
  const auditAttempts = [runWorker('audit')];
  const workflow = aggregateWorkflows(
    Array.from({ length: compilerWorkload.samples }, () => runWorker('workflow')),
  );
  const key = baselineKey();
  const baselines = readBaselines();
  const compilerBaselines = existsSync(compilerBaselinePath)
    ? JSON.parse(readFileSync(compilerBaselinePath, 'utf8'))
    : emptyCompilerBaselines();
  let audit = chooseAuditAttempt(auditAttempts);
  const metrics = {
    cliAttributableMs: startup.attributableMs,
    auditAppendP99Ms: audit.p99Ms,
    workflowPeakRssMb: workflow.peakRssMb,
  };
  const input = { legacy: baselines, compiler: compilerBaselines, key, metrics, workflow };
  let assessment = assessPerformance(input);
  // A missed audit attempt is re-run once: see chooseAuditAttempt.
  while (auditFailed(assessment) && auditAttempts.length < auditMaxAttempts) {
    auditAttempts.push(runWorker('audit'));
    audit = chooseAuditAttempt(auditAttempts);
    metrics.auditAppendP99Ms = audit.p99Ms;
    assessment = assessPerformance(input);
  }
  const { failures } = assessment;

  let updatedBaseline = false;
  if (updateBaseline && failures.length === 0) {
    const updated = registerCompilerBaseline(input, {
      recordedAt: new Date().toISOString(),
      nodeVersion: process.versions.node,
      platform: platform(),
      arch: arch(),
    });
    writeFileSync(compilerBaselinePath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    updatedBaseline = true;
  }

  const summary = {
    key,
    seed,
    budgets,
    metrics,
    startup,
    audit,
    workflow,
    hasStoredBaseline: assessment.missingBaselines.length === 0,
    ...assessment,
    updatedBaseline,
  };

  if (jsonOnly) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else printHuman(summary);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(
    `performance gate failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
