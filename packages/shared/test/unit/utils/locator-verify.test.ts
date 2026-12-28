import { describe, expect, it } from 'vitest';
import {
  summarizeLocatorProblems,
  verifyLocatorsAcrossSnapshots,
  verifyLocatorsAgainstSnapshot,
} from '../../../src/utils/locator-verify.js';

describe('verifyLocatorsAgainstSnapshot — no snapshot', () => {
  it('returns an empty, no-op result when snapshot is undefined', () => {
    const v = verifyLocatorsAgainstSnapshot("page.getByTestId('foo')", undefined);
    expect(v).toEqual({ okCount: 0, problems: [], uncheckedCount: 0 });
  });
});

describe('verifyLocatorsAgainstSnapshot — test-id locators', () => {
  it('counts a unique test-id as ok', () => {
    const html = `<button data-testid="add-to-cart">Add</button>`;
    const v = verifyLocatorsAgainstSnapshot("page.getByTestId('add-to-cart')", { html });
    expect(v.okCount).toBe(1);
    expect(v.problems).toEqual([]);
  });

  it('flags a test-id that is absent from the page as missing', () => {
    const html = `<button data-testid="checkout">Go</button>`;
    const v = verifyLocatorsAgainstSnapshot("page.getByTestId('add-to-cart')", { html });
    expect(v.okCount).toBe(0);
    expect(v.problems).toHaveLength(1);
    expect(v.problems[0]).toMatchObject({ problem: 'missing', kind: 'testid', count: 0 });
  });

  it('flags a test-id present on multiple elements as ambiguous', () => {
    const html = `<a data-testid="item">A</a><a data-testid="item">B</a>`;
    const v = verifyLocatorsAgainstSnapshot("page.getByTestId('item')", { html });
    expect(v.problems).toHaveLength(1);
    expect(v.problems[0]).toMatchObject({ problem: 'ambiguous', kind: 'testid', count: 2 });
  });

  it('does not flag a missing test-id when the HTML was truncated (counts unchecked)', () => {
    const html = `<button data-testid="checkout">Go</button>\n<!-- truncated -->`;
    const v = verifyLocatorsAgainstSnapshot("page.getByTestId('add-to-cart')", { html });
    expect(v.problems).toEqual([]);
    expect(v.uncheckedCount).toBe(1);
  });
});

// OpenAI live run (O12): every "password" string in the page (type, id, name)
// counted as a test id, so a unique test id read as "ambiguous"; and the
// project's test-id attribute was ignored.
describe('verifyLocatorsAgainstSnapshot — test-id attribute', () => {
  it('counts only the test-id attribute, not other attributes with the same value', () => {
    const html = `<input type="password" id="password" name="password" data-testid="password">`;
    const v = verifyLocatorsAgainstSnapshot("page.getByTestId('password')", { html });
    expect(v.problems).toEqual([]);
    expect(v.okCount).toBe(1);
  });

  it('uses the attribute the spec configures with test.use({ testIdAttribute })', () => {
    const html = `<input data-test="username"><input data-testid="other">`;
    const spec = [
      "test.use({ testIdAttribute: 'data-test' });",
      "await page.getByTestId('username').fill('x');",
    ].join('\n');
    expect(verifyLocatorsAgainstSnapshot(spec, { html }).problems).toEqual([]);
  });

  it('reports a test id carried by a different attribute as missing', () => {
    const html = `<input data-test="username">`;
    const v = verifyLocatorsAgainstSnapshot("page.getByTestId('username')", { html });
    expect(v.problems[0]).toMatchObject({ problem: 'missing', kind: 'testid' });
  });
});

describe('verifyLocatorsAgainstSnapshot — role locators (a11y tree)', () => {
  const tree = {
    role: 'WebArea',
    name: 'Shop',
    children: [
      { role: 'link', name: 'Home' },
      { role: 'button', name: 'Add to cart' },
      { role: 'button', name: 'Add to cart' },
      { role: 'button', name: 'Checkout' },
    ],
  };

  it('counts a role+name matching exactly one node as ok', () => {
    const v = verifyLocatorsAgainstSnapshot(`page.getByRole('button', { name: 'Checkout' })`, {
      accessibilityTree: tree,
    });
    expect(v.okCount).toBe(1);
    expect(v.problems).toEqual([]);
  });

  it('flags a role with no matching node at all as missing', () => {
    const v = verifyLocatorsAgainstSnapshot(`page.getByRole('slider')`, {
      accessibilityTree: tree,
    });
    expect(v.problems).toHaveLength(1);
    expect(v.problems[0]).toMatchObject({ problem: 'missing', kind: 'role' });
  });

  it('flags a role+name matching multiple nodes as ambiguous (the .nth failure mode)', () => {
    const v = verifyLocatorsAgainstSnapshot(`page.getByRole('button', { name: 'Add to cart' })`, {
      accessibilityTree: tree,
    });
    expect(v.problems).toHaveLength(1);
    expect(v.problems[0]).toMatchObject({ problem: 'ambiguous', kind: 'role', count: 2 });
  });

  it('treats a name-less role locator as unchecked (too coarse to verify uniqueness)', () => {
    const v = verifyLocatorsAgainstSnapshot(`page.getByRole('button')`, {
      accessibilityTree: tree,
    });
    expect(v.problems).toEqual([]);
    expect(v.uncheckedCount).toBe(1);
  });

  it('counts role locators as unchecked when no a11y tree is present', () => {
    const v = verifyLocatorsAgainstSnapshot(`page.getByRole('button', { name: 'X' })`, {
      html: '<div></div>',
    });
    expect(v.problems).toEqual([]);
    expect(v.uncheckedCount).toBe(1);
  });
});

describe('verifyLocatorsAgainstSnapshot — text locators', () => {
  it('counts present text as ok regardless of multiplicity (getByText is fuzzy)', () => {
    const html = `<p>Sign in</p><a>Sign in</a>`;
    const v = verifyLocatorsAgainstSnapshot("page.getByText('Sign in')", { html });
    expect(v.okCount).toBe(1);
    expect(v.problems).toEqual([]);
  });

  it('flags text absent from the page as missing', () => {
    const html = `<p>Welcome</p>`;
    const v = verifyLocatorsAgainstSnapshot("page.getByText('Sign out')", { html });
    expect(v.problems).toHaveLength(1);
    expect(v.problems[0]).toMatchObject({ problem: 'missing', kind: 'text' });
  });
});

describe('verifyLocatorsAgainstSnapshot — mixed + summary', () => {
  it('aggregates ok / problems / unchecked across families', () => {
    const html = `<button data-testid="ok">A</button><a data-testid="dup">1</a><a data-testid="dup">2</a>`;
    const spec = [
      "page.getByTestId('ok')", // ok
      "page.getByTestId('dup')", // ambiguous
      "page.getByTestId('gone')", // missing
      "page.locator('.css')", // unmodelled → not counted at all
    ].join('\n');
    const v = verifyLocatorsAgainstSnapshot(spec, { html });
    expect(v.okCount).toBe(1);
    expect(v.problems).toHaveLength(2);
  });

  it('summarizeLocatorProblems renders one human line per problem', () => {
    const html = `<a data-testid="dup">1</a><a data-testid="dup">2</a>`;
    const v = verifyLocatorsAgainstSnapshot("page.getByTestId('dup')", { html });
    const lines = summarizeLocatorProblems(v);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('ambiguous');
  });

  it('returns no problems for a clean snapshot (zero-noise gate)', () => {
    const html = `<button data-testid="a">A</button><input data-testid="b" />`;
    const spec = "page.getByTestId('a');\npage.getByTestId('b');";
    const v = verifyLocatorsAgainstSnapshot(spec, { html });
    expect(v.problems).toEqual([]);
    expect(v.okCount).toBe(2);
  });
});

// Defect 17: grounding now covers several pages; a locator is resolved if it is
// unique on any of them.
describe('verifyLocatorsAcrossSnapshots', () => {
  const login = { html: '<button data-testid="login-btn">Log in</button>' };
  const dashboard = { html: '<p data-testid="greeting">Hello, demo</p>' };

  it('accepts a locator found only on a later page', () => {
    const spec = "page.getByTestId('login-btn'); page.getByTestId('greeting');";
    const v = verifyLocatorsAcrossSnapshots(spec, [login, dashboard]);
    expect(v.problems).toEqual([]);
    expect(v.okCount).toBe(2);
  });

  it('reports a locator missing from every page, naming how many pages were checked', () => {
    const v = verifyLocatorsAcrossSnapshots("page.getByTestId('nowhere');", [login, dashboard]);
    expect(v.problems.map((p) => p.expression)).toEqual(["getByTestId('nowhere')"]);
    expect(summarizeLocatorProblems(v, 2)).toEqual([
      "getByTestId('nowhere') — matched no element on any of the 2 captured pages",
    ]);
  });

  it('matches the single-page check when given one page', () => {
    const spec = "page.getByTestId('greeting');";
    expect(verifyLocatorsAcrossSnapshots(spec, [login])).toEqual(
      verifyLocatorsAgainstSnapshot(spec, login),
    );
  });
});
