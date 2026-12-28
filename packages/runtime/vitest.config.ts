import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['test/setup-audit-key.ts'],
    include: ['test/**/*.test.ts'],
    // Subprocess-heavy tests (snapshot-capture, page-capture, playwright
    // adapter) run 2-4 spawned children in sequence. On Windows under
    // `pnpm -r test` (parallel workspace runners), tmpdir contention +
    // subprocess startup overhead pushes the slowest cases past the 5s
    // default. 30s is well clear of any realistic upper bound while
    // still failing fast on a stuck child.
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts', 'src/**/index.ts', 'src/**/types.ts'],
      // TestingStrategy.md §4 — runtime ≥ 85% statement coverage.
      // Branches lag because of fail-safe `?.` chains around optional
      // adapter fields; lines/funcs are the primary signal.
      thresholds: {
        lines: 85,
        statements: 85,
        functions: 85,
        branches: 75,
      },
    },
  },
});
