import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['test/setup-audit-key.ts'],
    include: ['test/**/*.test.ts'],
    // Prompt/golden suites are CPU-light but fan out across many small files.
    // Cap the pool so Windows does not time out while starting a burst of fork
    // workers after another workspace package has just completed a stress run.
    maxWorkers: 4,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts', 'src/**/index.ts'],
      // TestingStrategy.md §4 — skills ≥ 70% (goldens cover prompt
      // quality; we just want to lock in schema + confidence-fn cov).
      thresholds: {
        lines: 70,
        statements: 70,
        functions: 70,
        branches: 65,
      },
    },
  },
});
