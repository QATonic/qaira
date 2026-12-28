import { describe, expect, it } from 'vitest';
import { Gate, GateAction, GatePolicy, GateStatus, GateType } from '../../../src/schemas/gate.js';

describe('GateType', () => {
  it('accepts every gate type from DataSchemas §2.4', () => {
    const types = [
      'design_review',
      'writing_review',
      'execution_review',
      'healing_review',
      'visual_review',
      'defect_triage',
    ];
    for (const t of types) expect(GateType.parse(t)).toBe(t);
  });

  it('rejects unknown gate type', () => {
    expect(() => GateType.parse('rubber_stamp')).toThrow();
  });
});

describe('GateAction', () => {
  it('accepts every action', () => {
    for (const a of ['auto_approve', 'notify', 'review', 'deep_review', 'skip']) {
      expect(GateAction.parse(a)).toBe(a);
    }
  });
});

describe('GateStatus', () => {
  it('accepts each status', () => {
    for (const s of ['pending', 'approved', 'rejected', 'expired']) {
      expect(GateStatus.parse(s)).toBe(s);
    }
  });
});

describe('Gate', () => {
  const valid = {
    id: '01G',
    workflowId: '01W',
    skillId: 'design.web',
    gateType: 'design_review',
    riskLevel: 'HIGH',
    confidence: 0.71,
    requiredAction: 'review',
    status: 'pending',
    payload: { spec: { scenarios: 4 } },
    resolvedBy: null,
    resolutionReason: null,
    createdAt: '2026-05-02T12:00:00Z',
    resolvedAt: null,
  };

  it('parses a pending gate', () => {
    expect(Gate.parse(valid).status).toBe('pending');
  });

  it('parses a resolved gate', () => {
    const g = Gate.parse({
      ...valid,
      status: 'approved',
      resolvedBy: 'reviewer',
      resolutionReason: 'looks good',
      resolvedAt: '2026-05-02T12:01:00Z',
    });
    expect(g.resolvedBy).toBe('reviewer');
  });

  it('rejects confidence > 1', () => {
    expect(() => Gate.parse({ ...valid, confidence: 1.5 })).toThrow();
  });
});

describe('GatePolicy', () => {
  it('parses a per-mode × per-risk action matrix', () => {
    const policy = GatePolicy.parse({
      byMode: {
        LITE: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'review', CRITICAL: 'review' },
        FULL: {
          LOW: 'notify',
          MEDIUM: 'review',
          HIGH: 'review',
          CRITICAL: 'deep_review',
        },
        TRUST: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'skip', CRITICAL: 'review' },
      },
    });
    expect(policy.byMode.FULL?.CRITICAL).toBe('deep_review');
  });
});
