import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type LocatorFix } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { applyLocatorFix, extractLocatorToken } from '../../../src/healing/apply-locator-fix.js';
import { Storage } from '../../../src/storage/db.js';

let tmpDir: string;
let storage: Storage;
let auditLogger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-heal-'));
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'fix', '{}', 'healing', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-07T00:00:00Z', '2026-05-07T00:00:00Z');
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const SAMPLE_SPEC = `import { test, expect } from '@playwright/test';

test('S1: signs up', async ({ page }) => {
  await page.goto('/signup');
  await page.getByTestId('signup-email').fill('a@qaira.test');
  await page.getByTestId('signup-password').fill('Pass123!');
  await page.getByTestId('signup-submit').click();
  await expect(page).toHaveURL(/\\/dashboard/);
});
`;

const SAMPLE_HTML =
  '<form data-testid="signup-form">' +
  '<input data-testid="signup-email" />' +
  '<input data-testid="signup-password" />' +
  '<button data-testid="submit-signup">Create account</button>' +
  '</form>';

function selectorUpdatedFix(over: Partial<LocatorFix> = {}): LocatorFix {
  return {
    oldLocator: "page.getByTestId('signup-submit')",
    newLocator: "page.getByTestId('submit-signup')",
    fixKind: 'selector_updated',
    confidence: 0.94,
    reasoning: 'testid drift',
    candidatesConsidered: [],
    ...over,
  };
}

function writeSpec(contents: string = SAMPLE_SPEC): string {
  const file = path.join(tmpDir, 'tests', 'auth', 'signup.spec.ts');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
  return file;
}

// ── Happy path ───────────────────────────────────────────────────────

describe('applyLocatorFix — happy path', () => {
  it('writes the patched file and audits artifact.updated', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix(),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(true);
    expect(result.reason).toBeNull();

    // File now contains the new locator.
    const written = readFileSync(file, 'utf-8');
    expect(written).toContain("page.getByTestId('submit-signup')");
    expect(written).not.toContain("page.getByTestId('signup-submit')");

    // Audit trail recorded.
    const row = storage.db
      .prepare(
        "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
      )
      .get(workflowId) as { payload_json: string };
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    expect(payload['kind']).toBe('locator_fix');
    expect(payload['oldLocator']).toBe("page.getByTestId('signup-submit')");
    expect(payload['newLocator']).toBe("page.getByTestId('submit-signup')");
    expect(payload['fixKind']).toBe('selector_updated');
    expect(payload['confidence']).toBe(0.94);
  });

  it('preserves the rest of the file byte-for-byte except the locator swap', () => {
    const file = writeSpec();
    const before = readFileSync(file, 'utf-8');
    applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix(),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    const after = readFileSync(file, 'utf-8');
    // Difference is exactly the swap (signup-submit → submit-signup).
    expect(after).toBe(before.replace('signup-submit', 'submit-signup'));
  });

  it('respects dryRun: returns newContents but does NOT write or audit', () => {
    const file = writeSpec();
    const before = readFileSync(file, 'utf-8');
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix(),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
      dryRun: true,
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBeNull();
    expect(result.newContents).toContain("page.getByTestId('submit-signup')");

    // File untouched.
    expect(readFileSync(file, 'utf-8')).toBe(before);
    // No audit.
    const count = storage.db
      .prepare(
        "SELECT COUNT(*) as c FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
      )
      .get(workflowId) as { c: number };
    expect(count.c).toBe(0);
  });
});

// ── Rejection paths ─────────────────────────────────────────────────

describe('applyLocatorFix — rejection paths', () => {
  it('refuses no_fix_found verdicts before reading the file', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({ fixKind: 'no_fix_found' }),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('no_fix_kind');
    expect(result.oldContents).toBeNull();
  });

  it('refuses wait_added (not a locator substring swap) before touching the file', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({ fixKind: 'wait_added' }),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    // A naive substring swap would mangle a wait_added fix — must reject.
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('no_fix_kind');
    expect(result.detail).toMatch(/substring swap/i);
    expect(result.oldContents).toBeNull();
  });

  it('refuses structure_changed (not a locator substring swap)', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({ fixKind: 'structure_changed' }),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('no_fix_kind');
  });

  it('still applies alternative_strategy (a valid locator swap kind)', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({ fixKind: 'alternative_strategy' }),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(true);
  });

  it('rejects when oldLocator does not appear in the file', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({ oldLocator: "page.getByTestId('does-not-exist')" }),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('old_locator_not_found');
  });

  it('refuses publication when the source changed after a validated preview', () => {
    const file = writeSpec();
    const preview = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix(),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
      dryRun: true,
    });
    const edited = `${SAMPLE_SPEC}\n// concurrent user edit\n`;
    writeFileSync(file, edited);
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix(),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
      expectedOldContents: preview.oldContents ?? undefined,
    });
    expect(result.reason).toBe('source_changed');
    expect(readFileSync(file, 'utf-8')).toBe(edited);
  });

  it('rejects when oldLocator appears more than once (ambiguous)', () => {
    // Spec with two identical call sites.
    const dup =
      `import { test } from '@playwright/test';\n` +
      `test('S1', async ({ page }) => {\n` +
      `  await page.getByTestId('signup-submit').click();\n` +
      `  await page.getByTestId('signup-submit').click();\n` +
      `});\n`;
    const file = writeSpec(dup);
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix(),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('old_locator_not_unique');
    expect(result.detail).toMatch(/appears 2 times/);
  });

  it('rejects when newLocator token is absent from the page snapshot (LLM hallucination)', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({
        newLocator: "page.getByTestId('hallucinated-button')",
      }),
      pageSnapshotHtml: SAMPLE_HTML, // does not contain "hallucinated-button"
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('snapshot_mismatch');
    expect(result.detail).toMatch(/hallucinated-button/);
  });

  it('skips snapshot-verify when pageSnapshotHtml is null (no snapshot captured)', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix(),
      pageSnapshotHtml: null,
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(true);
    expect(result.reason).toBeNull();
  });

  it('skips snapshot-verify when no token can be extracted from the new locator', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({
        // An unknown locator shape — extractor returns null, snapshot
        // check is skipped (better than rejecting a valid fix on a
        // parser-coverage gap).
        newLocator: 'page.frameLocator(0)',
      }),
      pageSnapshotHtml: '<html>nothing matches</html>',
      workflowId,
      auditLogger,
    });
    // The patch still applies — but the file's TS now references a
    // dubious locator. That's fine: the W5-T2 contract is reject on
    // detected hallucinations, not on every strange shape.
    expect(result.applied).toBe(true);
  });

  it('rejects when the patch produces syntactically broken TS', () => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({
        // Unbalanced parens in the new locator → TS parse fails.
        newLocator: "page.getByTestId('submit-signup'",
      }),
      // We DON'T want the snapshot check to short-circuit before the
      // syntax check: include the token in the snapshot.
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });
    expect(result.applied).toBe(false);
    expect(result.reason).toBe('syntax_broken_after_patch');
    expect(result.detail).toMatch(/syntax errors|TypeScript/i);

    // File untouched — bad fixes are rejected before write.
    expect(readFileSync(file, 'utf-8')).toBe(SAMPLE_SPEC);
    // No audit either.
    const count = storage.db
      .prepare(
        "SELECT COUNT(*) as c FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
      )
      .get(workflowId) as { c: number };
    expect(count.c).toBe(0);
  });

  it.each([
    ['an action call', 'page.goto(123)'],
    ['an unreviewed positional locator', "page.getByRole('button').first()"],
  ])('rejects %s at the locator-only semantic boundary', (_case, newLocator) => {
    const file = writeSpec();
    const result = applyLocatorFix({
      testFile: file,
      cwd: tmpDir,
      fix: selectorUpdatedFix({ newLocator }),
      pageSnapshotHtml: SAMPLE_HTML,
      workflowId,
      auditLogger,
    });

    expect(result.applied).toBe(false);
    expect(result.reason).toBe('semantic_guard_failed');
    expect(result.detail).toBeTruthy();
    expect(readFileSync(file, 'utf-8')).toBe(SAMPLE_SPEC);

    const count = storage.db
      .prepare(
        "SELECT COUNT(*) as c FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
      )
      .get(workflowId) as { c: number };
    expect(count.c).toBe(0);
  });
});

// ── extractLocatorToken ─────────────────────────────────────────────

describe('extractLocatorToken', () => {
  it.each<[string, string]>([
    ["page.getByTestId('signup-submit')", 'signup-submit'],
    ['page.getByTestId("submit-signup")', 'submit-signup'],
    ["page.getByRole('button', { name: 'Place Order' })", 'Place Order'],
    ["page.getByText('Place Order')", 'Place Order'],
    ['page.locator(\'[data-testid="results-list"]\')', 'results-list'],
    ["page.locator('.checkout-cta')", 'checkout-cta'],
  ])('extracts the salient token from %s', (expr, expected) => {
    expect(extractLocatorToken(expr)).toBe(expected);
  });

  it('returns null when no recognised pattern matches', () => {
    expect(extractLocatorToken('page.frameLocator(0)')).toBeNull();
    expect(extractLocatorToken('page.viewportSize()')).toBeNull();
  });
});
