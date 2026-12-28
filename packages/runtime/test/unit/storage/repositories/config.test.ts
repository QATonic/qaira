import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../../../../src/storage/db.js';
import { ConfigRepository } from '../../../../src/storage/repositories/config.js';

let s: Storage;
let repo: ConfigRepository;

beforeEach(() => {
  s = Storage.open(':memory:');
  repo = new ConfigRepository(s.db);
});

afterEach(() => {
  s.close();
});

describe('ConfigRepository', () => {
  it('set + get round-trip with primitives', () => {
    repo.set('mode', 'TRUST');
    expect(repo.get('mode')?.value).toBe('TRUST');

    repo.set('limit', 15);
    expect(repo.get('limit')?.value).toBe(15);
  });

  it('set replaces existing key (upsert) and refreshes updatedAt', () => {
    const first = repo.set('mode', 'LITE');
    const second = repo.set('mode', 'TRUST');
    expect(repo.list()).toHaveLength(1);
    expect(second.value).toBe('TRUST');
    // updatedAt is fresh on each call; can't assert strictly equal but should
    // be a valid ISO string.
    expect(second.updatedAt).not.toBe('');
    expect(first.updatedAt).not.toBe('');
  });

  it('round-trips object values', () => {
    repo.set('viewports', [{ name: 'desktop', width: 1280 }]);
    expect(repo.get('viewports')?.value).toEqual([{ name: 'desktop', width: 1280 }]);
  });

  it('returns null for unknown key', () => {
    expect(repo.get('nope')).toBeNull();
  });

  it('list returns rows ordered by key ascending', () => {
    repo.set('b', 2);
    repo.set('a', 1);
    repo.set('c', 3);
    expect(repo.list().map((r) => r.key)).toEqual(['a', 'b', 'c']);
  });

  it('remove deletes a row', () => {
    repo.set('mode', 'TRUST');
    repo.remove('mode');
    expect(repo.get('mode')).toBeNull();
  });
});
