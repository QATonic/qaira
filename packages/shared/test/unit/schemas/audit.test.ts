import { describe, expect, it } from 'vitest';
import {
  Actor,
  AuditEntry,
  AuditEvent,
  GENESIS_HASH,
  ModelCall,
} from '../../../src/schemas/audit.js';

describe('Actor', () => {
  it.each(['agent', 'human', 'system'] as const)('accepts %s', (a) => {
    expect(Actor.parse(a)).toBe(a);
  });

  it('rejects unknown actor', () => {
    expect(() => Actor.parse('bot')).toThrow();
  });
});

describe('GENESIS_HASH', () => {
  it('is 64 zero hex characters', () => {
    expect(GENESIS_HASH).toBe('0'.repeat(64));
    expect(GENESIS_HASH).toHaveLength(64);
  });
});

describe('ModelCall', () => {
  const valid = {
    model: 'claude-sonnet-4-7',
    inputTokens: 100,
    outputTokens: 50,
    latencyMs: 1200,
    costUsdCents: 1,
  };

  it('accepts minimal model call (defaults retries=0)', () => {
    const parsed = ModelCall.parse(valid);
    expect(parsed.retries).toBe(0);
    expect(parsed.cacheReadTokens).toBeUndefined();
  });

  it('accepts all optional cache fields', () => {
    const parsed = ModelCall.parse({
      ...valid,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
      retries: 2,
    });
    expect(parsed.cacheReadTokens).toBe(10);
    expect(parsed.retries).toBe(2);
  });

  it('rejects negative tokens', () => {
    expect(() => ModelCall.parse({ ...valid, inputTokens: -1 })).toThrow();
  });

  it('rejects non-integer latency', () => {
    expect(() => ModelCall.parse({ ...valid, latencyMs: 1.5 })).toThrow();
  });
});

describe('AuditEvent', () => {
  it('covers workflow lifecycle events', () => {
    for (const e of [
      'workflow.created',
      'workflow.state_changed',
      'workflow.completed',
      'workflow.failed',
      'workflow.cancelled',
    ]) {
      expect(AuditEvent.parse(e)).toBe(e);
    }
  });

  it('covers gate events including new gate.evaluated', () => {
    for (const e of [
      'gate.evaluated',
      'gate.passed',
      'gate.blocked',
      'gate.approved',
      'gate.rejected',
      'gate.expired',
    ]) {
      expect(AuditEvent.parse(e)).toBe(e);
    }
  });

  it('rejects unknown event', () => {
    expect(() => AuditEvent.parse('skill.loaded')).toThrow();
  });
});

describe('AuditEntry', () => {
  const valid = {
    id: '01ABCDEFGHIJKLMNOPQRSTUVWX',
    workflowId: '01WORKFLOWWORKFLOWWORKFLOW',
    phase: 'DESIGN',
    skillId: 'design.web',
    event: 'skill.invoked',
    payload: { foo: 'bar' },
    modelCall: null,
    prevHash: GENESIS_HASH,
    hash: 'a'.repeat(64),
    timestamp: '2026-05-02T12:00:00Z',
    actor: 'agent',
    actorId: null,
  };

  it('accepts a valid entry with null modelCall', () => {
    const parsed = AuditEntry.parse(valid);
    expect(parsed.skillId).toBe('design.web');
    expect(parsed.modelCall).toBeNull();
  });

  it('accepts a system event with null skillId', () => {
    const parsed = AuditEntry.parse({
      ...valid,
      skillId: null,
      event: 'system.config_changed',
    });
    expect(parsed.skillId).toBeNull();
  });

  it('rejects entry without prevHash', () => {
    const { prevHash: _ph, ...rest } = valid;
    expect(() => AuditEntry.parse(rest)).toThrow();
  });
});
