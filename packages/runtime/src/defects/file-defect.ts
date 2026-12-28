import { createHash } from 'node:crypto';
import type { DefectCreateOutput } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { McpClient } from '../mcp/index.js';
import { redactSecretsInText } from '../agent/shape.js';
import { McpError } from '../mcp/errors.js';

/**
 * Two recognised filing tools per Architecture §10.3 + the doc spec:
 *   - github:create_issue
 *   - jira:create_issue
 * The map is exported so callers (and tests) can assert against the
 * canonical names rather than typing them inline.
 */
export const DEFECT_FILING_TOOLS = {
  github: 'create_issue',
  jira: 'create_issue',
} as const;

const DEFINITIVE_PRE_CALL_MCP_ERRORS = new Set([
  'qaira.mcp.tool_denied',
  'qaira.mcp.server_not_found',
  'qaira.mcp.connection_failed',
  'qaira.mcp.transport_not_supported',
  'qaira.mcp.missing_command',
]);

export interface FileDefectOptions {
  /**
   * The defect output from `defect.create`. We file off `defect.title`,
   * `defect.body`, and `defect.labels`; `filed.target` from the LLM is
   * ignored (the caller's `target` argument wins, since it comes from
   * user config, not the LLM).
   */
  defect: DefectCreateOutput['defect'];
  /** Where to file. Mirrors the skill input's target shape. */
  target: {
    integration: 'github' | 'jira' | 'stdout';
    /** Required for github (e.g. "owner/repo"). */
    repo?: string;
    /** Required for jira (e.g. "QA"). */
    project?: string;
  };
  /**
   * MCP client used for github/jira filing. Optional only when
   * target.integration === 'stdout' (in which case no MCP call is
   * made). When required and missing, fileDefect throws.
   */
  mcpClient?: McpClient;
  /**
   * Output stream for the stdout target. Defaults to process.stdout.
   * Tests inject a buffer-backed Writable so the assertions don't
   * depend on global stdout state.
   */
  stdoutWrite?: (chunk: string) => void;
  /**
   * Audit logger for the filing event itself. The MCP client also
   * audits its own tool.called/tool.failed events; this layer adds
   * a higher-level `defect.filed` (or `defect.file_failed`) audit
   * stamped with the workflow id.
   */
  auditLogger?: AuditLogger;
  workflowId?: string;
  /**
   * The skill's `allowedTools` declaration, threaded through to
   * McpClient.callTool so the enforcement layer recognises the call
   * as permitted. Defaults to ['github:create_issue',
   * 'jira:create_issue'] which matches defectCreateSkill.allowedTools.
   */
  allowedTools?: readonly string[];
  /**
   * Stable key for crash-safe external filing. When supplied, auditLogger and workflowId are
   * required so the intent is durable before the MCP call. Replays return a committed result or
   * stop for reconciliation when the prior call's outcome is ambiguous.
   */
  idempotencyKey?: string;
}

export type FileDefectResult = DefectCreateOutput['filed'] & {
  /** True when a prior committed result was replayed without another external call. */
  recovered?: boolean;
  /** True when an earlier call may have succeeded remotely and must not be retried blindly. */
  reconciliationRequired?: boolean;
};

export interface DefectFilingKeyInput {
  workflowId: string;
  sourceId: string;
  target: FileDefectOptions['target'];
}

/** Build a stable, non-secret key for one workflow failure and external destination. */
export function createDefectFilingKey(input: DefectFilingKeyInput): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'qaira-defect-filing-v1',
        input.workflowId,
        input.sourceId,
        input.target.integration,
        input.target.repo ?? '',
        input.target.project ?? '',
      ]),
      'utf8',
    )
    .digest('hex');
  return `qaira-defect-v1:${digest}`;
}

/**
 * Perform the actual filing of a defect produced by `defect.create`.
 * Returns the populated `filed` block to be merged into the skill output. Workflow callers supply
 * an idempotency key: the intent is journaled before the MCP call and the key is embedded as a
 * remote marker. A committed result is replayed locally; an intent with no committed result is
 * treated as ambiguous and requires reconciliation instead of risking a duplicate issue.
 *
 * Failure modes (per the doc §13):
 *   - target=stdout, no MCP needed → always success=true
 *   - target=github/jira but McpClient missing → throws (caller bug)
 *   - target=github/jira but MCP call fails → success=false +
 *     error message; no exception (the workflow continues + surfaces
 *     the failure to the user)
 */
export async function fileDefect(opts: FileDefectOptions): Promise<FileDefectResult> {
  const { target } = opts;
  // The body is model output written from failure text: Playwright errors, URLs with tokens,
  // response snippets, page text. It goes to a tracker that may be public, so redact it here,
  // where every filer (`qaira run`, the agent, `qaira a11y`) passes, not in each caller.
  const defect = {
    ...opts.defect,
    title: redactSecretsInText(opts.defect.title),
    body: redactSecretsInText(opts.defect.body),
  };
  const allowedTools = opts.allowedTools ?? ['github:create_issue', 'jira:create_issue'];

  if (target.integration === 'stdout') {
    const write = opts.stdoutWrite ?? ((s: string) => process.stdout.write(s));
    write(`\n────────── DEFECT (stdout target) ──────────\n`);
    write(`${defect.title}\n\n`);
    write(`${defect.body}\n`);
    if (defect.labels.length > 0) write(`\nLabels: ${defect.labels.join(', ')}\n`);
    write(`────────────────────────────────────────────\n`);
    audit(opts, 'defect.filed', {
      target: 'stdout',
      title: defect.title,
      labels: defect.labels,
    });
    return { target: 'stdout', success: true };
  }

  const toolName = DEFECT_FILING_TOOLS[target.integration];
  const args = buildFilingArgs(target, defect, opts.idempotencyKey);
  const recovered = recoverFiling(opts);
  if (recovered !== null) return recovered;

  if (!opts.mcpClient) {
    throw new Error(
      `fileDefect: mcpClient is required when target.integration="${target.integration}"`,
    );
  }

  if (opts.idempotencyKey !== undefined) {
    audit(opts, 'defect.filing_prepared', {
      target: target.integration,
      idempotencyKey: opts.idempotencyKey,
      title: defect.title,
    });
  }

  let result;
  try {
    result = await opts.mcpClient.callTool({
      server: target.integration,
      tool: toolName,
      args,
      allowedTools,
      skillId: 'defect.create',
    });
    if (result.isError === true) {
      throw new McpError(
        'qaira.mcp.tool_result_error',
        `MCP tool ${target.integration}:${toolName} reported an error: ${describeToolError(result)}`,
        { serverName: target.integration, toolName },
      );
    }
  } catch (err) {
    const errorMessage = (err as Error).message ?? String(err);
    const reconciliationRequired =
      opts.idempotencyKey !== undefined &&
      !(err instanceof McpError && DEFINITIVE_PRE_CALL_MCP_ERRORS.has(err.code));
    const surfacedError = reconciliationRequired
      ? `${errorMessage} The remote outcome is uncertain; reconcile using the embedded ` +
        `qaira-idempotency marker (${opts.idempotencyKey}) before retrying.`
      : errorMessage;
    audit(opts, 'defect.file_failed', {
      target: target.integration,
      errorMessage: surfacedError,
      ...(opts.idempotencyKey !== undefined
        ? { idempotencyKey: opts.idempotencyKey, reconciliationRequired }
        : {}),
      ...(err instanceof McpError ? { mcpCode: err.code } : {}),
    });
    return {
      target: target.integration,
      success: false,
      error: surfacedError,
      ...(reconciliationRequired ? { reconciliationRequired: true } : {}),
    };
  }

  // Most github/jira MCP servers return a text block whose body includes the issue URL + ID. We do
  // a best-effort extraction; when nothing parses, success is still true but url/id stay undefined.
  // Keep this commit outside the MCP try/catch: if local persistence fails after the remote call,
  // the prepared journal remains ambiguous and resume will not issue a duplicate create call.
  const { url, id } = parseFilingResult(result);
  audit(opts, 'defect.filed', {
    target: target.integration,
    title: defect.title,
    labels: defect.labels,
    ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(id !== undefined ? { id } : {}),
  });
  const filed: FileDefectResult = {
    target: target.integration,
    success: true,
  };
  if (url !== undefined) filed.url = url;
  if (id !== undefined) filed.id = id;
  return filed;
}

// ── Internals ──────────────────────────────────────────────────────

function buildFilingArgs(
  target: FileDefectOptions['target'],
  defect: DefectCreateOutput['defect'],
  idempotencyKey?: string,
): Record<string, unknown> {
  const body =
    idempotencyKey === undefined
      ? defect.body
      : `${defect.body}\n\n<!-- qaira-idempotency:${idempotencyKey} -->`;
  if (target.integration === 'github') {
    if (!target.repo) {
      throw new Error('fileDefect: target.repo is required for github (e.g. "owner/repo")');
    }
    const [owner, repo] = target.repo.split('/');
    return {
      // Most GitHub MCP servers accept owner+repo separately.
      owner,
      repo,
      title: defect.title,
      body,
      labels: defect.labels,
    };
  }
  if (target.integration === 'jira') {
    if (!target.project) {
      throw new Error('fileDefect: target.project is required for jira (e.g. "QA")');
    }
    return {
      project: target.project,
      summary: defect.title,
      description: body,
      labels: defect.labels,
    };
  }
  // Unreachable per the type system.
  throw new Error(`unreachable: target.integration=${target.integration as string}`);
}

function recoverFiling(opts: FileDefectOptions): FileDefectResult | null {
  const key = opts.idempotencyKey;
  if (key === undefined) return null;
  if (!opts.auditLogger || !opts.workflowId) {
    throw new Error('fileDefect: idempotencyKey requires auditLogger and workflowId');
  }

  const entries = opts.auditLogger.listEntries({ workflowId: opts.workflowId });
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const payload = entry.payload as Record<string, unknown>;
    if (payload['idempotencyKey'] !== key) continue;
    if (entry.event === 'artifact.created' && payload['kind'] === 'defect') {
      const recovered: FileDefectResult = {
        target: opts.target.integration,
        success: true,
        recovered: true,
      };
      if (typeof payload['url'] === 'string') recovered.url = payload['url'];
      if (typeof payload['id'] === 'string') recovered.id = payload['id'];
      return recovered;
    }
    if (entry.event === 'execution.failed' && payload['kind'] === 'defect') {
      // A denial or connection/setup failure occurred before create_issue reached the server and is
      // safe to retry after configuration changes. Transport/tool-call failures stay ambiguous.
      if (payload['reconciliationRequired'] !== true) return null;
      const error =
        typeof payload['errorMessage'] === 'string'
          ? payload['errorMessage']
          : 'The prior external filing outcome is unknown.';
      return {
        target: opts.target.integration,
        success: false,
        error,
        reconciliationRequired: true,
        recovered: true,
      };
    }
    if (payload['kind'] === 'defect.filing_prepared') {
      const error =
        `External defect filing ${key} may already have succeeded; reconcile the remote target ` +
        'using the embedded qaira-idempotency marker before retrying.';
      audit(opts, 'defect.file_failed', {
        target: opts.target.integration,
        idempotencyKey: key,
        reconciliationRequired: true,
        errorMessage: error,
      });
      return {
        target: opts.target.integration,
        success: false,
        error,
        reconciliationRequired: true,
        recovered: true,
      };
    }
  }
  return null;
}

function describeToolError(result: { content: Array<{ type: string; text?: string }> }): string {
  const detail = result.content
    .filter((block): block is { type: string; text: string } => typeof block.text === 'string')
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join(' ');
  return detail.length > 0 ? detail.slice(0, 500) : 'the server returned isError=true';
}

/**
 * Best-effort extraction of `{ url, id }` from an MCP tool result.
 * github-mcp returns a JSON text block like:
 *   `{"id": 42, "html_url": "https://github.com/o/r/issues/42", ...}`
 * jira-mcp returns:
 *   `{"key": "QA-123", "self": "https://acme.atlassian.net/.../QA-123"}`
 * Plain-text servers return e.g. `Filed issue #42 → https://...`.
 *
 * We try all three forms and return whatever we can find. Missing
 * fields are simply omitted — the caller doesn't crash on a server
 * with a non-canonical response.
 */
function parseFilingResult(result: { content: Array<{ type: string }> }): {
  url?: string;
  id?: string;
} {
  const text = result.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => (c as { text: string }).text)
    .join('\n');
  if (text.length === 0) return {};

  // 1. Try to parse the entire text as JSON (github-mcp / jira-mcp do this).
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const url =
      typeof parsed['html_url'] === 'string'
        ? parsed['html_url']
        : typeof parsed['url'] === 'string'
          ? parsed['url']
          : typeof parsed['self'] === 'string'
            ? parsed['self']
            : undefined;
    // Prefer the HUMAN-facing identifier: Jira's `key` (QA-42), then
    // GitHub's issue `number` (#42). Only fall back to `id` — which for
    // GitHub is the INTERNAL numeric db id, not the issue number a user
    // recognises — when neither human id is present.
    const id =
      typeof parsed['key'] === 'string'
        ? parsed['key']
        : typeof parsed['number'] === 'number'
          ? `#${parsed['number']}`
          : typeof parsed['id'] === 'string'
            ? parsed['id']
            : typeof parsed['id'] === 'number'
              ? String(parsed['id'])
              : undefined;
    const out: { url?: string; id?: string } = {};
    if (url !== undefined) out.url = url;
    if (id !== undefined) out.id = id;
    return out;
  } catch {
    /* fall through to text scraping */
  }

  // 2. Plain-text scraping as a fallback.
  const urlMatch = text.match(/https?:\/\/\S+/);
  // Match #123, GH-123, QA-123, ABC-123 patterns.
  const idMatch = text.match(/(?:^|\s)(#\d+|[A-Z][A-Z0-9]*-\d+)/);
  const out: { url?: string; id?: string } = {};
  if (urlMatch) out.url = urlMatch[0];
  if (idMatch?.[1] !== undefined) out.id = idMatch[1];
  return out;
}

function audit(
  opts: FileDefectOptions,
  event: 'defect.filing_prepared' | 'defect.filed' | 'defect.file_failed',
  payload: Record<string, unknown>,
): void {
  if (!opts.auditLogger || !opts.workflowId) return;
  // Map our local events to the audit-log enum. defect.filed →
  // artifact.created (we created an external artifact); the failure
  // path uses execution.failed since no artifact was produced.
  const auditEvent =
    event === 'defect.filed'
      ? 'artifact.created'
      : event === 'defect.file_failed'
        ? 'execution.failed'
        : 'skill.completed';
  opts.auditLogger.append({
    workflowId: opts.workflowId,
    phase: 'EXECUTION',
    skillId: 'defect.create',
    event: auditEvent,
    payload: { kind: event === 'defect.filing_prepared' ? event : 'defect', ...payload },
    actor: 'agent',
  });
}
