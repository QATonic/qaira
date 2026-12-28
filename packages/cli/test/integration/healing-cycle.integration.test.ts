/**
 * Integration: healing cycle — failing locator → heal.locator skill →
 * applyLocatorFix → verify the file was patched + audited.
 *
 * Wires up: real heal.locator skill (via SkillRunner + MockLlm), real
 * applyLocatorFix (with TS-syntax verification + page-snapshot defense),
 * real AuditLogger, real Storage. This is the integration that proves
 * a healed locator survives the whole pipeline (input shape → LLM
 * call → patch construction → defense-in-depth checks → file write
 * → audit append).
 *
 * Coverage:
 *   1. Happy path: testid changed, fix proposed, applied, file modified,
 *      artifact.updated audited, chain valid.
 *   2. Defense-in-depth: snapshot-mismatch — proposed locator's salient
 *      token is not in the captured page HTML → applied=false.
 *   3. Defense-in-depth: old-locator-not-found in test file → applied=false.
 *   4. Dry-run: applied=false but newContents populated; no file write,
 *      no audit.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyLocatorFix, AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { type HealLocatorOutput, type LocatorFix, ulid } from '@qaira/shared';
import { healLocatorSkill } from '@qaira/skills';

let tmpDir: string;
let storage: Storage;
let auditLogger: AuditLogger;
let llm: MockLlmClient;
let runner: SkillRunner;
const workflowId = ulid();

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-heal-int-'));
  mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  llm = new MockLlmClient();
  runner = new SkillRunner();

  // Workflow row required because audit_log has FK on workflows.id.
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'fix', '{}', 'healing', 'TRUST', 'running', '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z')`,
    )
    .run(workflowId);
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const SPEC_TEMPLATE = `import { test, expect } from '@playwright/test';

test('user can submit signup', async ({ page }) => {
  await page.goto('/signup');
  await page.getByTestId('signup-submit').click();
  await expect(page.getByText('Welcome')).toBeVisible();
});
`;

const PAGE_HTML_NEW = `<!DOCTYPE html><html><body>
  <form>
    <button data-testid="submit-signup">Sign up</button>
  </form>
</body></html>`;

describe('integration: healing cycle (heal.locator → applyLocatorFix)', () => {
  it('heals a renamed testid end-to-end and audits artifact.updated', async () => {
    const specPath = path.join(tmpDir, 'tests', 'signup.spec.ts');
    writeFileSync(specPath, SPEC_TEMPLATE, 'utf-8');

    // Schema-driven gives us a valid HealLocatorOutput shape; we then
    // override the actual fix payload via a direct enqueue — this gives
    // us a deterministic locator that matches what's in the page HTML.
    const fix: LocatorFix = {
      oldLocator: "page.getByTestId('signup-submit')",
      newLocator: "page.getByTestId('submit-signup')",
      fixKind: 'selector_updated',
      confidence: 0.95,
      reasoning: 'testid was renamed signup-submit → submit-signup',
      candidatesConsidered: [],
    };
    llm.enqueue({
      toolCalls: [
        {
          id: 'toolu_heal',
          name: 'submit',
          input: {
            fix,
            patchPreview: 'old → new',
            applyRecommendation: 'auto_apply',
            selfReportedConfidence: 0.95,
          } satisfies typeof HealLocatorOutput._type,
        },
      ],
    });

    const skillResult = await runner.run(
      healLocatorSkill,
      {
        workflowId,
        projectMemory: '',
        prior: {},
        auditLogger,
        llm,
      },
      {
        testFile: specPath,
        failingTest: {
          name: 'user can submit signup',
          failingLine: 5,
          locatorExpression: "page.getByTestId('signup-submit')",
          errorMessage: 'Locator not found',
        },
        pageSnapshot: { url: '/signup', html: PAGE_HTML_NEW },
        locatorPreference: ['data-testid', 'role', 'text'],
      },
    );

    expect(skillResult.output.fix.fixKind).toBe('selector_updated');
    expect(skillResult.output.applyRecommendation).toBe('auto_apply');

    const apply = applyLocatorFix({
      testFile: specPath,
      fix: skillResult.output.fix,
      pageSnapshotHtml: PAGE_HTML_NEW,
      workflowId,
      auditLogger,
    });

    expect(apply.applied).toBe(true);
    expect(apply.reason).toBeNull();
    const onDisk = readFileSync(specPath, 'utf-8');
    expect(onDisk).toContain("getByTestId('submit-signup')");
    expect(onDisk).not.toContain("getByTestId('signup-submit')");

    // Audit chain: skill_completed (from runner) + artifact.updated (from apply)
    const events = (
      storage.db
        .prepare('SELECT event FROM audit_log WHERE workflow_id = ? ORDER BY id')
        .all(workflowId) as Array<{ event: string }>
    ).map((r) => r.event);
    expect(events).toContain('skill.completed');
    expect(events).toContain('artifact.updated');
    expect(auditLogger.verifyChain().valid).toBe(true);
  });

  it('refuses to apply when the proposed locator does not appear in the captured page HTML', () => {
    const specPath = path.join(tmpDir, 'tests', 'signup.spec.ts');
    writeFileSync(specPath, SPEC_TEMPLATE, 'utf-8');

    const apply = applyLocatorFix({
      testFile: specPath,
      fix: {
        oldLocator: "page.getByTestId('signup-submit')",
        newLocator: "page.getByTestId('totally-different-thing')",
        fixKind: 'selector_updated',
        confidence: 0.99,
        reasoning: 'this should be rejected — token absent from snapshot',
        candidatesConsidered: [],
      },
      pageSnapshotHtml: PAGE_HTML_NEW, // does NOT contain "totally-different-thing"
      workflowId,
      auditLogger,
    });

    expect(apply.applied).toBe(false);
    expect(apply.reason).toBe('snapshot_mismatch');
    // File must be untouched.
    expect(readFileSync(specPath, 'utf-8')).toBe(SPEC_TEMPLATE);
  });

  it('refuses when the old locator is not present in the test file', () => {
    const specPath = path.join(tmpDir, 'tests', 'other.spec.ts');
    writeFileSync(specPath, SPEC_TEMPLATE, 'utf-8');

    const apply = applyLocatorFix({
      testFile: specPath,
      fix: {
        oldLocator: "page.getByTestId('not-in-this-file')",
        newLocator: "page.getByTestId('submit-signup')",
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'old not found',
        candidatesConsidered: [],
      },
      pageSnapshotHtml: PAGE_HTML_NEW,
      workflowId,
      auditLogger,
    });

    expect(apply.applied).toBe(false);
    expect(apply.reason).toBe('old_locator_not_found');
  });

  it('--dry-run: computes the patch without writing the file or auditing', () => {
    const specPath = path.join(tmpDir, 'tests', 'signup.spec.ts');
    writeFileSync(specPath, SPEC_TEMPLATE, 'utf-8');
    const auditCountBefore = auditLogger.count(workflowId);

    const apply = applyLocatorFix({
      testFile: specPath,
      fix: {
        oldLocator: "page.getByTestId('signup-submit')",
        newLocator: "page.getByTestId('submit-signup')",
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'rename',
        candidatesConsidered: [],
      },
      pageSnapshotHtml: PAGE_HTML_NEW,
      workflowId,
      auditLogger,
      dryRun: true,
    });

    expect(apply.applied).toBe(false);
    expect(apply.newContents).toContain("getByTestId('submit-signup')");
    expect(readFileSync(specPath, 'utf-8')).toBe(SPEC_TEMPLATE); // untouched
    expect(auditLogger.count(workflowId)).toBe(auditCountBefore); // no audit
  });
});
