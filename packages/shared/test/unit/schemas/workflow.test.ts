import { describe, expect, it } from 'vitest';
import {
  Mode,
  Phase,
  Priority,
  RiskLevel,
  Workflow,
  WorkflowState,
  WorkflowStatus,
} from '../../../src/schemas/workflow.js';

describe('Mode', () => {
  it.each(['LITE', 'FULL', 'TRUST'] as const)('accepts %s', (value) => {
    expect(Mode.parse(value)).toBe(value);
  });

  it('rejects unknown mode', () => {
    expect(() => Mode.parse('FAST')).toThrow();
  });
});

describe('Phase', () => {
  it('accepts every documented phase', () => {
    const phases = [
      'ORCHESTRATION',
      'REQUIREMENTS',
      'ARCHITECTURE',
      'DESIGN',
      'WRITING',
      'PREPARATION',
      'EXECUTION',
      'CICD',
      'LEARNING',
      'SPECIALIZED',
      'REPORTING',
    ];
    for (const p of phases) expect(Phase.parse(p)).toBe(p);
  });

  it('rejects unknown phase', () => {
    expect(() => Phase.parse('UNKNOWN')).toThrow();
  });
});

describe('WorkflowState', () => {
  it('accepts every canonical state from DataSchemas §2.1', () => {
    const states = [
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
      'healing',
      'defect_triage',
      'completed',
      'failed',
      'cancelled',
    ];
    for (const s of states) expect(WorkflowState.parse(s)).toBe(s);
  });

  it('rejects pre-edit legacy state names', () => {
    expect(() => WorkflowState.parse('done')).toThrow();
    expect(() => WorkflowState.parse('classify')).toThrow();
    expect(() => WorkflowState.parse('defect_creation')).toThrow();
  });
});

describe('WorkflowStatus', () => {
  it('accepts every status', () => {
    for (const s of ['running', 'blocked', 'succeeded', 'failed', 'cancelled']) {
      expect(WorkflowStatus.parse(s)).toBe(s);
    }
  });

  it('rejects unknown status', () => {
    expect(() => WorkflowStatus.parse('paused')).toThrow();
  });
});

describe('RiskLevel', () => {
  it('accepts each level', () => {
    for (const l of ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']) {
      expect(RiskLevel.parse(l)).toBe(l);
    }
  });

  it('rejects lowercase variant', () => {
    expect(() => RiskLevel.parse('low')).toThrow();
  });
});

describe('Priority', () => {
  it('accepts P0..P3', () => {
    for (const p of ['P0', 'P1', 'P2', 'P3']) {
      expect(Priority.parse(p)).toBe(p);
    }
  });

  it('rejects P4', () => {
    expect(() => Priority.parse('P4')).toThrow();
  });
});

describe('Workflow', () => {
  const validWorkflow = {
    id: '01ABCDEFGHIJKLMNOPQRSTUVWX',
    command: 'test',
    args: { description: 'user signs up' },
    state: 'design',
    mode: 'LITE',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 100, usdCents: 1 },
    createdAt: '2026-05-02T12:00:00Z',
    updatedAt: '2026-05-02T12:00:01Z',
    finishedAt: null,
  };

  it('accepts a fully-formed workflow', () => {
    const parsed = Workflow.parse(validWorkflow);
    expect(parsed.id).toBe(validWorkflow.id);
    expect(parsed.cost.tokens).toBe(100);
  });

  it('accepts blockedReason and finishedAt as strings', () => {
    expect(
      Workflow.parse({
        ...validWorkflow,
        blockedReason: 'awaiting_gate',
        finishedAt: '2026-05-02T12:01:00Z',
      }).blockedReason,
    ).toBe('awaiting_gate');
  });

  it('rejects negative cost.tokens', () => {
    expect(() => Workflow.parse({ ...validWorkflow, cost: { tokens: -1, usdCents: 0 } })).toThrow();
  });

  it('rejects unknown state', () => {
    expect(() => Workflow.parse({ ...validWorkflow, state: 'done' })).toThrow();
  });

  it('rejects missing required field', () => {
    const { id: _id, ...withoutId } = validWorkflow;
    expect(() => Workflow.parse(withoutId)).toThrow();
  });
});
