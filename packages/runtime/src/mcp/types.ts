/**
 * Shapes Qaira uses internally for MCP tool/resource interaction.
 * Deliberately a small subset of the official SDK's types — we only
 * surface what skills actually consume + what tests need to assert.
 */

export interface McpTool {
  /** Tool name as the server reports it (no `server:` prefix). */
  name: string;
  description?: string;
  /** JSON Schema describing the tool's input. */
  inputSchema?: unknown;
}

export interface McpResource {
  /** Stable URI used to fetch the resource. */
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpToolResult {
  /**
   * The structured content blocks the server returned. Mirrors the
   * MCP `CallToolResult.content` shape but trimmed to text + image
   * for v0.1 (audio + embedded resource arrive in v0.2).
   */
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'resource'; resource: { uri: string; mimeType?: string; text?: string } }
  >;
  /** Server-reported success/failure flag. */
  isError?: boolean;
}

/**
 * Connection abstraction: tests inject a stub implementing this shape;
 * production uses the SDK-backed `StdioMcpServerConnection` (created by
 * the default `connectStdioServer` factory in client.ts).
 *
 * Keeping the interface tiny means the McpClient stays testable
 * without spawning real child processes.
 */
export interface McpServerConnection {
  /** Server name as known to the McpClient (the registry key). */
  readonly name: string;
  listTools(): Promise<McpTool[]>;
  callTool(toolName: string, args: unknown): Promise<McpToolResult>;
  listResources(): Promise<McpResource[]>;
  /** Tear down transport + child process, if any. Idempotent. */
  close(): Promise<void>;
}
