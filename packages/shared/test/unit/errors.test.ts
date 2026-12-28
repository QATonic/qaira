import { describe, expect, it } from 'vitest';
import {
  formatQairaError,
  GateError,
  isQairaShaped,
  LlmError,
  QairaError,
  SkillError,
  WorkflowError,
  XrayError,
} from '../../src/errors.js';

describe('QairaError + subclasses', () => {
  it('preserves code, message, optional fields, and Error-ness', () => {
    const err = new QairaError({
      code: 'qaira.test.thing',
      message: 'broken',
      detail: 'detail line',
      workflowId: 'wf-1',
      skillId: 'design.web',
      context: { attempt: 2 },
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(QairaError);
    expect(err.code).toBe('qaira.test.thing');
    expect(err.message).toBe('broken');
    expect(err.detail).toBe('detail line');
    expect(err.workflowId).toBe('wf-1');
    expect(err.skillId).toBe('design.web');
    expect(err.context).toEqual({ attempt: 2 });
    expect(err.name).toBe('QairaError');
  });

  it.each([
    ['WorkflowError', WorkflowError, 'WorkflowError'],
    ['SkillError', SkillError, 'SkillError'],
    ['GateError', GateError, 'GateError'],
    ['LlmError', LlmError, 'LlmError'],
    ['XrayError', XrayError, 'XrayError'],
  ])('%s subclass round-trips through instanceof and carries the right name', (_, Ctor, name) => {
    const err = new Ctor({ code: 'qaira.x.y', message: 'm' });
    expect(err).toBeInstanceOf(Ctor);
    expect(err).toBeInstanceOf(QairaError);
    expect(err.name).toBe(name);
  });

  it('leaves unset optional fields undefined', () => {
    const err = new QairaError({ code: 'qaira.x', message: 'm' });
    expect(err.detail).toBeUndefined();
    expect(err.workflowId).toBeUndefined();
    expect(err.skillId).toBeUndefined();
    expect(err.context).toBeUndefined();
  });
});

describe('isQairaShaped', () => {
  it('returns true for any object with string code+message', () => {
    expect(isQairaShaped({ code: 'qaira.x', message: 'm' })).toBe(true);
    expect(isQairaShaped(new QairaError({ code: 'a.b', message: 'm' }))).toBe(true);
    // Ad-hoc error class shape (mirrors PageCaptureError / McpError):
    class AdHocErr extends Error {
      readonly code = 'qaira.adhoc';
      constructor(message: string) {
        super(message);
      }
    }
    expect(isQairaShaped(new AdHocErr('x'))).toBe(true);
  });

  it('returns false for plain Error / non-string code / non-objects', () => {
    expect(isQairaShaped(new Error('plain'))).toBe(false);
    expect(isQairaShaped({ code: 1, message: 'm' })).toBe(false);
    expect(isQairaShaped({ code: 'x' })).toBe(false);
    expect(isQairaShaped(null)).toBe(false);
    expect(isQairaShaped(undefined)).toBe(false);
    expect(isQairaShaped('a string')).toBe(false);
    expect(isQairaShaped(42)).toBe(false);
  });
});

describe('formatQairaError — Qaira-shaped errors', () => {
  it('renders the canonical "✗ <code>: <message>" header', () => {
    const out = formatQairaError(
      new QairaError({ code: 'qaira.llm.rate_limited', message: 'slow down' }),
    );
    expect(out).toMatch(/^✗ qaira\.llm\.rate_limited: slow down/);
  });

  it('appends detail block when detail is set', () => {
    const out = formatQairaError(
      new QairaError({
        code: 'qaira.llm.rate_limited',
        message: 'slow down',
        detail: 'wait 30s\nthen retry',
      }),
    );
    expect(out).toContain('  wait 30s');
    expect(out).toContain('  then retry');
  });

  it('appends workflow + skill metadata when present', () => {
    const out = formatQairaError(
      new SkillError({
        code: 'qaira.skill.validation',
        message: 'output rejected',
        workflowId: '01JTZ',
        skillId: 'design.web',
      }),
    );
    expect(out).toContain('  workflow: 01JTZ');
    expect(out).toContain('  skill:    design.web');
  });

  it('appends "Re-run with --debug" hint by default', () => {
    const out = formatQairaError(new QairaError({ code: 'a.b', message: 'm' }));
    expect(out).toContain('Re-run with --debug for a stack trace.');
  });

  it('debug=true exposes stack + context + nested cause', () => {
    const cause = new Error('inner failure');
    const err = new QairaError({
      code: 'a.b',
      message: 'outer',
      cause,
      context: { attempt: 3, server: 'github' },
    });
    const out = formatQairaError(err, { debug: true });
    expect(out).toContain('Context:');
    expect(out).toContain('attempt: 3');
    expect(out).toContain('server: github');
    expect(out).toContain('Caused by:');
    // The cause's message bubbles through (rendered as the unknown
    // fallback since `Error` lacks a code).
    expect(out).toContain('inner failure');
  });

  it('debug=false omits stack + context blocks', () => {
    const err = new QairaError({
      code: 'a.b',
      message: 'outer',
      cause: new Error('inner'),
      context: { attempt: 3 },
    });
    const out = formatQairaError(err, { debug: false });
    expect(out).not.toContain('Context:');
    expect(out).not.toContain('Caused by:');
  });

  it('handles ad-hoc *Error classes that carry a code field (duck-typed shape)', () => {
    // Mirrors PageCaptureError / McpError / SnapshotCaptureError shape.
    class AdHocErr extends Error {
      readonly code: string;
      constructor(code: string, message: string) {
        super(message);
        this.code = code;
        this.name = 'AdHocErr';
      }
    }
    const out = formatQairaError(new AdHocErr('qaira.mcp.connection_failed', 'spawn ENOENT'));
    expect(out).toMatch(/^✗ qaira\.mcp\.connection_failed: spawn ENOENT/);
  });
});

describe('formatQairaError — unknown errors', () => {
  it('falls back to qaira.cli.crash for plain Error', () => {
    const out = formatQairaError(new Error('something exploded'));
    expect(out).toMatch(/^✗ qaira\.cli\.crash: something exploded/);
  });

  it('falls back for non-Error throwables (string)', () => {
    const out = formatQairaError('thrown string');
    expect(out).toMatch(/^✗ qaira\.cli\.crash: thrown string/);
  });

  it('debug=true on a plain Error includes its stack', () => {
    const err = new Error('boom');
    const out = formatQairaError(err, { debug: true });
    expect(out).toContain('boom');
    // Node always populates Error.stack; the formatter surfaces it.
    expect(out.split('\n').length).toBeGreaterThan(2);
  });
});

describe('formatQairaError — formatting hygiene', () => {
  it('every rendered block ends with a single trailing newline', () => {
    const out = formatQairaError(new QairaError({ code: 'a.b', message: 'm' }));
    expect(out.endsWith('\n')).toBe(true);
    expect(out.endsWith('\n\n')).toBe(false);
  });

  it('respects --no-color via the glyph option (e.g. ASCII "x" instead of ✗)', () => {
    const out = formatQairaError(new QairaError({ code: 'a.b', message: 'm' }), { glyph: 'x' });
    expect(out.startsWith('x a.b')).toBe(true);
    expect(out.includes('✗')).toBe(false);
  });
});
