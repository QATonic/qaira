import { describe, expect, it } from 'vitest';
import {
  checkDefectGrounding,
  markDefectForReview,
  parseAssertionError,
  testStepsFromSource,
} from '../../../src/utils/defect-grounding.js';

// The qa-review-demo fixture spec and the greeting failure (Playwright 1.56 text).
const SPEC = `import { test, expect } from '@playwright/test';

test('valid login reaches dashboard', async ({ page }) => {
  await page.goto('http://127.0.0.1:8765/index.html');
  await page.fill('#email', 'demo@acme.test');
  await page.getByTestId('password').fill('secret123');
  await page.getByTestId('login-btn').click();
  await expect(page.getByTestId('greeting')).toHaveText('Hello, demo');
});

test('dashboard shows greeting', async ({ page }) => {
  await page.goto('http://127.0.0.1:8765/dashboard.html');
  await expect(page.getByTestId('greeting')).toHaveText('Hello, Demo User');
});
`;
const ERROR =
  'Error: expect(locator).toHaveText(expected) failed\n\nLocator:  getByTestId(\'greeting\')\nExpected: "Hello, Demo User"\nReceived: "Hello, demo"\nTimeout:  5000ms\n\nCall log:\n  - Expect "toHaveText" with timeout 5000ms\n  - waiting for getByTestId(\'greeting\')\n    9 × locator resolved to <p data-testid="greeting">Hello, demo</p>\n      - unexpected value "Hello, demo"\n';

const greeting = testStepsFromSource(SPEC, 'auth.spec.ts > dashboard shows greeting')!;
const sources = [
  greeting.code,
  ERROR,
  'tests/auth.spec.ts',
  'auth.spec.ts > dashboard shows greeting',
];

function report(
  steps: string[],
  expected: string,
  actual: string,
): { title: string; body: string } {
  return {
    title: '[HIGH] Dashboard greeting shows "Hello, demo" instead of "Hello, Demo User"',
    body: [
      '## Summary',
      'The dashboard greeting does not show the expected text.',
      '',
      '## Steps to Reproduce',
      ...steps.map((s, i) => `${i + 1}. ${s}`),
      '',
      '## Expected Behavior',
      expected,
      '',
      '## Actual Behavior',
      actual,
      '',
      '## Severity',
      'high — visible text is wrong',
    ].join('\n'),
  };
}

describe('testStepsFromSource', () => {
  it('finds the failing test by its title and turns each statement into a step', () => {
    expect(greeting.code).toContain("toHaveText('Hello, Demo User')");
    expect(greeting.code).not.toContain('secret123');
    expect(greeting.steps).toEqual([
      'Open http://127.0.0.1:8765/dashboard.html',
      `Check that getByTestId('greeting') has text "Hello, Demo User"`,
    ]);
  });

  it('describes fills and clicks, and keeps unknown statements as code', () => {
    const login = testStepsFromSource(SPEC, 'valid login reaches dashboard')!;
    expect(login.steps).toEqual([
      'Open http://127.0.0.1:8765/index.html',
      `Fill '#email' with "demo@acme.test"`,
      `Fill getByTestId('password') with "secret123"`,
      `Click getByTestId('login-btn')`,
      `Check that getByTestId('greeting') has text "Hello, demo"`,
    ]);
    const pom = testStepsFromSource(
      "test('S1: logs in', async ({ page }) => {\n  const p = new LoginPage(page);\n  await p.fillAndSubmit(EMAIL, PASSWORD);\n});",
      'S1: logs in',
    )!;
    expect(pom.steps).toEqual([
      'Run `const p = new LoginPage(page);`',
      'Run `await p.fillAndSubmit(EMAIL, PASSWORD);`',
    ]);
  });

  it('returns null when the test is not in the file', () => {
    expect(testStepsFromSource(SPEC, 'no such test')).toBeNull();
  });
});

describe('parseAssertionError', () => {
  it('reads the locator, expected and received values', () => {
    expect(parseAssertionError(ERROR)).toEqual({
      matcher: 'toHaveText',
      locator: "getByTestId('greeting')",
      expected: '"Hello, Demo User"',
      received: '"Hello, demo"',
    });
  });

  it('reports a missing element as received "element(s) not found"', () => {
    const parsed = parseAssertionError(
      "Error: expect(locator).toBeVisible() failed\n\nLocator: locator('#nope')\nExpected: visible\nTimeout: 1500ms\nError: element(s) not found\n",
    );
    expect(parsed).toMatchObject({
      matcher: 'toBeVisible',
      expected: 'visible',
      received: 'element(s) not found',
    });
  });

  it('returns null for a non-assertion error', () => {
    expect(parseAssertionError('TimeoutError: locator.click: Timeout 3000ms exceeded.')).toBeNull();
  });
});

describe('checkDefectGrounding', () => {
  it('accepts a report whose facts all come from the test and the error', () => {
    const r = report(
      greeting.steps,
      `getByTestId('greeting') has text "Hello, Demo User"`,
      `getByTestId('greeting') has text "Hello, demo"`,
    );
    expect(checkDefectGrounding(r, sources)).toEqual([]);
  });

  it('flags invented steps, invented expectations and an invented route', () => {
    const r = report(
      ['Log in with demo user credentials (username: demo / Demo User)', ...greeting.steps],
      "the session cookie should be set and the user's full name should be visible in the nav, after a redirect to /dashboard",
      `getByTestId('greeting') has text "Hello, demo"`,
    );
    const values = checkDefectGrounding(r, sources).map((f) => f.value);
    expect(values).toContain('Log in with demo user credentials (username: demo / Demo User)');
    expect(values.some((v) => v.includes('session cookie should be set'))).toBe(true);
    expect(values).toContain('/dashboard');
  });

  it('flags each invented string on its own', () => {
    const cases: Array<[string, (s: string) => { title: string; body: string }]> = [
      [
        'Log in with demo user credentials (username: demo / Demo User)',
        (s) => report([s, ...greeting.steps], `"Hello, Demo User"`, `"Hello, demo"`),
      ],
      [
        "the session cookie should be set and the user's full name should be visible in the nav",
        (s) => report(greeting.steps, s, `"Hello, demo"`),
      ],
      ['redirect to /dashboard', (s) => report(greeting.steps, s, `"Hello, demo"`)],
    ];
    for (const [invented, build] of cases) {
      expect(checkDefectGrounding(build(invented), sources), invented).not.toEqual([]);
    }
  });

  // OpenAI live run (O10): a one-character value such as "2" was too short to
  // match, so its closing quote paired with the next opening quote and the
  // text between them was flagged as an invented quote.
  it('pairs quotes correctly around a one-character value', () => {
    const r = report(
      greeting.steps,
      `With "2" then the greeting reads "Hello, Demo User"`,
      `getByTestId('greeting') has text "Hello, demo"`,
    );
    expect(checkDefectGrounding(r, sources)).toEqual([]);
  });

  it('flags a URL, a selector and a quoted string that are not in the inputs', () => {
    const r = report(
      greeting.steps,
      `Expected "Welcome, Demo User" in getByRole('heading')`,
      'See https://example.com/dashboard and #user-menu',
    );
    const found = checkDefectGrounding(r, sources);
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'quoted', value: 'Welcome, Demo User' }),
        expect.objectContaining({ kind: 'selector', value: "getByRole('heading')" }),
        expect.objectContaining({ kind: 'url', value: 'https://example.com/dashboard' }),
        expect.objectContaining({ kind: 'selector', value: '#user-menu' }),
      ]),
    );
  });

  it('does not treat dashboard.html as /dashboard', () => {
    const r = report(greeting.steps, 'redirect to /dashboard.html', `"Hello, demo"`);
    expect(checkDefectGrounding(r, sources)).toEqual([]);
  });
});

describe('markDefectForReview', () => {
  it('adds a review section and a needs-review label, and leaves a clean report alone', () => {
    const defect = { title: 't', body: '## Summary\nx', labels: ['qaira'], severity: 'high' };
    expect(markDefectForReview(defect, [])).toBe(defect);
    const marked = markDefectForReview(defect, [
      { kind: 'path', value: '/dashboard', section: 'Expected Behavior' },
    ]);
    expect(marked.labels).toEqual(['qaira', 'needs-review']);
    expect(marked.body).toContain('## Needs review');
    expect(marked.body).toContain('`/dashboard` (Expected Behavior)');
  });
});

// Live test: URLs, paths and selectors were stripped from a line before the
// quoted-text check, which mangled values ("GET   — price range filter") and
// broke backtick pairs (prose fragments like "`) remains visible with a value
// of`"), so grounded reports were marked "Needs review".
describe('checkDefectGrounding — quoted spans checked before their contents are stripped', () => {
  const source = [
    "test('TC-014: GET /products?between=malformed — malformed between parameter is rejected', async ({ request }) => {",
    "  const resA = await request.get('/products', { params: { between: 'price,abc,xyz' } });",
    "  await expect(page.getByTestId('shopping-cart-badge')).not.toBeVisible();",
    '});',
    'GET /products — price range filter',
    "Error: expect(locator).not.toBeVisible() failed — locator: getByTestId('shopping-cart-badge') — received: visible, 1",
  ].join('\n');

  it('a code span quoted verbatim from the test is grounded', () => {
    const findings = checkDefectGrounding(
      {
        title: 'Malformed between is accepted',
        body: "## Steps to Reproduce\n1. `const resA = await request.get('/products', { params: { between: 'price,abc,xyz' } });`",
      },
      [source],
    );
    expect(findings).toEqual([]);
  });

  it('a describe title with a path is checked whole, not mangled', () => {
    const findings = checkDefectGrounding(
      { title: 'x', body: '## Traceability\n- `GET /products — price range filter`' },
      [source],
    );
    expect(findings).toEqual([]);
  });

  it('a selector inside a code span does not break the next span', () => {
    const findings = checkDefectGrounding(
      {
        title: 'Cart badge stays visible',
        body: "## Summary\nThe badge (`getByTestId('shopping-cart-badge')`) is still visible, showing `1`.",
      },
      [source],
    );
    expect(findings.filter((f) => f.kind === 'quoted')).toEqual([]);
  });

  it('still flags an invented quoted value and an invented path inside code', () => {
    const findings = checkDefectGrounding(
      {
        title: 'x',
        body: '## Summary\nThe page shows "Welcome back!" after `page.goto(\'/admin\')`.',
      },
      [source],
    );
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'quoted', value: 'Welcome back!' }),
        expect.objectContaining({ kind: 'path', value: '/admin' }),
      ]),
    );
  });
});

// Live test: steps to reproduce left out beforeEach setup (log in, add to
// cart), so a report began mid-flow.
describe('testStepsFromSource — setup hooks', () => {
  const spec = `import { test, expect } from '@playwright/test';
test.beforeEach(async ({ page }) => {
  await page.goto('/');
});
test.describe('Cart', () => {
  test.beforeEach(async ({ page }) => {
    await page.getByTestId('username').fill('problem_user');
    await page.getByTestId('login').click();
  });
  test('removes the badge', async ({ page }) => {
    await page.getByTestId('remove').click();
    await expect(page.getByTestId('badge')).toBeHidden();
  });
});
test.describe('Other', () => {
  test.beforeEach(async ({ page }) => {
    await page.getByTestId('elsewhere').click();
  });
  test('x', async ({ page }) => {
    await expect(page).toHaveTitle('x');
  });
});`;

  it('puts the hooks that apply to the test first, outermost first', () => {
    expect(testStepsFromSource(spec, 'cart.spec.ts > Cart > removes the badge')?.steps).toEqual([
      'Open /',
      'Fill getByTestId(\'username\') with "problem_user"',
      "Click getByTestId('login')",
      "Click getByTestId('remove')",
      "Check that getByTestId('badge') is hidden",
    ]);
  });

  it('skips hooks in other describe blocks', () => {
    const steps = testStepsFromSource(spec, 'Other > x')?.steps ?? [];
    expect(steps).toContain("Click getByTestId('elsewhere')");
    expect(steps).not.toContain("Click getByTestId('login')");
  });
});
