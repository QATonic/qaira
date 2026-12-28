import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type WorkflowState, ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import type { PlaywrightSubprocessAdapter } from '../../../src/execution/playwright-adapter.js';
import {
  Orchestrator,
  type OrchestratorFaultCheckpoint,
} from '../../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/index.js';
import type { Skill } from '../../../src/skills/types.js';
import { Storage } from '../../../src/storage/db.js';
import { RunsRepository } from '../../../src/storage/repositories/runs.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

function stubSkill(id: string, phase: Skill<unknown, unknown>['phase']): Skill<unknown, unknown> {
  return {
    id,
    phase,
    description: `fault-injection stub for ${id}`,
    modelTier: 2,
    inputSchema: z.unknown() as unknown as Skill<unknown, unknown>['inputSchema'],
    outputSchema: z.record(z.string(), z.unknown()) as unknown as Skill<
      unknown,
      unknown
    >['outputSchema'],
    allowedTools: [],
    systemPrompt: () => 'stub system',
    userPrompt: () => 'stub user',
    confidenceFn: () => 0.9,
  };
}

const SKILLS: SkillRegistry = {
  'requirements.intake': stubSkill('requirements.intake', 'REQUIREMENTS'),
  'risk.score': stubSkill('risk.score', 'REQUIREMENTS'),
  'design.web': stubSkill('design.web', 'DESIGN'),
  'write.web': stubSkill('write.web', 'WRITING'),
};

function enqueueHappyPath(llm: MockLlmClient): void {
  for (const output of [
    {
      requirements: [{ id: 'r1', text: 'login works' }],
      detectedFeatureName: 'login',
    },
    { score: 'LOW', overallLevel: 'LOW', factors: [] },
    {
      designSpec: { feature: 'login', scenarios: [{ id: 's1', name: 'happy' }] },
      selfReportedConfidence: 0.9,
    },
    {
      files: [{ kind: 'spec', path: 'tests/login.spec.ts', contents: '// stub' }],
      selfReportedConfidence: 0.9,
    },
  ]) {
    llm.enqueue({ toolCalls: [{ id: ulid(), name: 'submit', input: output }] });
  }
}

const STRAIGHT_THROUGH_STATES = [
  'created',
  'requirements_intake',
  'risk_scoring',
  'design',
  'design_gate',
  'writing',
  'writing_gate',
  'ready_to_run',
  'running',
  'classifying',
] as const satisfies readonly WorkflowState[];

let storage: Storage;
let auditLogger: AuditLogger;
let llm: MockLlmClient;

beforeEach(() => {
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  llm = new MockLlmClient();
});

afterEach(() => {
  storage.close();
});

describe('orchestrator non-terminal fault injection', () => {
  it.each(STRAIGHT_THROUGH_STATES)(
    'resumes safely after an interruption following the %s handler',
    async (faultState) => {
      enqueueHappyPath(llm);
      let executionCalls = 0;
      const executionAdapter = {
        run: async (options: { workflowId: string }) => {
          executionCalls += 1;
          const now = new Date().toISOString();
          const runRow = new RunsRepository(storage.db).create({
            id: ulid(),
            workflowId: options.workflowId,
            testPattern: null,
            status: 'passed',
            passedCount: 1,
            failedCount: 0,
            flakyCount: 0,
            skippedCount: 0,
            durationMs: 25,
            artifactsPath: null,
            startedAt: now,
            finishedAt: now,
          });
          return { runRow, testResults: [], artifactsPath: null, report: {} };
        },
      } as unknown as PlaywrightSubprocessAdapter;
      let interruptedWorkflowId = '';
      let armed = true;
      const faultInjector = (checkpoint: OrchestratorFaultCheckpoint): void => {
        if (armed && checkpoint.state === faultState) {
          armed = false;
          interruptedWorkflowId = checkpoint.workflowId;
          throw new Error(`injected interruption after ${faultState}`);
        }
      };
      const orchestrator = new Orchestrator({
        prepareGeneratedTests: async () => {},
        checkGeneratedTests: async () => null,
        storage,
        auditLogger,
        llm,
        skills: SKILLS,
        executionAdapter,
        costCap: null,
        faultInjector,
      });

      await expect(
        orchestrator.startWorkflow({
          command: 'test',
          mode: 'LITE',
          args: { description: 'login works', run: true },
        }),
      ).rejects.toThrow(`injected interruption after ${faultState}`);
      expect(interruptedWorkflowId).not.toBe('');
      expect(
        storage.db.prepare('SELECT state FROM workflows WHERE id = ?').get(interruptedWorkflowId),
      ).toEqual({ state: faultState });

      const recovered = await orchestrator.resumeWorkflow(interruptedWorkflowId);

      expect(recovered).toMatchObject({
        workflowId: interruptedWorkflowId,
        finalState: 'completed',
        status: 'succeeded',
        reachedTerminal: true,
      });
      expect(llm.callCount()).toBe(4);
      expect(executionCalls).toBe(1);
      expect(
        storage.db
          .prepare('SELECT COUNT(*) AS count FROM runs WHERE workflow_id = ?')
          .get(interruptedWorkflowId),
      ).toEqual({ count: 1 });
      expect(auditLogger.verifyChain({ workflowId: interruptedWorkflowId }).valid).toBe(true);
    },
  );

  it.each(['healing', 'defect_triage'] as const)(
    'resumes safely after an interruption following the %s no-op handler',
    async (faultState) => {
      const workflowId = ulid();
      const now = new Date().toISOString();
      storage.db
        .prepare(
          `INSERT INTO workflows
            (id, command, args_json, state, mode, status, created_at, updated_at)
           VALUES (?, 'run', '{}', ?, 'LITE', 'running', ?, ?)`,
        )
        .run(workflowId, faultState, now, now);
      auditLogger.append({
        workflowId,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: 'workflow.created',
        payload: { command: 'run', mode: 'LITE' },
        actor: 'system',
      });
      let armed = true;
      const orchestrator = new Orchestrator({
        prepareGeneratedTests: async () => {},
        checkGeneratedTests: async () => null,
        storage,
        auditLogger,
        llm,
        skills: SKILLS,
        costCap: null,
        faultInjector: (checkpoint) => {
          if (armed && checkpoint.state === faultState) {
            armed = false;
            throw new Error(`injected interruption after ${faultState}`);
          }
        },
      });

      await expect(orchestrator.resumeWorkflow(workflowId)).rejects.toThrow(
        `injected interruption after ${faultState}`,
      );
      expect(
        storage.db.prepare('SELECT state FROM workflows WHERE id = ?').get(workflowId),
      ).toEqual({ state: faultState });

      const recovered = await orchestrator.resumeWorkflow(workflowId);

      expect(recovered).toMatchObject({ finalState: 'completed', status: 'succeeded' });
      expect(llm.callCount()).toBe(0);
      expect(auditLogger.verifyChain({ workflowId }).valid).toBe(true);
    },
  );
});
