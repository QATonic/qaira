import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateGeneratedTests } from '../../../src/validation/validate-generated-tests.js';
import type { GeneratedTestFile, GeneratedTestValidation } from '../../../src/validation/types.js';

import { declarations } from '../../fixtures/validation/playwright-types.js';

const validSpec = `import { test, expect } from '@playwright/test';
test('login', async ({ page }) => {
  await page.goto('/login');
  await expect(page.getByRole('button')).toBeVisible();
});`;

let cwd: string;
function file(
  contents = validSpec,
  name = 'tests/login.spec.ts',
  kind: GeneratedTestFile['kind'] = 'spec',
): GeneratedTestFile {
  return { path: name, contents, kind };
}
function validate(files: GeneratedTestFile[] = [file()]): Promise<GeneratedTestValidation> {
  return validateGeneratedTests({ cwd, testDir: 'tests', files });
}
function codes(result: GeneratedTestValidation): string[] {
  return result.diagnostics.map((item) => item.code.replace('qaira.validation.', ''));
}
function installTypes(): void {
  const moduleDir = path.join(cwd, 'node_modules', '@playwright', 'test');
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(
    path.join(moduleDir, 'package.json'),
    JSON.stringify({ name: '@playwright/test', types: 'index.d.ts', main: 'index.js' }),
  );
  writeFileSync(path.join(moduleDir, 'index.d.ts'), declarations);
  writeFileSync(
    path.join(moduleDir, 'index.js'),
    'throw new Error("dependency code must never execute");',
  );
}

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-validator-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

describe('generated-test compiler', () => {
  it('type-checks valid virtual web/API specs and helper imports without emitting or loading JS', async () => {
    installTypes();
    writeFileSync(
      path.join(cwd, 'playwright.config.ts'),
      'throw new Error("config must never execute");',
    );
    writeFileSync(
      path.join(cwd, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { noCheck: true, plugins: [{ name: './malicious.js' }] } }),
    );
    const before = readdirSync(cwd, { recursive: true });
    const result = await validate([
      file(
        validSpec
          .replace("'/login'", 'route')
          .replace("test('login'", "import { route } from './support/route.js';\ntest('login'"),
      ),
      file("export const route = '/login';", 'tests/support/route.ts', 'helper'),
      file(
        `import { test, expect } from '@playwright/test';
        test('API status', async ({ request }) => { const response = await request.get('/health'); expect(response.status()).toBe(200); });`,
        'tests/api.spec.ts',
      ),
    ]);
    expect(result).toMatchObject({
      status: 'passed',
      profile: 'playwright-strict-v1',
      compiler: { performed: true },
      diagnostics: [],
    });
    expect(result.compiler.version).toMatch(/^5\./u);
    expect(readdirSync(cwd, { recursive: true })).toEqual(before);
  });

  it('reports missing installed Playwright types instead of inventing ambient declarations', async () => {
    // Do not accidentally use a developer's ancestor node_modules installation.
    const originalFileExists = ts.sys.fileExists;
    vi.spyOn(ts.sys, 'fileExists').mockImplementation((name) =>
      /node_modules[/\\]@playwright[/\\]test(?:[/\\]|$)/u.test(name)
        ? false
        : originalFileExists(name),
    );
    const result = await validate();
    expect(result.status).toBe('failed');
    expect(result.compiler.performed).toBe(true);
    expect(codes(result)).toContain('ts2307');
  });

  it.each([
    ['syntax', validSpec.replace("await page.goto('/login');", 'const broken = ;'), 'ts1109'],
    ['semantic', validSpec.replace("page.goto('/login')", 'page.goto(123)'), 'ts2345'],
    ['unknown method', validSpec.replace('page.goto', 'page.noSuchMethod'), 'ts2339'],
    ['implicit any', validSpec + '\nfunction helper(value) { return value; }', 'ts7006'],
  ])('rejects %s errors with file/line/column diagnostics', async (_label, contents, code) => {
    installTypes();
    const result = await validate([file(contents)]);
    expect(result.status).toBe('failed');
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: `qaira.validation.${code}`,
        file: 'tests/login.spec.ts',
        line: expect.any(Number),
        column: expect.any(Number),
      }),
    );
  });

  it('resolves extensionless generated helper directories before they exist on disk', async () => {
    installTypes();
    const result = await validate([
      file(`import { route } from './support';\n${validSpec.replace("'/login'", 'route')}`),
      file("export const route = '/login';", 'tests/support/index.ts', 'helper'),
    ]);
    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe('passed');
  });

  it('checks proposed contents rather than stale files on disk and preserves manual edits', async () => {
    installTypes();
    writeFileSync(
      path.join(cwd, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { noCheck: true, strict: false } }),
    );
    mkdirSync(path.join(cwd, 'tests'));
    writeFileSync(path.join(cwd, 'tests/login.spec.ts'), validSpec);
    const result = await validate([
      file(validSpec.replace("page.goto('/login')", 'page.goto(false)')),
    ]);
    expect(result.status).toBe('failed');
    expect(readFileSync(path.join(cwd, 'tests/login.spec.ts'), 'utf8')).toBe(validSpec);
  });

  it('honors pre-aborted validation without executing anything', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      validateGeneratedTests({ cwd, testDir: 'tests', files: [file()], signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'qaira.validation.cancelled' });
  });
});

describe('batch boundaries', () => {
  it.each([
    '../escape.ts',
    '/tmp/escape.ts',
    'C:/escape.ts',
    'tests\\escape.ts',
    'tests/../escape.ts',
    'tests//escape.ts',
    'tests/./escape.ts',
    'tests2/a.ts',
    'tests/CON.ts',
    'tests/a:stream.ts',
    'tests/a.ts ',
    'tests/a.d.ts',
    'tests/a.js',
    'tests/a\u0000.ts',
    'tests/trailing./a.ts',
  ])('rejects unsafe or unsupported path %s before compiling', async (name) => {
    const result = await validate([file(validSpec, name)]);
    expect(result.status).toBe('failed');
    expect(result.compiler.performed).toBe(false);
    expect(codes(result)).toContain('input_invalid');
  });

  it('rejects empty batches, no specs, excess files/bytes and case-colliding names', async () => {
    for (const files of [
      [],
      [file('', 'tests/helper.ts', 'helper')],
      Array.from({ length: 101 }, (_, i) => file('', `tests/${i}.ts`)),
      [file('x'.repeat(2 * 1024 * 1024 + 1))],
      [file(), file(validSpec, 'tests/Login.spec.ts')],
    ]) {
      const result = await validate(files);
      expect(result.status).toBe('failed');
      expect(result.compiler.performed).toBe(false);
    }
  });

  it('rejects missing roots, file roots, invalid testDir and incompatible ancestors', async () => {
    writeFileSync(path.join(cwd, 'file'), 'not a directory');
    for (const root of [path.join(cwd, 'missing'), path.join(cwd, 'file')]) {
      expect(
        (await validateGeneratedTests({ cwd: root, testDir: 'tests', files: [file()] })).status,
      ).toBe('failed');
    }
    expect(
      (await validateGeneratedTests({ cwd, testDir: '../tests', files: [file()] })).status,
    ).toBe('failed');
    writeFileSync(path.join(cwd, 'tests'), 'not a directory');
    expect((await validate()).status).toBe('failed');
  });

  it('rejects symlinked output directories without writing through them', async () => {
    mkdirSync(path.join(cwd, 'outside'));
    symlinkSync(path.join(cwd, 'outside'), path.join(cwd, 'tests'), 'junction');
    const result = await validate();
    expect(result.status).toBe('failed');
    expect(result.compiler.performed).toBe(false);
    expect(readdirSync(path.join(cwd, 'outside'))).toEqual([]);
  });
});

describe('initial static policies', () => {
  it.each([
    ['external import', "import value from 'faker';", 'unsupported_import'],
    ['missing relative helper', "import './missing';", 'unsupported_import'],
    ['external export', "export * from 'node:fs';", 'unsupported_import'],
    ['dynamic import', "void import('@playwright/test');", 'unsupported_import'],
    ['require', "require('node:fs');", 'unsupported_import'],
    ['import equals', "import x = require('node:fs');", 'unsupported_import'],
    ['import type expression', "type X = import('node:fs');", 'unsupported_import'],
    [
      'global declaration',
      'declare global { interface Window { example: string } }',
      'type_override',
    ],
    ['reference path', '/// <reference path="../other.d.ts" />\n', 'type_override'],
    ['reference types', '/// <reference types="node" />\n', 'type_override'],
    ['reference lib', '/// <reference lib="dom" />\n', 'type_override'],
    ['no default lib', '/// <reference no-default-lib="true"/>\n', 'type_override'],
    ['no check', '// @ts-nocheck\n', 'type_suppression'],
    ['ignore', '// @ts-ignore\n', 'type_suppression'],
    ['expect error', '/* @ts-expect-error */\n', 'type_suppression'],
  ])('rejects %s before compiler dependency resolution', async (_name, prefix, code) => {
    const result = await validate([file(`${prefix}\n${validSpec}`)]);
    expect(result.status).toBe('failed');
    expect(result.compiler.performed).toBe(false);
    expect(codes(result)).toContain(code);
  });

  it('rejects wrong-case helper imports consistently across platforms', async () => {
    const result = await validate([
      file(`import './Helper';\n${validSpec}`),
      file('export {};', 'tests/helper.ts', 'helper'),
    ]);
    expect(codes(result)).toContain('unsupported_import');
  });

  it.each([
    ['missing assertion', "await page.goto('/');", 'missing_assertion'],
    [
      'comment/string assertion',
      "// expect(page).toBeTruthy();\nconst text = 'expect(page).toBeTruthy()';",
      'missing_assertion',
    ],
    ['bare expect', 'expect(page);', 'missing_assertion'],
    ['uncalled helper', 'const helper = () => expect(page).toBeTruthy();', 'missing_assertion'],
    [
      'shadowed expect',
      'const expect = (_value: unknown) => ({ toBeTruthy() {} }); expect(page).toBeTruthy();',
      'missing_assertion',
    ],
    ['constant assertion', 'expect(true).toBe(true);', 'constant_assertion'],
    [
      'arbitrary wait',
      'await page.waitForTimeout(1000); expect(page).toBeTruthy();',
      'arbitrary_wait',
    ],
    [
      'empty catch',
      "try { await page.goto('/'); } catch {} expect(page).toBeTruthy();",
      'ignored_error',
    ],
    [
      'ignored rejection',
      "await page.goto('/').catch(() => undefined); expect(page).toBeTruthy();",
      'ignored_error',
    ],
  ])('blocks %s', async (_name, body, code) => {
    installTypes();
    const result = await validate([
      file(
        `import { test, expect } from '@playwright/test'; test('case', async ({ page }) => { ${body} });`,
      ),
    ]);
    expect(result.status).toBe('failed');
    expect(codes(result)).toContain(code);
  });

  describe('assertions that run only on some paths', () => {
    const run = async (body: string): Promise<string[]> => {
      installTypes();
      return codes(
        await validate([
          file(
            `import { test, expect } from '@playwright/test';\ntest('case', async ({ page }) => {\n${body}\n});`,
          ),
        ]),
      );
    };
    const check = 'await expect(page.getByRole("button")).toBeVisible();';

    it.each([
      ['an if without else', `if (await page.isVisible('#x')) { ${check} }`],
      ['one branch only', `if (page) { ${check} } else { await page.goto('/'); }`],
      ['a loop that may not run', `for (const id of ['a'].filter(Boolean)) { ${check} }`],
      ['a while loop', `while (Math.max(0, 1) > 2) { ${check} }`],
      ['a catch clause', `try { await page.goto('/'); } catch (e) { ${check} throw e; }`],
      ['a short-circuit', `page && (await expect(page.getByRole('button')).toBeVisible());`],
      ['a ternary branch', `page ? await expect(page.getByRole('button')).toBeVisible() : null;`],
      ['a switch case', `switch (String(page)) { case 'x': ${check} }`],
      ['after an early return', `if (!page) return;\n${check}`],
      [
        'after an unconditional throw',
        `await page.goto('/');\nthrow new Error('not ready');\n${check}`,
      ],
    ])('blocks a test whose only assertion is in %s', async (_name, body) => {
      expect(await run(body)).toContain('conditional_assertion');
    });

    it.each([
      ['both branches', `if (page) { ${check} } else { ${check} }`],
      ['before a guarded return', `${check}\nif (!page) return;`],
      [
        'a literal list loop',
        `for (const role of ['button']) { await expect(page.getByRole(role)).toBeVisible(); }`,
      ],
      ['a try block', `try { ${check} } catch (e) { throw e; }`],
      ['a finally block', `try { await page.goto('/'); } finally { ${check} }`],
      ['a test.step', `await test.step('check', async () => { ${check} });`],
      ['a do-while body', `do { ${check} } while (Math.max(0, 1) > 2);`],
      ['the condition itself', `if (await expect(page).toBeTruthy()) { await page.goto('/'); }`],
    ])('accepts an assertion in %s', async (_name, body) => {
      const found = await run(body);
      expect(found).not.toContain('conditional_assertion');
      expect(found).not.toContain('missing_assertion');
    });
  });

  describe('declared blockers', () => {
    const run = async (body: string): Promise<GeneratedTestValidation> => {
      installTypes();
      return validate([
        file(
          `import { test, expect } from '@playwright/test';\ntest('case', async ({ page }) => {\n${body}\n});`,
        ),
      ]);
    };

    it('reports a leading BLOCKED throw for review instead of failing validation', async () => {
      const result = await run(
        "throw new Error('BLOCKED: the 404 error body is not documented');\nawait expect(page).toHaveURL('/');",
      );
      expect(result.status).toBe('passed');
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          code: 'qaira.validation.blocked_scenario',
          severity: 'warning',
          message: expect.stringContaining('the 404 error body is not documented'),
        }),
      ]);
    });

    it('treats a throw that is not a declared blocker as ending the path', async () => {
      const result = await run(
        "throw new Error('fixture missing');\nawait expect(page).toHaveURL('/');",
      );
      expect(codes(result)).toContain('conditional_assertion');
    });
  });

  it('does not accept an assertion in one test on behalf of another', async () => {
    installTypes();
    const result = await validate([
      file(`${validSpec}\ntest('empty', async ({ page }) => { await page.goto('/'); });`),
    ]);
    expect(codes(result).filter((code) => code === 'missing_assertion')).toHaveLength(1);
  });

  it('supports imported aliases, nested suites, not/soft/poll assertions and explicit rethrows', async () => {
    installTypes();
    const result = await validate([
      file(`import { test as scenario, expect as check } from '@playwright/test';
      scenario.describe('suite', () => { scenario('case', async ({ page }) => {
        try { await page.goto('/'); } catch (error) { throw error; }
        await page.goto('/').catch((error) => { throw error; });
        await check(page.getByRole('button')).not.toBeVisible();
        await check.soft(page.getByRole('button')).toBeVisible();
        check.poll(() => page).toBe(page);
        const text = '// @ts-ignore';
      }); });`),
    ]);
    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe('passed');
  });

  it.each(['only', 'skip', 'fixme', 'fail'])('blocks test.%s declarations', async (modifier) => {
    installTypes();
    expect(
      codes(await validate([file(validSpec.replace("test('login'", `test.${modifier}('login'`))])),
    ).toContain('disabled_test');
  });

  it('reports empty specs and non-inline callbacks without pretending to inspect them', async () => {
    installTypes();
    expect(codes(await validate([file('// no tests')]))).toContain('missing_test');
    expect(
      codes(
        await validate([
          file(
            `import { test } from '@playwright/test'; const body = () => {}; test('case', body);`,
          ),
        ]),
      ),
    ).toContain('uninspectable_test');
  });

  it('rejects suite focus, conditional skips and computed test titles', async () => {
    installTypes();
    const focused = file(
      `import { test, expect } from '@playwright/test'; test.describe.only('suite', () => { test('case', ({ page }) => expect(page).toBe(page)); });`,
    );
    expect(codes(await validate([focused]))).toContain('disabled_test');
    const skipped = file(
      validSpec.replace("await page.goto('/login');", "test.skip(true, 'precondition');"),
    );
    expect(codes(await validate([skipped]))).toContain('disabled_test');
    const computed = file(validSpec.replace("test('login'", "const title = 'login'; test(title"));
    expect(codes(await validate([computed]))).toContain('uninspectable_test');
  });

  // Defect 15: a test whose title claims more than its assertions check.
  describe('title claims the assertions do not check', () => {
    // SC-15 from examples/qa-review-demo/evidence/generated-user-login/user-login.spec.ts:
    // passes on a page with no <label> elements because getByRole({ name }) accepts the
    // placeholder as the accessible name.
    const sc15 = `import { test, expect } from '@playwright/test';
test('SC-15: All login form inputs have programmatically associated accessible labels', async ({ page }) => {
  await page.goto('/index.html');
  // Email input — accessible name "Email" (from placeholder, confirmed in a11y tree).
  await expect(
    page.getByRole('textbox', { name: 'Email' })
  ).toBeVisible();
  // Password input — accessible name "Password" (from placeholder).
  await expect(
    page.getByRole('textbox', { name: 'Password' })
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Log in' })
  ).toBeVisible();
});`;

    it('flags SC-15: a label claim checked only through computed accessible names', async () => {
      installTypes();
      const result = await validate([file(sc15)]);
      expect(result.status).toBe('passed'); // advisory, not blocking
      const claim = result.diagnostics.filter((d) => d.code === 'qaira.validation.claim_unchecked');
      expect(claim).toHaveLength(1);
      expect(claim[0]).toMatchObject({ severity: 'warning', line: 2 });
      expect(claim[0]!.message).toMatch(/label/i);
      expect(claim[0]!.message).toMatch(/placeholder/i);
    });

    it.each([
      ["await expect(page.getByLabel('Email')).toBeVisible();", 'getByLabel'],
      [
        "await expect(page.locator('label[for=\"email\"]')).toHaveText('Email');",
        'a <label for> locator',
      ],
      [
        "await expect(page.getByRole('textbox', { name: 'Email' })).toHaveAttribute('aria-labelledby', 'email-label');",
        'an aria-labelledby attribute',
      ],
      [
        "await expect(page.getByRole('textbox', { name: 'Email' })).toHaveAttribute('aria-label', 'Email');",
        'an aria-label attribute',
      ],
    ])('accepts a label claim backed by real association: %s (%s)', async (assertion) => {
      installTypes();
      const spec = `import { test, expect } from '@playwright/test';
test('S1: inputs have associated labels', async ({ page }) => {
  await page.goto('/');
  ${assertion}
});`;
      expect(codes(await validate([file(spec)]))).not.toContain('claim_unchecked');
    });

    it('flags a state claim checked only for visibility', async () => {
      installTypes();
      const spec = `import { test, expect } from '@playwright/test';
test('S2: valid login redirects to the dashboard and greets the user', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading')).toBeVisible();
});`;
      const result = await validate([file(spec)]);
      const claim = result.diagnostics.find((d) => d.code === 'qaira.validation.claim_unchecked');
      expect(claim?.severity).toBe('warning');
      expect(claim?.message).toMatch(/only check(s)? visibility/i);
    });

    it('does not flag a state claim that is asserted', async () => {
      installTypes();
      const spec = `import { test, expect } from '@playwright/test';
test('S2: valid login redirects to the dashboard', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/dashboard/);
});`;
      expect(codes(await validate([file(spec)]))).not.toContain('claim_unchecked');
    });

    it('does not flag a plain visibility title', async () => {
      installTypes();
      const spec = `import { test, expect } from '@playwright/test';
test('S3: the login form is shown', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();
});`;
      expect(codes(await validate([file(spec)]))).not.toContain('claim_unchecked');
    });
  });

  it('blocks promises that are not awaited, wherever they come from', async () => {
    installTypes();
    const result = await validate([
      file(`import { test, expect } from '@playwright/test';
test('case', async ({ page }) => {
  page.goto('/');
  expect(page.getByRole('button')).toBeVisible();
  (page.getByRole('link').click());
  ['/a', '/b'].map(async (url) => { await page.goto(url); });
  page.goto('/').catch((error) => { throw error; });
  helper(page);
  await expect(page.getByRole('heading')).toHaveText('Home');
});
async function helper(page: { goto(url: string): Promise<void> }): Promise<void> {
  await page.goto('/');
}`),
    ]);
    expect(result.status).toBe('failed');
    const unawaited = result.diagnostics.filter(
      (item) => item.code === 'qaira.validation.unawaited_promise',
    );
    expect(unawaited.map((item) => item.line)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(unawaited.every((item) => item.severity === 'error')).toBe(true);
  });

  it('accepts awaited, returned, stored and synchronous calls', async () => {
    installTypes();
    const result = await validate([
      file(`import { test, expect } from '@playwright/test';
test('case', async ({ page }) => {
  await page.goto('/');
  await Promise.all([page.goto('/a'), page.getByRole('link').click()]);
  const navigation = page.goto('/b');
  let later: Promise<void>;
  later = page.goto('/c');
  await navigation;
  await later;
  expect(1 + 1).toBe(2);
  await expect(page.getByRole('heading')).toHaveText('Home');
});
test('returns its promise', ({ page }) => page.goto('/'));`),
    ]);
    expect(codes(result)).not.toContain('unawaited_promise');
  });

  it('keeps heuristic quality findings advisory and source-located', async () => {
    installTypes();
    const result = await validate([
      file(`import { test, expect } from '@playwright/test';
      test('case', ({ page }) => { expect(page.getByRole('button').first()).toBeDefined(); const id = Math.random() + Date.now(); });`),
    ]);
    expect(result.status).toBe('passed');
    expect(codes(result)).toEqual(
      expect.arrayContaining(['weak_assertion', 'positional_locator', 'uncontrolled_data']),
    );
    expect(
      result.diagnostics.every((item) => item.severity === 'warning' && item.line !== undefined),
    ).toBe(true);
  });
});

// Live test: a generated API suite hard-coded its base URL, and the natural fix
// — `process.env.BASE_URL ?? '…'` — failed this check ("Cannot find name
// 'process'") because projects rarely install @types/node. Playwright always
// runs on Node, so `process.env` must type-check either way.
describe('generated-test compiler — process.env', () => {
  const envSpec = `import { test, expect } from '@playwright/test';
const base = process.env.BASE_URL ?? 'http://localhost:3000';
test('login', async ({ page }) => {
  await page.goto(base + '/login');
  await expect(page.getByRole('button')).toBeVisible();
});`;

  /** Hide any @types/node, including one in an ancestor node_modules. */
  function withoutNodeTypes(): void {
    const originalFileExists = ts.sys.fileExists;
    vi.spyOn(ts.sys, 'fileExists').mockImplementation((name) =>
      /node_modules[/\\]@types[/\\]node(?:[/\\]|$)/u.test(name) ? false : originalFileExists(name),
    );
  }

  it('type-checks process.env without @types/node installed', async () => {
    installTypes();
    withoutNodeTypes();
    const result = await validate([file(envSpec)]);
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('uses the project’s @types/node when installed, without a duplicate declaration', async () => {
    installTypes();
    const nodeTypes = path.join(cwd, 'node_modules', '@types', 'node');
    mkdirSync(nodeTypes, { recursive: true });
    writeFileSync(
      path.join(nodeTypes, 'package.json'),
      JSON.stringify({ name: '@types/node', types: 'index.d.ts' }),
    );
    writeFileSync(
      path.join(nodeTypes, 'index.d.ts'),
      'declare var process: { env: Record<string, string | undefined>; cwd(): string };\n',
    );
    const result = await validate([file(envSpec)]);
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('still rejects other Node globals without @types/node', async () => {
    installTypes();
    withoutNodeTypes();
    const result = await validate([file(envSpec.replace('process.env.BASE_URL', 'process.cwd()'))]);
    expect(result.status).toBe('failed');
  });
});
