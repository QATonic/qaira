import { defineConfig } from 'vitest/config';

export default defineConfig({
  esbuild: {
    // The Ink TUI lives in .tsx files; vitest's default esbuild
    // transformer needs JSX configured to compile them. Match the
    // tsconfig setting so test + build agree.
    jsx: 'automatic',
  },
  test: {
    environment: 'node',
    setupFiles: ['test/setup-audit-key.ts'],
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
    // Coverage instrumentation plus Windows subprocess startup can push the
    // slowest spawned-binary and snapshot-classification cases past 30s.
    // Keep a bounded timeout while allowing instrumented runs to complete.
    testTimeout: 120_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: ['src/**/*.d.ts', 'src/**/index.ts'],
      // TestingStrategy.md §4 — cli ≥ 80% (E2E + integration cover UX).
      thresholds: {
        lines: 80,
        statements: 80,
        functions: 80,
        branches: 70,
      },
    },
  },
});
