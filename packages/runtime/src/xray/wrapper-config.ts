import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { XrayError, type XrayCaptureLevel } from '@qaira/shared';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the shipped step-reporter asset across build layouts (mirrors
 * healing/page-capture.ts). tsup bundles src/xray/index.ts → dist/xray/index.js,
 * so `here` is dist/xray/ in production.
 */
function stepReporterPath(): string {
  const candidates = [
    path.resolve(here, 'scripts', 'xray-step-reporter.mjs'), // dist/xray/scripts
    path.resolve(here, 'xray', 'scripts', 'xray-step-reporter.mjs'),
    path.resolve(here, '..', 'xray', 'scripts', 'xray-step-reporter.mjs'),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[0]!;
}

// Materialize a Qaira-owned wrapper Playwright config under `.qaira/xray/` that
// extends the user's config with `recordHar` so every test is captured with
// ZERO test-file edits (hard rule #10 — the user's config is never modified).
//
// CRITICAL: the wrapper STATICALLY imports the user's config via a relative
// path and is itself passed to `playwright test --config`. Playwright's own
// TS-aware loader transpiles the wrapper AND resolves its import — so a
// TypeScript user config (the common case) is loaded correctly, including
// `webServer`, `baseURL`, `projects`, and every `use` option. (An earlier
// approach dynamically imported the config in plain Node, which silently
// dropped all of those for `.ts` configs and broke the user's tests.)

/** Common Playwright config filenames, in resolution order. */
const USER_CONFIG_NAMES = [
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
];

/** Find the user's playwright config in cwd, or null if they have none. */
export function resolveUserConfig(cwd: string): string | null {
  for (const name of USER_CONFIG_NAMES) {
    const p = path.join(cwd, name);
    if (existsSync(p)) return p;
  }
  return null;
}

export interface MaterializeWrapperOptions {
  cwd: string;
  /** Absolute directory for xray artifacts, typically `.qaira/xray`. */
  xrayDir: string;
  /** Absolute path the run's HAR should be written to. */
  harPath: string;
  level: XrayCaptureLevel;
  /**
   * The user's test directory (Qaira `testing.testDir`, default `tests`). Used
   * only for the no-user-config standalone case; when extending a user config,
   * its own `testDir` is inherited (the wrapper sits beside it, so it resolves
   * correctly).
   */
  testDir?: string;
}

export interface MaterializedWrapper {
  /** Absolute path to the generated wrapper config (pass via `--config`). */
  configPath: string;
  /** Env vars to set on the Playwright subprocess. */
  env: Record<string, string>;
  /**
   * Path the caller MUST delete after the run. The wrapper is written to the
   * project ROOT (beside the user's config) so Playwright resolves every
   * relative path in the user's config — `webServer.command`, `globalSetup`,
   * `testDir`, … — exactly as it would normally. It's a Qaira-owned new file
   * that exists only for the run's duration, then is removed.
   */
  cleanupPath: string;
  /**
   * Absolute path to the step-reporter the adapter must add to `--reporter`
   * (alongside `json`). The built-in json reporter omits per-step timings, so
   * this reporter emits the `pw:api` step windows xray needs for attribution.
   */
  stepReporterPath: string;
  /** Absolute path the step sidecar is written to (read by step-windows). */
  stepsPath: string;
  /**
   * Absolute path of the NDJSON map the wrapper appends one
   * `{har, testId, retry}` line to per test HAR (read by CaptureSession).
   */
  harMapPath: string;
}

/**
 * Shared wrapper source that defines `contextOptions.recordHar` as a GETTER.
 * recordHar writes its file when a context closes, so one static path meant
 * every test's context overwrote the previous test's HAR and only the last
 * test per worker kept its traffic. Playwright's test-scoped
 * `_combinedContextOptions` fixture spreads `contextOptions` once per test,
 * which calls the getter once per test: each test gets its own HAR, and a map
 * line records which test (and retry) it belongs to, keyed exactly like the
 * step reporter's `<basename>::<describe › title>` test id.
 */
function recordHarGetterSource(baseContextOptions: string): string {
  return `const harPath = process.env.QAIRA_XRAY_HAR_PATH;
const harDir = process.env.QAIRA_XRAY_HAR_DIR;
const harMap = process.env.QAIRA_XRAY_HAR_MAP;
const level = process.env.QAIRA_XRAY_LEVEL ?? 'summary';
const harContent = level === 'headers' ? 'omit' : 'embed';

let harSeq = 0;
function recordHarForTest() {
  if (!harDir || !harMap) return { path: harPath, content: harContent, mode: 'full' };
  let testId = '';
  let retry = 0;
  try {
    const info = test.info();
    testId = path.basename(info.file) + '::' + info.titlePath.slice(1).join(' › ');
    retry = info.retry;
  } catch {
    // Outside a test (e.g. a context opened in beforeAll): left unmapped and
    // attributed by time instead.
  }
  harSeq += 1;
  const har = path.join(harDir, process.pid + '-' + harSeq + '.har');
  try {
    mkdirSync(harDir, { recursive: true });
    appendFileSync(harMap, JSON.stringify({ har, testId, retry }) + '\\n', 'utf-8');
  } catch {
    // Capture is best-effort; never fail the user's test over the map.
  }
  return { path: har, content: harContent, mode: 'full' };
}

const contextOptions = { ...(${baseContextOptions}) };
Object.defineProperty(contextOptions, 'recordHar', {
  enumerable: true,
  configurable: true,
  get: recordHarForTest,
});
`;
}

/** Build the wrapper source for a project that HAS a user config to extend. */
function wrapperWithUserConfig(spec: string): string {
  return `// AUTO-GENERATED by Qaira xray — temporary; deleted after the run. Extends your
// playwright config with recordHar so Qaira can capture network traffic. Your
// config is never modified. This file sits beside your config so all relative
// paths in it (webServer, globalSetup, testDir, …) resolve normally.
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { test } from '@playwright/test';
import base from ${JSON.stringify(spec)};

const baseConfig = base && base.default ? base.default : base;

${recordHarGetterSource(
  'baseConfig && baseConfig.use && baseConfig.use.contextOptions ? baseConfig.use.contextOptions : {}',
)}
export default {
  ...baseConfig,
  use: {
    ...(baseConfig && baseConfig.use ? baseConfig.use : {}),
    contextOptions,
  },
};
`;
}

/** Build the wrapper source for a project with NO user config (synthesize one). */
function wrapperStandalone(): string {
  return `// AUTO-GENERATED by Qaira xray — do not edit. No user playwright config was
// found, so this is a minimal config with recordHar enabled.
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { test } from '@playwright/test';

const cwd = process.env.QAIRA_XRAY_CWD ?? process.cwd();
const testDirRel = process.env.QAIRA_XRAY_TESTDIR ?? 'tests';

${recordHarGetterSource('{}')}
export default {
  testDir: path.isAbsolute(testDirRel) ? testDirRel : path.resolve(cwd, testDirRel),
  use: { contextOptions },
};
`;
}

/** The root-level filename Qaira writes the temporary wrapper config to. */
const WRAPPER_BASENAME = '.qaira-xray.pw.config';

/**
 * Write the temporary wrapper config to the PROJECT ROOT (beside the user's
 * playwright config) and return the path + env + a cleanupPath the caller must
 * delete after the run. When the user has a config, the wrapper extends it via a
 * static relative import (`./playwright.config`), which Playwright's loader
 * transpiles + resolves — so a `.ts` config and all its relative paths
 * (webServer, globalSetup, testDir) work exactly as in a normal run. With no
 * user config, a minimal standalone config is synthesized.
 *
 * Rule #10: the user's own config is never modified. The wrapper is a NEW
 * Qaira-owned file that exists only for the run's duration.
 */
export function materializeWrapperConfig(opts: MaterializeWrapperOptions): MaterializedWrapper {
  mkdirSync(opts.xrayDir, { recursive: true });
  const userConfig = resolveUserConfig(opts.cwd);

  let source: string;
  let ext: string;
  if (userConfig !== null) {
    const userExt = path.extname(userConfig); // .ts / .js / .mjs / .cjs
    // Match the wrapper extension to the user config so Playwright's loader
    // applies the same module semantics. A .ts user config → .ts wrapper.
    ext = userExt === '.cjs' ? '.cjs' : userExt;
    // The wrapper sits in the SAME directory as the user config, so the import
    // is a sibling. Extensionless for .ts/.js (loader resolves); explicit for
    // .mjs/.cjs (ESM/CJS need the extension).
    const baseName = path.basename(userConfig).replace(/\.[^.]+$/, '');
    const spec =
      userExt === '.mjs' || userExt === '.cjs' ? `./${baseName}${userExt}` : `./${baseName}`;
    source = wrapperWithUserConfig(spec);
  } else {
    ext = '.mjs';
    source = wrapperStandalone();
  }

  const configPath = path.join(opts.cwd, `${WRAPPER_BASENAME}${ext}`);
  try {
    writeFileSync(configPath, source, 'utf-8');
  } catch (err) {
    throw new XrayError({
      code: 'qaira.xray.config_resolve_failed',
      message: 'Failed to write the xray wrapper Playwright config.',
      detail: `Could not write ${configPath}.`,
      cause: err,
    });
  }

  const runBase = path.basename(opts.harPath, '.har');
  const stepsPath = path.join(opts.xrayDir, `${runBase}.steps.ndjson`);
  const harMapPath = path.join(opts.xrayDir, `${runBase}.hars.ndjson`);
  return {
    configPath,
    cleanupPath: configPath,
    stepReporterPath: stepReporterPath(),
    stepsPath,
    harMapPath,
    env: {
      QAIRA_XRAY_USER_CONFIG: userConfig ?? '',
      QAIRA_XRAY_HAR_PATH: opts.harPath,
      QAIRA_XRAY_HAR_DIR: path.join(opts.xrayDir, `${runBase}.hars`),
      QAIRA_XRAY_HAR_MAP: harMapPath,
      QAIRA_XRAY_LEVEL: opts.level,
      QAIRA_XRAY_CWD: opts.cwd,
      QAIRA_XRAY_TESTDIR: opts.testDir ?? 'tests',
      QAIRA_XRAY_STEPS_PATH: stepsPath,
    },
  };
}

/**
 * Delete a run's raw capture files once ingested: the HARs (complete bodies
 * and cookies) and the step sidecar (titles carry typed values). Only the
 * redacted rows in the database are kept — secrets must not stay on disk
 * (spec §5.4; the redaction corpus). Safe to call when some never existed.
 *
 * @param wrapper The run's materialized wrapper (its HAR dir, map and sidecar).
 * @param harPath The run-wide HAR path.
 */
export function discardCaptureFiles(
  wrapper: Pick<MaterializedWrapper, 'env' | 'harMapPath' | 'stepsPath'>,
  harPath: string,
): void {
  const targets = [
    harPath,
    wrapper.harMapPath,
    wrapper.stepsPath,
    wrapper.env['QAIRA_XRAY_HAR_DIR'],
  ];
  for (const target of targets) {
    if (target !== undefined && target.length > 0) {
      rmSync(target, { recursive: true, force: true });
    }
  }
}
