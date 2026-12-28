import { z } from 'zod';

export const McpTransport = z.enum(['stdio', 'http', 'sse']);
export type McpTransport = z.infer<typeof McpTransport>;

export const McpServerConfig = z.object({
  // A non-empty server name is the lookup key; an empty one is unusable.
  name: z.string().min(1),
  type: McpTransport,
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  // When present, the url must actually be a URL (http/sse transports).
  url: z.string().url().optional(),
  enabled: z.boolean().default(true),
  installedAt: z.string(),
  // Tool names (as the server reports them) the agent's call_mcp_tool may call. Empty: none.
  allowedTools: z.array(z.string().min(1)).default([]),
});
export type McpServerConfig = z.infer<typeof McpServerConfig>;
