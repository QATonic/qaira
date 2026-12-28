import { describe, expect, it } from 'vitest';
import { McpServerConfig, McpTransport } from '../../../src/schemas/mcp.js';

describe('McpTransport', () => {
  it.each(['stdio', 'http', 'sse'] as const)('accepts %s', (t) => {
    expect(McpTransport.parse(t)).toBe(t);
  });

  it('rejects unknown transport', () => {
    expect(() => McpTransport.parse('grpc')).toThrow();
  });
});

describe('McpServerConfig', () => {
  it('accepts a stdio server with defaults', () => {
    const c = McpServerConfig.parse({
      name: 'playwright',
      type: 'stdio',
      command: 'npx playwright-mcp',
      installedAt: '2026-05-02T12:00:00Z',
    });
    expect(c.args).toEqual([]);
    expect(c.env).toEqual({});
    expect(c.enabled).toBe(true);
  });

  it('accepts an http server', () => {
    const c = McpServerConfig.parse({
      name: 'github',
      type: 'http',
      url: 'https://github-mcp.example/api',
      installedAt: '2026-05-02T12:00:00Z',
    });
    expect(c.url).toContain('github-mcp');
  });

  it('preserves args and env when provided', () => {
    const c = McpServerConfig.parse({
      name: 'jira',
      type: 'stdio',
      command: 'jira-mcp',
      args: ['--site', 'foo'],
      env: { JIRA_TOKEN: 'x' },
      enabled: false,
      installedAt: '2026-05-02T12:00:00Z',
    });
    expect(c.args).toEqual(['--site', 'foo']);
    expect(c.env.JIRA_TOKEN).toBe('x');
    expect(c.enabled).toBe(false);
  });

  it('rejects an empty server name', () => {
    expect(() =>
      McpServerConfig.parse({ name: '', type: 'stdio', installedAt: '2026-05-02T00:00:00Z' }),
    ).toThrow();
  });

  it('rejects a non-URL url', () => {
    expect(() =>
      McpServerConfig.parse({
        name: 'svc',
        type: 'http',
        url: 'not a url',
        installedAt: '2026-05-02T00:00:00Z',
      }),
    ).toThrow();
  });
});
