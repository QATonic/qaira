import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import { Storage } from '../../../src/storage/db.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

let storage: Storage;
let cwd: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-resume-opts-'));
});
afterEach(() => {
  storage.close();
  rmSync(cwd, { recursive: true, force: true });
});

function seedWorkflow(state: string, args: Record<string, unknown>): string {
  const id = ulid();
  new WorkflowsRepository(storage.db).create({
    id,
    command: 'test',
    args,
    state: state as never,
    mode: 'LITE',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-10-17T00:00:00Z',
    updatedAt: '2026-10-17T00:00:00Z',
    finishedAt: null,
  });
  return id;
}

function orchestrator(run = vi.fn()): Orchestrator {
  return new Orchestrator({
    storage,
    auditLogger: new AuditLogger(storage.db),
    llm: new MockLlmClient(),
    skills: {},
    executionAdapter: { run } as never,
    // No generated files in these tests; generation checks are not the subject.
    prepareGeneratedTests: async () => {},
    costCap: null,
  });
}

// OpenAI live run (O17): after Ctrl+C the workflow kept its lease for five
// minutes while the message said "retry in a minute".
describe('resumeWorkflow — a workflow another process holds', () => {
  it('says when the lease expires', async () => {
    const id = seedWorkflow('ready_to_run', {});
    const expires = new Date(Date.now() + 4 * 60_000).toISOString();
    new WorkflowsRepository(storage.db).acquireLease(
      id,
      'other',
      new Date().toISOString(),
      expires,
    );
    await expect(orchestrator().resumeWorkflow(id)).rejects.toMatchObject({
      code: 'qaira.orchestrator.already_running',
      message: expect.stringContaining(expires),
    });
    await expect(orchestrator().resumeWorkflow(id)).rejects.not.toMatchObject({
      message: expect.stringContaining('in a minute'),
    });
  });
});

// OpenAI live run (O17): `qaira test --workflow <id> --run` dropped --run.
describe('resumeWorkflow — argument overrides', () => {
  it('applies overrides such as run: true to the resumed run', async () => {
    const id = seedWorkflow('ready_to_run', { cwd });
    const result = await orchestrator().resumeWorkflow(id, { argOverrides: { run: true } });
    // It entered the running state (which then finds no generated specs here).
    expect(result.blockedReason ?? '').toMatch(/no runnable spec files/);
  });

  it('keeps the stored arguments without overrides', async () => {
    const id = seedWorkflow('ready_to_run', { cwd });
    const run = vi.fn();
    const result = await orchestrator(run).resumeWorkflow(id);
    expect(run).not.toHaveBeenCalled();
    expect(result.blockedReason ?? '').toBe('');
    expect(result.status).toBe('succeeded');
  });
});
