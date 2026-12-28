import { ExitCode, type ExitCode as ExitCodeValue } from './exit-codes.js';

export const CLI_PROTOCOL_SCHEMA_VERSION = '1.1.0' as const;

export type CliOutputMode = 'json' | 'jsonl';

export type CliResultStatus = 'ok' | 'blocked' | 'error' | 'network_divergence' | 'cancelled';

export type CliErrorCategory =
  | 'user'
  | 'gate'
  | 'tool'
  | 'llm'
  | 'internal'
  | 'network_divergence'
  | 'test_failure'
  | 'cancelled';

export interface CliErrorContract {
  code: string;
  message: string;
  category: CliErrorCategory;
  /** Provider request id, when a provider call failed (e.g. a rejected key). */
  requestId?: string;
}

export interface CliResultEnvelope {
  schemaVersion: typeof CLI_PROTOCOL_SCHEMA_VERSION;
  kind: 'result';
  command: string;
  status: CliResultStatus;
  exitCode: ExitCodeValue;
  data: Record<string, unknown>;
}

export interface CliErrorEnvelope {
  schemaVersion: typeof CLI_PROTOCOL_SCHEMA_VERSION;
  kind: 'error';
  command: string;
  status: 'error';
  exitCode: ExitCodeValue;
  data: Record<string, unknown>;
  error: CliErrorContract;
}

export interface CliEventEnvelope {
  schemaVersion: typeof CLI_PROTOCOL_SCHEMA_VERSION;
  kind: 'event';
  command: string;
  sequence: number;
  event: unknown;
}

export type CliProtocolRecord = CliResultEnvelope | CliErrorEnvelope | CliEventEnvelope;

const EXIT_CODES = new Set<number>(Object.values(ExitCode));
const RESULT_STATUSES = new Set<CliResultStatus>([
  'ok',
  'blocked',
  'error',
  'network_divergence',
  'cancelled',
]);
const ERROR_CATEGORIES = new Set<CliErrorCategory>([
  'user',
  'gate',
  'tool',
  'llm',
  'internal',
  'network_divergence',
  'test_failure',
  'cancelled',
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lightweight runtime guard matching the published protocol schema. */
export function isCliProtocolRecord(value: unknown): value is CliProtocolRecord {
  if (!isObject(value)) return false;
  if (value['schemaVersion'] !== CLI_PROTOCOL_SCHEMA_VERSION) return false;
  if (typeof value['command'] !== 'string' || value['command'].length === 0) return false;

  if (value['kind'] === 'event') {
    return (
      Number.isInteger(value['sequence']) &&
      (value['sequence'] as number) >= 0 &&
      Object.hasOwn(value, 'event')
    );
  }
  if (value['kind'] !== 'result' && value['kind'] !== 'error') return false;
  if (!EXIT_CODES.has(value['exitCode'] as number) || !isObject(value['data'])) return false;
  if (!RESULT_STATUSES.has(value['status'] as CliResultStatus)) return false;
  if (value['kind'] === 'result') {
    return (
      !Object.hasOwn(value, 'error') &&
      value['status'] === statusForExitCode(value['exitCode'] as ExitCodeValue)
    );
  }

  const error = value['error'];
  return (
    value['status'] === 'error' &&
    value['exitCode'] !== ExitCode.SUCCESS &&
    isObject(error) &&
    typeof error['code'] === 'string' &&
    error['code'].startsWith('qaira.') &&
    typeof error['message'] === 'string' &&
    error['message'].length > 0 &&
    ERROR_CATEGORIES.has(error['category'] as CliErrorCategory) &&
    error['category'] === errorCategoryForExitCode(value['exitCode'] as ExitCodeValue)
  );
}

function assertCliProtocolRecord(value: unknown): asserts value is CliProtocolRecord {
  if (!isCliProtocolRecord(value)) {
    throw new Error('Qaira produced an invalid CLI protocol record');
  }
}

type CommandResult = {
  exitCode: ExitCodeValue;
  error?: CommandError;
};

/** The error a command returns; `requestId` is set for provider failures. */
export type CommandError = { code: string; message: string; requestId?: string };

/**
 * Human rendering of a command error: the message once. The stable code (and a
 * provider request id) are for --verbose and --json (defects 9a, 20).
 */
export function formatCommandError(error: CommandError, verbose: boolean): string {
  const lines = [verbose ? `✗ ${error.code}: ${error.message}` : `✗ ${error.message}`];
  if (verbose && error.requestId !== undefined) lines.push(`  request id: ${error.requestId}`);
  return lines.join('\n') + '\n';
}

/** Return the stable status represented by a public process exit code. */
export function statusForExitCode(exitCode: ExitCodeValue): CliResultStatus {
  switch (exitCode) {
    case ExitCode.SUCCESS:
      return 'ok';
    case ExitCode.GATE_BLOCKED:
      return 'blocked';
    case ExitCode.PASS_WITH_NETWORK_DIVERGENCE:
      return 'network_divergence';
    case ExitCode.CANCELLED:
      return 'cancelled';
    default:
      return 'error';
  }
}

/** Classify an error without changing the closed, public exit-code enum. */
export function errorCategoryForExitCode(exitCode: ExitCodeValue): CliErrorCategory {
  switch (exitCode) {
    case ExitCode.USER_ERROR:
      return 'user';
    case ExitCode.GATE_BLOCKED:
      return 'gate';
    case ExitCode.TOOL_ERROR:
      return 'tool';
    case ExitCode.LLM_ERROR:
      return 'llm';
    case ExitCode.PASS_WITH_NETWORK_DIVERGENCE:
      return 'network_divergence';
    case ExitCode.TESTS_FAILED:
      return 'test_failure';
    case ExitCode.CANCELLED:
      return 'cancelled';
    default:
      return 'internal';
  }
}

function commandData(result: CommandResult, omitEvents: boolean): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    if (key === 'exitCode' || key === 'error' || (omitEvents && key === 'events')) continue;
    if (value !== undefined) data[key] = value;
  }
  return data;
}

/** Build the terminal result record shared by JSON and JSONL modes. */
export function createCliResultEnvelope<T extends CommandResult>(
  command: string,
  result: T,
  opts: { omitEvents?: boolean } = {},
): CliResultEnvelope | CliErrorEnvelope {
  const envelope: CliResultEnvelope | CliErrorEnvelope =
    result.error === undefined
      ? {
          schemaVersion: CLI_PROTOCOL_SCHEMA_VERSION,
          kind: 'result',
          command,
          status: statusForExitCode(result.exitCode),
          exitCode: result.exitCode,
          data: commandData(result, opts.omitEvents === true),
        }
      : {
          schemaVersion: CLI_PROTOCOL_SCHEMA_VERSION,
          kind: 'error',
          command,
          status: 'error',
          exitCode: result.exitCode,
          data: commandData(result, opts.omitEvents === true),
          error: {
            code: result.error.code,
            message: result.error.message,
            category: errorCategoryForExitCode(result.exitCode),
            ...(result.error.requestId !== undefined ? { requestId: result.error.requestId } : {}),
          },
        };
  assertCliProtocolRecord(envelope);
  return envelope;
}

/** Serialize one complete invocation using the public CLI protocol. */
export function serializeCliOutput<T extends CommandResult>(
  command: string,
  result: T,
  mode: CliOutputMode,
): string {
  if (mode === 'json') {
    return `${JSON.stringify(createCliResultEnvelope(command, result))}\n`;
  }

  const events = (result as CommandResult & { events?: unknown[] }).events ?? [];
  const lines = events.map((event, sequence): string => {
    const envelope = {
      schemaVersion: CLI_PROTOCOL_SCHEMA_VERSION,
      kind: 'event',
      command,
      sequence,
      event,
    } satisfies CliEventEnvelope;
    assertCliProtocolRecord(envelope);
    return JSON.stringify(envelope);
  });
  lines.push(JSON.stringify(createCliResultEnvelope(command, result, { omitEvents: true })));
  return `${lines.join('\n')}\n`;
}

/** Write the machine protocol to stdout and nothing to stderr. */
export function writeCliOutput<T extends CommandResult>(
  command: string,
  result: T,
  mode: CliOutputMode,
): void {
  process.stdout.write(serializeCliOutput(command, result, mode));
}
