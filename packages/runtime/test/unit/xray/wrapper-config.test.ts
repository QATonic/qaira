import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  discardCaptureFiles,
  materializeWrapperConfig,
  resolveUserConfig,
} from '../../../src/xray/wrapper-config.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-wrap-'));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('resolveUserConfig', () => {
  it('finds playwright.config.ts', () => {
    const p = path.join(cwd, 'playwright.config.ts');
    writeFileSync(p, 'export default {}', 'utf-8');
    expect(resolveUserConfig(cwd)).toBe(p);
  });

  it('returns null when the project has no playwright config', () => {
    expect(resolveUserConfig(cwd)).toBeNull();
  });
});

describe('materializeWrapperConfig — extends a user config', () => {
  it('writes a .ts wrapper to the PROJECT ROOT importing the sibling .ts config', () => {
    const userCfgPath = path.join(cwd, 'playwright.config.ts');
    const userCfgContent =
      'export default { testDir: "./tests", webServer: { command: "node server.mjs" }, use: { baseURL: "u" } }';
    writeFileSync(userCfgPath, userCfgContent, 'utf-8');

    const xrayDir = path.join(cwd, '.qaira', 'xray');
    const harPath = path.join(xrayDir, 'run.har');
    const out = materializeWrapperConfig({
      cwd,
      xrayDir,
      harPath,
      level: 'summary',
      testDir: 'tests',
    });

    // Written to the ROOT (beside the user config) so relative paths in the
    // user config (webServer, globalSetup, testDir) resolve normally; .ts user
    // config → .ts wrapper so Playwright's loader transpiles both.
    expect(out.configPath).toBe(path.join(cwd, '.qaira-xray.pw.config.ts'));
    expect(out.cleanupPath).toBe(out.configPath);
    expect(existsSync(out.configPath)).toBe(true);

    const src = readFileSync(out.configPath, 'utf-8');
    // Sibling import (extensionless for .ts), recordHar merged. No testDir
    // override needed now — the wrapper sits beside the config it extends.
    expect(src).toMatch(/import base from ['"]\.\/playwright\.config['"]/);
    expect(src).toContain('recordHar');
    expect(src).toContain('contextOptions');

    // HARD RULE #10: the user's playwright.config is byte-for-byte unchanged.
    expect(readFileSync(userCfgPath, 'utf-8')).toBe(userCfgContent);
    expect(out.env.QAIRA_XRAY_HAR_PATH).toBe(harPath);
  });

  it('emits an explicit .mjs sibling specifier when the user config is .mjs', () => {
    writeFileSync(path.join(cwd, 'playwright.config.mjs'), 'export default {}', 'utf-8');
    const xrayDir = path.join(cwd, '.qaira', 'xray');
    const out = materializeWrapperConfig({
      cwd,
      xrayDir,
      harPath: path.join(xrayDir, 'r.har'),
      level: 'summary',
    });
    expect(out.configPath).toBe(path.join(cwd, '.qaira-xray.pw.config.mjs'));
    const src = readFileSync(out.configPath, 'utf-8');
    expect(src).toMatch(/import base from ['"]\.\/playwright\.config\.mjs['"]/);
  });
});

describe('materializeWrapperConfig — no user config', () => {
  it('synthesizes a standalone .mjs wrapper with recordHar + env-anchored testDir', () => {
    const xrayDir = path.join(cwd, '.qaira', 'xray');
    const out = materializeWrapperConfig({
      cwd,
      xrayDir,
      harPath: path.join(xrayDir, 'r.har'),
      level: 'full',
    });
    expect(out.configPath).toBe(path.join(cwd, '.qaira-xray.pw.config.mjs'));
    expect(out.env.QAIRA_XRAY_USER_CONFIG).toBe('');
    const src = readFileSync(out.configPath, 'utf-8');
    expect(src).not.toContain('import base'); // nothing to extend
    expect(src).toContain('recordHar');
    expect(src).toContain('QAIRA_XRAY_TESTDIR');
  });
});

describe('materializeWrapperConfig — one HAR per test (live finding O2)', () => {
  it('gives every context its own HAR path and records which test it belongs to', () => {
    writeFileSync(path.join(cwd, 'playwright.config.ts'), 'export default {}', 'utf-8');
    const xrayDir = path.join(cwd, '.qaira', 'xray');
    const out = materializeWrapperConfig({
      cwd,
      xrayDir,
      harPath: path.join(xrayDir, 'run1.har'),
      level: 'summary',
    });
    expect(out.harMapPath).toBe(path.join(xrayDir, 'run1.hars.ndjson'));
    expect(out.env.QAIRA_XRAY_HAR_MAP).toBe(out.harMapPath);
    expect(out.env.QAIRA_XRAY_HAR_DIR).toBe(path.join(xrayDir, 'run1.hars'));
    const src = readFileSync(out.configPath, 'utf-8');
    // A getter is evaluated per test by Playwright's test-scoped context
    // options fixture, so each test gets a fresh path instead of one shared HAR
    // that every context overwrites on close.
    expect(src).toContain("Object.defineProperty(contextOptions, 'recordHar'");
    expect(src).toContain('test.info()');
    expect(src).not.toMatch(/recordHar: \{ path: harPath/);
  });

  it('does the same for the standalone wrapper', () => {
    const xrayDir = path.join(cwd, '.qaira', 'xray');
    const out = materializeWrapperConfig({
      cwd,
      xrayDir,
      harPath: path.join(xrayDir, 'run2.har'),
      level: 'summary',
    });
    const src = readFileSync(out.configPath, 'utf-8');
    expect(src).toContain("Object.defineProperty(contextOptions, 'recordHar'");
    expect(out.harMapPath).toBe(path.join(xrayDir, 'run2.hars.ndjson'));
  });
});

// Redaction corpus follow-up: the raw HARs (full bodies, cookies) and the
// step sidecar (typed values) stayed in .qaira/xray after ingest.
describe('discardCaptureFiles', () => {
  it("deletes a run's HARs, HAR map and step sidecar, and nothing else", () => {
    const xrayDir = path.join(cwd, '.qaira', 'xray');
    const out = materializeWrapperConfig({
      cwd,
      xrayDir,
      harPath: path.join(xrayDir, 'RUN9.har'),
      level: 'full',
    });
    const harDir = out.env.QAIRA_XRAY_HAR_DIR!;
    mkdirSync(harDir, { recursive: true });
    writeFileSync(path.join(harDir, '1-1.har'), '{}');
    writeFileSync(path.join(xrayDir, 'RUN9.har'), '{}');
    writeFileSync(out.harMapPath, '{}');
    writeFileSync(out.stepsPath, '{}');
    writeFileSync(path.join(xrayDir, 'OTHER.har'), '{}');
    discardCaptureFiles(out, path.join(xrayDir, 'RUN9.har'));
    expect(existsSync(harDir)).toBe(false);
    expect(existsSync(path.join(xrayDir, 'RUN9.har'))).toBe(false);
    expect(existsSync(out.harMapPath)).toBe(false);
    expect(existsSync(out.stepsPath)).toBe(false);
    expect(existsSync(path.join(xrayDir, 'OTHER.har'))).toBe(true);
  });
});
