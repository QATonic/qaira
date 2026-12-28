/**
 * Route a workflow's defect triage to the configured tracker (`defects.*`).
 * `qaira run` and `qaira test --run` ignored `defects.target` and always
 * printed to stdout; now GitHub/Jira get the defect through their MCP server,
 * after the failure reproduces on a re-run (v0.6).
 */
import { McpClient, McpServersRepository, type AuditLogger, type Storage } from '@qaira/runtime';
import type { QairaConfig } from '@qaira/shared';
import { getQairaVersion } from './version.js';

/** Workflow args for the `defect_triage` state. */
export function defectTargetArgs(defects: QairaConfig['defects']): Record<string, unknown> {
  return {
    defectTarget: defects.target,
    ...(defects.repo !== undefined ? { defectRepo: defects.repo } : {}),
    ...(defects.project !== undefined ? { defectProject: defects.project } : {}),
    reproduceDefects: defects.reproduceBeforeFiling,
  };
}

/**
 * The MCP client an external target files through, built from the project's
 * MCP servers; undefined for stdout. The caller closes a client it did not inject.
 */
export function defectMcpClient(
  defects: QairaConfig['defects'],
  storage: Storage,
  auditLogger: AuditLogger,
): McpClient | undefined {
  if (defects.target === 'stdout') return undefined;
  return new McpClient({
    servers: new McpServersRepository(storage.db).list(),
    auditLogger,
    clientVersion: getQairaVersion(),
  });
}
