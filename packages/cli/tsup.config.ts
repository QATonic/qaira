import { defineConfig } from 'tsup';

export default defineConfig({
  // The validation worker is its own entry so loading it in a worker thread never
  // starts the CLI; the runtime looks for it at dist/validation/worker.js.
  entry: {
    index: 'src/index.ts',
    'config-schema': 'src/config-schema.ts',
    'validation/worker': 'src/validation-worker.ts',
  },
  format: ['esm'],
  target: 'node22',
  dts: true,
  clean: true,
  // No source maps in the shipped bundle: a .js.map lets anyone
  // reconstruct the original TypeScript, which would leak the source
  // of an otherwise-bundled, source-free npm package. Local debugging
  // can re-enable this; the published artifact must not carry it.
  sourcemap: false,
  // Command implementations are dynamically imported so `--help` and
  // `--version` only parse the lightweight bootstrap chunk.
  splitting: true,
  treeshake: true,
  banner: {
    js: '#!/usr/bin/env node',
  },
  // For the published `qaira` package on npm, bundle the workspace
  // packages (@qaira/runtime, @qaira/shared, @qaira/skills) into the
  // single dist/index.js. This is the v0.1 simplification: one
  // shippable npm package. The internal workspace packages stay
  // private and unpublished. Once we hit a multi-consumer story
  // (the cloud worker, an SDK, etc.) we'll split them out.
  noExternal: [/^@qaira\//],
  // Keep heavy or native deps external — they MUST come from npm at
  // install time:
  //  - typescript: ~30MB; the healing module loads it via the
  //    compiler API at runtime (W5-T2). Bundling it generates
  //    dynamic-require shims that fail under pure ESM.
  //  (SQLite is Node's built-in node:sqlite now — no native dep to externalize.)
  //  - @anthropic-ai/sdk + @modelcontextprotocol/sdk + openai: large,
  //    all expose CommonJS interop boundaries that esbuild stumbles on.
  external: [
    'typescript',
    '@anthropic-ai/sdk',
    'openai',
    '@modelcontextprotocol/sdk',
    'pixelmatch',
    'pngjs',
  ],
  // node:sqlite (Node's built-in) is loaded via createRequire in the storage
  // adapter, so esbuild never tries to bundle it — no special handling needed.
});
