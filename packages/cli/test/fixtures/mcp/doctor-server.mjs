import { createInterface } from 'node:readline';

// Deep Doctor must suppress integration logs in machine mode.
process.stderr.write('doctor MCP fixture diagnostic\n');

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of lines) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    continue;
  }
  if (request.id === undefined) continue;

  let result;
  if (request.method === 'initialize') {
    result = {
      protocolVersion: request.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'qaira-doctor-fixture', version: '1.0.0' },
    };
  } else if (request.method === 'tools/list') {
    result = {
      tools: [
        {
          name: 'fixture_health',
          description: 'Read-only fixture tool that Doctor discovers but never invokes.',
          inputSchema: { type: 'object', additionalProperties: false },
        },
      ],
    };
  } else {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: 'Method not found' },
      }) + '\n',
    );
    continue;
  }

  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
}
