import { describe, expect, it } from 'vitest';
import type { McpServerConfig } from '@qaira/shared';
import { narrowContent, defaultConnectionFactory } from '../../../src/mcp/client.js';
import { McpError } from '../../../src/mcp/errors.js';

// ── narrowContent: SDK content-block shaping (was uncovered) ─────────

describe('narrowContent', () => {
  it('passes a text block through', () => {
    expect(narrowContent({ type: 'text', text: 'hi' })).toEqual({ type: 'text', text: 'hi' });
  });

  it('passes an image block through', () => {
    expect(narrowContent({ type: 'image', data: 'b64', mimeType: 'image/png' })).toEqual({
      type: 'image',
      data: 'b64',
      mimeType: 'image/png',
    });
  });

  it('passes a resource block (uri only) through', () => {
    expect(narrowContent({ type: 'resource', resource: { uri: 'file:///x' } })).toEqual({
      type: 'resource',
      resource: { uri: 'file:///x' },
    });
  });

  it('includes optional resource mimeType + text when present', () => {
    expect(
      narrowContent({
        type: 'resource',
        resource: { uri: 'file:///x', mimeType: 'text/plain', text: 'body' },
      }),
    ).toEqual({
      type: 'resource',
      resource: { uri: 'file:///x', mimeType: 'text/plain', text: 'body' },
    });
  });

  it('drops a text block missing its text field', () => {
    expect(narrowContent({ type: 'text' })).toBeNull();
  });

  it('drops an image block missing data/mimeType', () => {
    expect(narrowContent({ type: 'image', data: 'b64' })).toBeNull();
  });

  it('drops a resource block whose resource has no uri', () => {
    expect(narrowContent({ type: 'resource', resource: { mimeType: 'text/plain' } })).toBeNull();
  });

  it('drops an unsupported block type', () => {
    expect(narrowContent({ type: 'audio', data: 'b64' })).toBeNull();
  });

  it('drops a non-object block', () => {
    expect(narrowContent('nope')).toBeNull();
    expect(narrowContent(null)).toBeNull();
  });
});

// ── defaultConnectionFactory: guard clauses (was uncovered) ─────────

describe('defaultConnectionFactory guards', () => {
  it('rejects a non-stdio transport with transport_not_supported', async () => {
    const config = {
      name: 'srv',
      type: 'http',
      args: [],
      env: {},
    } as unknown as McpServerConfig;
    await expect(defaultConnectionFactory(config)).rejects.toBeInstanceOf(McpError);
    await expect(defaultConnectionFactory(config)).rejects.toMatchObject({
      code: 'qaira.mcp.transport_not_supported',
    });
  });

  it('rejects a stdio transport with no command', async () => {
    const config = {
      name: 'srv',
      type: 'stdio',
      command: '',
      args: [],
      env: {},
    } as unknown as McpServerConfig;
    await expect(defaultConnectionFactory(config)).rejects.toMatchObject({
      code: 'qaira.mcp.missing_command',
    });
  });
});
