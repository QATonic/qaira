import { defineConfig } from 'vitest/config';

// `pnpm bench`: the seeded-app benchmark (v0.6 exit gate). Kept out of
// `pnpm test` — it drives real browsers against examples/benchmark/acme-shop.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'node',
    setupFiles: ['test/setup-audit-key.ts'],
    include: ['test/benchmark/**/*.benchmark.ts'],
    // Scenarios share one app port range and the app's node_modules: one at a time.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
