import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Cold-start guard: xray must stay OUT of the main runtime barrel so importing
// `@qaira/runtime` (which `qaira test`/`run` do on every invocation) never pulls
// in the xray subsystem. The adapter loads it via a dynamic `import()` only when
// `--xray` is active. If someone adds `export * from './xray/...'` to the main
// index, this test fails and the cold-start budget regression is caught early.

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeSrc = path.resolve(here, '..', '..', '..', 'src');

describe('xray lazy-import discipline', () => {
  it('the main runtime barrel does not statically export xray', () => {
    const barrel = readFileSync(path.join(runtimeSrc, 'index.ts'), 'utf-8');
    expect(barrel).not.toMatch(/from ['"]\.\/xray\//);
  });

  it('the adapter loads xray via dynamic import, not a static import', () => {
    const adapter = readFileSync(
      path.join(runtimeSrc, 'execution', 'playwright-adapter.ts'),
      'utf-8',
    );
    // No top-level `import ... from '../xray/...'` (a value import would bundle it).
    expect(adapter).not.toMatch(/^import .*from ['"]\.\.\/xray\//m);
    // But it DOES dynamically import it when capture is active.
    expect(adapter).toMatch(/await import\(['"]\.\.\/xray\/index\.js['"]\)/);
  });
});
