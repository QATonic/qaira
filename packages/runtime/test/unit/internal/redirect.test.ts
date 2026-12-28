import { describe, expect, it } from 'vitest';
import { redirectedTo } from '../../../src/internal/redirect.js';

describe('redirectedTo (live test: login redirects were recorded silently)', () => {
  it('reports a different final page', () => {
    expect(
      redirectedTo('https://www.saucedemo.com/inventory.html', 'https://www.saucedemo.com/'),
    ).toBe('https://www.saucedemo.com/');
  });
  it('ignores a trailing slash, query string and fragment', () => {
    expect(redirectedTo('http://x.test/a/', 'http://x.test/a?b=1#c')).toBeNull();
    expect(redirectedTo('http://x.test', 'http://x.test/')).toBeNull();
  });
  it('ignores what it cannot parse', () => {
    expect(redirectedTo('not a url', 'http://x.test/')).toBeNull();
  });
});
