export {
  McpClient,
  type McpClientOptions,
  type CallToolArgs,
  type McpConnectionFactory,
} from './client.js';
export { McpError } from './errors.js';
export {
  buildSubprocessEnv,
  isEnvReference,
  isSecretEnvKey,
  literalSecretKeys,
  looksLikeSecret,
  redactLiteralSecrets,
  resolveEnvReferences,
  type ResolveEnvResult,
} from './mcp-env.js';
export type { McpResource, McpServerConnection, McpTool, McpToolResult } from './types.js';
