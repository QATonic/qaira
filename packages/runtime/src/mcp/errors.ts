/**
 * MCP-layer errors. All carry a stable code + the relevant context so the
 * audit log + CLI top-level catch can render them with consistent codes.
 */
export class McpError extends Error {
  readonly code: string;
  readonly serverName?: string;
  readonly toolName?: string;
  override readonly cause?: unknown;

  constructor(
    code: string,
    message: string,
    opts: { serverName?: string; toolName?: string; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    if (opts.serverName !== undefined) this.serverName = opts.serverName;
    if (opts.toolName !== undefined) this.toolName = opts.toolName;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}
