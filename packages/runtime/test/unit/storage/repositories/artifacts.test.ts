import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import type { Artifact, Workflow } from '@qaira/shared';
import { Storage } from '../../../../src/storage/db.js';
import { ArtifactsRepository } from '../../../../src/storage/repositories/artifacts.js';
import { WorkflowsRepository } from '../../../../src/storage/repositories/workflows.js';

let s: Storage;
let workflows: WorkflowsRepository;
let repo: ArtifactsRepository;

beforeEach(() => {
  s = Storage.open(':memory:');
  workflows = new WorkflowsRepository(s.db);
  repo = new ArtifactsRepository(s.db);
});

afterEach(() => {
  s.close();
});

function makeWorkflow(): Workflow {
  return {
    id: ulid(),
    command: 'test',
    args: {},
    state: 'design',
    mode: 'LITE',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-05-02T00:00:00Z',
    updatedAt: '2026-05-02T00:00:00Z',
    finishedAt: null,
  };
}

function makeArtifact(workflowId: string, overrides: Partial<Artifact> = {}): Artifact {
  return {
    id: ulid(),
    workflowId,
    skillId: 'design.web',
    type: 'DesignSpec',
    path: '.qaira/specs/wf/DesignSpec.json',
    contentHash: 'a'.repeat(64),
    confidence: 0.85,
    createdAt: '2026-05-02T00:00:00Z',
    ...overrides,
  };
}

describe('ArtifactsRepository', () => {
  it('create + findById round-trip', () => {
    const w = makeWorkflow();
    workflows.create(w);
    const a = makeArtifact(w.id);
    repo.create(a);
    expect(repo.findById(a.id)).toEqual(a);
  });

  it('listByWorkflow filters by type when supplied', () => {
    const w = makeWorkflow();
    workflows.create(w);
    repo.create(makeArtifact(w.id, { id: ulid(), type: 'DesignSpec' }));
    repo.create(makeArtifact(w.id, { id: ulid(), type: 'GeneratedTestFile' }));
    repo.create(makeArtifact(w.id, { id: ulid(), type: 'GeneratedTestFile' }));

    expect(repo.listByWorkflow(w.id)).toHaveLength(3);
    expect(repo.listByWorkflow(w.id, 'GeneratedTestFile')).toHaveLength(2);
    expect(repo.listByWorkflow(w.id, 'DesignSpec')).toHaveLength(1);
  });

  it('rejects confidence > 1 via Zod', () => {
    const w = makeWorkflow();
    workflows.create(w);
    expect(() => repo.create(makeArtifact(w.id, { confidence: 1.1 }))).toThrow();
  });

  it('foreign key violation when workflow does not exist', () => {
    expect(() => repo.create(makeArtifact('nonexistent-workflow'))).toThrow();
  });
});
