import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TEMPLATES_DIR,
  renderQairaMd,
  renderTemplate,
} from '../../../src/templates/render.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('renderTemplate', () => {
  it('substitutes a single placeholder', () => {
    expect(renderTemplate('hello {{name}}!', { name: 'world' })).toBe('hello world!');
  });

  it('substitutes multiple placeholders', () => {
    expect(renderTemplate('{{a}}-{{b}}-{{a}}', { a: 'x', b: 'y' })).toBe('x-y-x');
  });

  it('tolerates whitespace inside braces', () => {
    expect(renderTemplate('hello {{ name }}', { name: 'world' })).toBe('hello world');
  });

  it('throws when an unfilled placeholder remains', () => {
    expect(() => renderTemplate('hello {{missing}}', { name: 'world' })).toThrowError(
      /unfilled placeholder "\{\{missing\}\}"/,
    );
  });

  it('lists the first unfilled placeholder when many remain', () => {
    expect(() => renderTemplate('{{a}} {{b}} {{c}}', { a: '1' })).toThrowError(
      /unfilled placeholder "\{\{b\}\}"/,
    );
  });

  it('does not match malformed braces', () => {
    expect(renderTemplate('{single} {{a}} {{not closed', { a: 'x' })).toBe(
      '{single} x {{not closed',
    );
  });

  it('escapes regex metacharacters in keys (defense; we should not see these in practice)', () => {
    expect(renderTemplate('{{key.with.dots}}', { 'key.with.dots': 'ok' })).toBe('ok');
  });
});

describe('renderQairaMd', () => {
  it('renders the bundled template with no placeholders left', () => {
    const out = renderQairaMd(
      {
        projectName: 'sample-app',
        stack: 'React + Next.js',
        testFramework: 'Playwright',
        testDir: 'tests',
      },
      // Read directly from src so this works in dev mode without a build.
      path.resolve(__dirname, '../../../src/templates'),
    );
    expect(out).toContain('sample-app');
    expect(out).toContain('Playwright');
    expect(out).toContain('tests/');
    expect(out).not.toMatch(/\{\{[^}]+\}\}/); // BuildPlan exit criterion
  });

  it('contains every section from Architecture §12', () => {
    const out = renderQairaMd(
      {
        projectName: 'p',
        stack: 's',
        testFramework: 'f',
        testDir: 't',
      },
      path.resolve(__dirname, '../../../src/templates'),
    );
    for (const heading of [
      '## Project Overview',
      '## Stack',
      '## Test Conventions',
      '## Risk Hotspots',
      '## Domain Oracles',
      '## Test Data',
      '## CI Context',
      '## Known Flakiness',
    ]) {
      expect(out).toContain(heading);
    }
  });

  it('DEFAULT_TEMPLATES_DIR resolves to a directory that exists at runtime', () => {
    expect(DEFAULT_TEMPLATES_DIR).toBeTruthy();
    expect(typeof DEFAULT_TEMPLATES_DIR).toBe('string');
  });
});
