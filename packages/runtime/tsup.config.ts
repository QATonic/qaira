import { defineConfig } from 'tsup';

export default defineConfig({
  // Two entries: the main runtime API + the test-helpers subpath used by
  // other packages' tests (e.g. `import { MockLlmClient } from
  // '@qaira/runtime/test-helpers'`).
  entry: {
    index: 'src/index.ts',
    'test-helpers/index': 'src/test-helpers/index.ts',
    // xray is a SEPARATE entry so it's lazy-importable via `@qaira/runtime/xray`
    // and never pulled into the main runtime bundle — keeps `qaira test` cold
    // start under budget when xray isn't used.
    'xray/index': 'src/xray/index.ts',
    // The validation worker runs the compiler in a worker thread under memory and
    // time limits; validationWorkerPath() finds it at dist/validation/worker.js.
    'validation/worker': 'src/validation/worker.ts',
  },
  format: ['esm'],
  target: 'node20',
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  // The healing layer's W5-T2 `applyLocatorFix` parses patched TS
  // via the TypeScript compiler API to confirm syntactic validity
  // per the BuildPlan. Bundling `typescript` into our ESM output
  // produces dynamic-require shims that fail at runtime under pure
  // ESM, so we mark it external — consumers (CLI) declare it as a
  // dependency.
  external: ['typescript'],
});
