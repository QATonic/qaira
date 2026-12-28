import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { McpServerConfig } from '@qaira/shared';
import { Storage } from '../../../../src/storage/db.js';
import { McpServersRepository } from '../../../../src/storage/repositories/mcp-servers.js';

let s: Storage;
let repo: McpServersRepository;

beforeEach(() => {
  s = Storage.open(':memory:');
  repo = new McpServersRepository(s.db);
});

afterEach(() => {
  s.close();
});

function makeStdio(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    name: 'playwright',
    type: 'stdio',
    command: 'npx playwright-mcp',
    args: [],
    env: {},
    enabled: true,
    installedAt: '2026-05-02T00:00:00Z',
    ...overrides,
  };
}

describe('McpServersRepository', () => {
  it('upsert + findByName + list', () => {
    repo.upsert(makeStdio());
    repo.upsert(
      makeStdio({ name: 'github', type: 'http', url: 'https://example.dev', command: undefined }),
    );

    expect(repo.findByName('playwright')?.command).toBe('npx playwright-mcp');
    expect(repo.findByName('github')?.url).toBe('https://example.dev');
    expect(repo.list()).toHaveLength(2);
  });

  it('upsert replaces existing row in place', () => {
    repo.upsert(makeStdio({ args: ['--first'] }));
    repo.upsert(makeStdio({ args: ['--second'] }));
    expect(repo.list()).toHaveLength(1);
    expect(repo.findByName('playwright')?.args).toEqual(['--second']);
  });

  it('setEnabled toggles the boolean', () => {
    repo.upsert(makeStdio({ enabled: true }));
    expect(repo.setEnabled('playwright', false)?.enabled).toBe(false);
    expect(repo.setEnabled('playwright', true)?.enabled).toBe(true);
  });

  it('remove deletes the row', () => {
    repo.upsert(makeStdio());
    repo.remove('playwright');
    expect(repo.findByName('playwright')).toBeNull();
  });

  it('round-trips env map', () => {
    repo.upsert(makeStdio({ env: { TOKEN: 'abc', BASE: 'https://x' } }));
    const got = repo.findByName('playwright');
    expect(got?.env).toEqual({ TOKEN: 'abc', BASE: 'https://x' });
  });

  it('rejects invalid transport via SQL CHECK', () => {
    expect(() =>
      s.db
        .prepare(
          `INSERT INTO mcp_servers (name, type, command, enabled, installed_at)
           VALUES ('weird', 'grpc', 'cmd', 1, '2026-05-02T00:00:00Z')`,
        )
        .run(),
    ).toThrow();
  });
});
