/**
 * Integration: several processes append to one audit log at once — `qaira run` beside an agent
 * session is the everyday case. node:sqlite is synchronous, so only separate processes can
 * interleave inside an append; this spawns them against the built runtime (dist/index.js,
 * produced by `pnpm build`, which CI runs before tests).
 *
 * Before the fix, two writers lost most appends to "database is locked" (no busy timeout) and
 * the survivors forked the chain (head read outside the transaction), so `verifyChain` failed
 * on an honest database.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type Workflow } from '@qaira/shared';
import { AuditLogger } from '../../src/audit/audit-logger.js';
import { Storage } from '../../src/storage/db.js';
import { WorkflowsRepository } from '../../src/storage/repositories/workflows.js';

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/index.js');
const WRITERS = 3;
const APPENDS_EACH = 150;

// Each child opens its own connection and appends as fast as it can.
const writerScript = `
const [, dbPath, workflowId, who, n, distUrl] = process.argv;
const { Storage, AuditLogger } = await import(distUrl);
const storage = Storage.open(dbPath);
const logger = new AuditLogger(storage.db, { auditKey: null });
let failed = 0;
for (let i = 0; i < Number(n); i += 1) {
  try {
    logger.append({ workflowId, phase: 'ORCHESTRATION', skillId: null,
      event: 'workflow.created', payload: { who, i }, actor: 'system' });
  } catch (error) {
    failed += 1;
    if (failed === 1) process.stderr.write(String(error) + '\\n');
  }
}
storage.close();
process.exit(failed === 0 ? 0 : 1);
`;

function runWriter(dbPath: string, workflowId: string, who: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        writerScript,
        dbPath,
        workflowId,
        who,
        String(APPENDS_EACH),
        pathToFileURL(dist).href,
      ],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    child.on('error', reject);
    child.on('exit', resolve);
  });
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'qaira-audit-concurrency-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('integration: concurrent audit writers', () => {
  it('keeps every append and a valid chain when processes write at once', async () => {
    expect(existsSync(dist)).toBe(true);
    const dbPath = path.join(dir, 'workflows.db');
    const workflowId = ulid();
    const now = new Date().toISOString();
    const workflow: Workflow = {
      id: workflowId,
      command: 'run',
      args: {},
      state: 'running',
      mode: 'TRUST',
      status: 'running',
      blockedReason: null,
      cost: { tokens: 0, usdCents: 0 },
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    const seed = Storage.open(dbPath);
    new WorkflowsRepository(seed.db).create(workflow);
    seed.close();

    const exits = await Promise.all(
      Array.from({ length: WRITERS }, (_, i) => runWriter(dbPath, workflowId, `w${i}`)),
    );
    expect(exits).toEqual(Array(WRITERS).fill(0));

    const storage = Storage.open(dbPath);
    try {
      const logger = new AuditLogger(storage.db, { auditKey: null });
      expect(logger.count()).toBe(WRITERS * APPENDS_EACH);
      expect(logger.verifyChain()).toMatchObject({
        valid: true,
        totalChecked: WRITERS * APPENDS_EACH,
      });
    } finally {
      storage.close();
    }
  }, 60_000);
});
