import { describe, expect, it } from 'vitest';
import { ExitCode } from '../../src/exit-codes.js';
import {
  CLI_PROTOCOL_SCHEMA_VERSION,
  createCliResultEnvelope,
  errorCategoryForExitCode,
  isCliProtocolRecord,
  serializeCliOutput,
  statusForExitCode,
} from '../../src/protocol.js';

describe('CLI protocol v1', () => {
  it('serializes a successful command as one deterministic JSON object', () => {
    expect(
      serializeCliOutput(
        'history',
        { exitCode: ExitCode.SUCCESS, workflows: [{ id: '01ABC', status: 'succeeded' }] },
        'json',
      ),
    ).toBe(
      '{"schemaVersion":"1.1.0","kind":"result","command":"history","status":"ok","exitCode":0,"data":{"workflows":[{"id":"01ABC","status":"succeeded"}]}}\n',
    );
  });

  it('serializes stable JSONL events followed by one terminal result', () => {
    const output = serializeCliOutput(
      'test',
      {
        exitCode: ExitCode.SUCCESS,
        workflowId: '01ABC',
        events: [{ type: 'phase.started' }, { type: 'phase.completed' }],
      },
      'jsonl',
    );
    expect(output.split('\n').filter(Boolean)).toEqual([
      '{"schemaVersion":"1.1.0","kind":"event","command":"test","sequence":0,"event":{"type":"phase.started"}}',
      '{"schemaVersion":"1.1.0","kind":"event","command":"test","sequence":1,"event":{"type":"phase.completed"}}',
      '{"schemaVersion":"1.1.0","kind":"result","command":"test","status":"ok","exitCode":0,"data":{"workflowId":"01ABC"}}',
    ]);
  });

  it('uses the closed exit-code taxonomy for machine errors', () => {
    expect(
      createCliResultEnvelope('evidence.verify', {
        exitCode: ExitCode.USER_ERROR,
        error: { code: 'qaira.evidence.signature_invalid', message: 'Signature mismatch.' },
      }),
    ).toEqual({
      schemaVersion: CLI_PROTOCOL_SCHEMA_VERSION,
      kind: 'error',
      command: 'evidence.verify',
      status: 'error',
      exitCode: ExitCode.USER_ERROR,
      data: {},
      error: {
        code: 'qaira.evidence.signature_invalid',
        message: 'Signature mismatch.',
        category: 'user',
      },
    });
  });

  it('maps every public exit code to a stable status and category', () => {
    expect([
      statusForExitCode(ExitCode.SUCCESS),
      statusForExitCode(ExitCode.GATE_BLOCKED),
      statusForExitCode(ExitCode.TOOL_ERROR),
      statusForExitCode(ExitCode.PASS_WITH_NETWORK_DIVERGENCE),
      statusForExitCode(ExitCode.TESTS_FAILED),
      statusForExitCode(ExitCode.CANCELLED),
    ]).toEqual(['ok', 'blocked', 'error', 'network_divergence', 'error', 'cancelled']);
    expect([
      errorCategoryForExitCode(ExitCode.USER_ERROR),
      errorCategoryForExitCode(ExitCode.GATE_BLOCKED),
      errorCategoryForExitCode(ExitCode.TOOL_ERROR),
      errorCategoryForExitCode(ExitCode.LLM_ERROR),
      errorCategoryForExitCode(ExitCode.INTERNAL),
      errorCategoryForExitCode(ExitCode.PASS_WITH_NETWORK_DIVERGENCE),
      errorCategoryForExitCode(ExitCode.TESTS_FAILED),
      errorCategoryForExitCode(ExitCode.CANCELLED),
    ]).toEqual([
      'user',
      'gate',
      'tool',
      'llm',
      'internal',
      'network_divergence',
      'test_failure',
      'cancelled',
    ]);
  });

  it('reports failing tests as exit 7, apart from user errors', () => {
    const envelope = createCliResultEnvelope('run', {
      exitCode: ExitCode.TESTS_FAILED,
      error: { code: 'qaira.run.tests_failed', message: '2 test(s) failed.' },
    });
    expect(envelope).toMatchObject({
      kind: 'error',
      status: 'error',
      exitCode: 7,
      error: { code: 'qaira.run.tests_failed', category: 'test_failure' },
    });
    expect(isCliProtocolRecord(envelope)).toBe(true);
    // a11y and snapshot check report findings without an error object.
    const findings = createCliResultEnvelope('a11y', { exitCode: ExitCode.TESTS_FAILED });
    expect(findings).toMatchObject({ kind: 'result', status: 'error', exitCode: 7 });
    expect(isCliProtocolRecord(findings)).toBe(true);
  });

  it('validates generated records and rejects malformed protocol input', () => {
    const records = serializeCliOutput(
      'doctor',
      { exitCode: ExitCode.SUCCESS, checks: [] },
      'jsonl',
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
    expect(records.every(isCliProtocolRecord)).toBe(true);
    expect(isCliProtocolRecord({ kind: 'result', exitCode: 0 })).toBe(false);
    expect(
      isCliProtocolRecord({
        schemaVersion: '1.1.0',
        kind: 'error',
        command: 'doctor',
        status: 'error',
        exitCode: 1,
        data: {},
        error: { code: 'unstable', message: 'bad', category: 'user' },
      }),
    ).toBe(false);
    expect(
      isCliProtocolRecord({
        schemaVersion: '1.1.0',
        kind: 'result',
        command: 'doctor',
        status: 'ok',
        exitCode: ExitCode.TOOL_ERROR,
        data: {},
      }),
    ).toBe(false);
    expect(
      isCliProtocolRecord({
        schemaVersion: '1.1.0',
        kind: 'error',
        command: 'run',
        status: 'error',
        exitCode: ExitCode.TOOL_ERROR,
        data: {},
        error: { code: 'qaira.run.failed', message: 'failed', category: 'user' },
      }),
    ).toBe(false);
  });
});
