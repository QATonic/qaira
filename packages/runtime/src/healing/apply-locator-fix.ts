import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import type { LocatorFix } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import { guardLocatorOnlyPatch } from './guard-locator-only-patch.js';

/**
 * Error class for healing-layer failures (locator not unique, syntax
 * broken after patch, snapshot mismatch). Folds into the shared
 * QairaError hierarchy at W9-T4. The `reason` field exactly matches
 * the result.reason returned by `applyLocatorFix` when it refuses to
 * apply a patch — so callers can choose to throw OR observe a no-op
 * result depending on opts.dryRun.
 */
export class LocatorFixError extends Error {
  readonly code: string;
  override readonly cause?: unknown;

  constructor(code: string, message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = 'LocatorFixError';
    this.code = code;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

export type LocatorFixRejectReason =
  | 'old_locator_not_found'
  | 'old_locator_not_unique'
  | 'source_changed'
  | 'semantic_guard_failed'
  | 'no_fix_kind'
  | 'snapshot_mismatch'
  | 'syntax_broken_after_patch';

export interface ApplyLocatorFixOptions {
  /** Path to the spec file the fix targets (relative to cwd or absolute). */
  testFile: string;
  /** Project root used to resolve testFile when relative. */
  cwd?: string;
  /** The fix from heal.locator's output. */
  fix: LocatorFix;
  /**
   * Page snapshot HTML captured at failure time. Used for the
   * defense-in-depth check: the proposed newLocator's salient string
   * (testid value, role-name, css class) must appear in this snapshot
   * before we touch the file. Pass `null` to skip the check (rare —
   * only when no snapshot was captured at all).
   */
  pageSnapshotHtml: string | null;
  /** Workflow id for audit logging. */
  workflowId: string;
  auditLogger: AuditLogger;
  /**
   * When true, the patch is computed and verified but NOT written to
   * disk. Returns `applied: false` with the would-be `newContents` so
   * callers (qaira fix --dry-run) can preview safely.
   */
  dryRun?: boolean;
  /** Refuse the write if the file changed after an earlier validated preview. */
  expectedOldContents?: string;
}

export interface ApplyLocatorFixResult {
  applied: boolean;
  /** When applied is false, why we refused. */
  reason: LocatorFixRejectReason | null;
  /** Detail string about the rejection (which locator, where, etc.). */
  detail: string | null;
  /** Original file contents (untouched). */
  oldContents: string | null;
  /** Patched contents. Present even on dryRun. */
  newContents: string | null;
}

/**
 * Pull the salient string out of a Playwright locator expression for
 * the snapshot-verify check. We don't need to fully parse JS — the
 * heuristics below cover the locator forms produced by heal.locator's
 * goldens (testid / role+name / CSS class). Returns null when no
 * recognisable token can be extracted, in which case the caller skips
 * the snapshot-verify (better than rejecting a valid fix on a parser
 * gap).
 */
export function extractLocatorToken(expr: string): string | null {
  // getByTestId('foo') / getByTestId("foo")
  const testid = /getByTestId\(\s*['"`]([^'"`]+)['"`]/u.exec(expr);
  if (testid !== null) return testid[1] ?? null;
  // getByRole('button', { name: 'Place Order' }) — prefer the name
  const roleName = /getByRole\([^,]+,\s*\{\s*name\s*:\s*['"`]([^'"`]+)['"`]/u.exec(expr);
  if (roleName !== null) return roleName[1] ?? null;
  // getByText('Place Order')
  const text = /getByText\(\s*['"`]([^'"`]+)['"`]/u.exec(expr);
  if (text !== null) return text[1] ?? null;
  // page.locator('<css selector>') — extract the most distinctive
  // token from the selector argument. We constrain matching to
  // INSIDE the locator() string argument so unrelated `.something`
  // dotted-method-calls in the rest of the expression don't get
  // mistaken for a CSS class. Backreference matches the SAME quote
  // type that opened the literal, so a `'[data-testid="x"]'` string
  // (single-quoted with double quotes inside) parses correctly.
  const locatorArg = /\blocator\(\s*(['"`])(.*?)\1/su.exec(expr);
  if (locatorArg !== null) {
    const arg = locatorArg[2] ?? '';
    // Prefer [data-testid="…"] / [data-testid=…]
    const attr = /\[data-testid=['"`]?([^'"`\]]+)['"`]?\]/u.exec(arg);
    if (attr !== null) return attr[1] ?? null;
    // Then a class name.
    const cls = /\.([a-zA-Z][a-zA-Z0-9_-]+)/u.exec(arg);
    if (cls !== null) return cls[1] ?? null;
    // Then an id.
    const id = /#([a-zA-Z][a-zA-Z0-9_-]+)/u.exec(arg);
    if (id !== null) return id[1] ?? null;
  }
  return null;
}

/**
 * Count exact occurrences of `needle` in `haystack`. Used to enforce
 * the unique-locator-in-file invariant — the fix must target a single
 * call site, otherwise we don't know which we'd be patching.
 */
function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

/**
 * Parse a TS source string and return any syntactic diagnostics.
 * Type-checking is intentionally skipped — Playwright/Faker types
 * aren't installed in the user's project at fix-apply time, and the
 * BuildPlan only requires syntactic validity ("Parse the result with
 * TypeScript compiler API to confirm syntactic validity").
 */
function syntaxDiagnostics(filename: string, contents: string): readonly ts.Diagnostic[] {
  const sourceFile = ts.createSourceFile(
    filename,
    contents,
    ts.ScriptTarget.ES2022,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  const parseDiags = (sourceFile as unknown as { parseDiagnostics?: ts.Diagnostic[] })
    .parseDiagnostics;
  return parseDiags ?? [];
}

/**
 * Apply a heal.locator fix to a spec file with full defense-in-depth:
 *
 *   1. Refuse to apply when fixKind === 'no_fix_found'.
 *   2. Read the file; locate `fix.oldLocator`. It must appear EXACTLY
 *      once — multiple matches would patch unrelated call sites.
 *   3. Verify `fix.newLocator`'s salient token (testid / role-name /
 *      class) appears in the page snapshot. This catches LLM
 *      hallucinations (per §10 "Hallucinating a testid that doesn't
 *      exist").
 *   4. Compute the patched contents in-memory and parse with the TS
 *      compiler API. Reject on any syntactic diagnostic.
 *   5. Require the old text to be exactly one locator AST node and the replacement to contain
 *      only side-effect-free locator-building calls rooted at the same page object.
 *   6. Write the file (skipped on dryRun) and audit
 *      `artifact.updated` with old + new locator.
 *
 * On any rejection, returns `{ applied: false, reason, detail }` with
 * the file untouched. Audit log is only written on a successful apply.
 *
 * Per BuildPlan W5-T2 task list + exit criteria:
 *   - Bad fixes are rejected BEFORE the file is written.
 *   - Audit log shows `artifact.updated` with old + new locator.
 */
export function applyLocatorFix(opts: ApplyLocatorFixOptions): ApplyLocatorFixResult {
  // Step 1 — fixKind sanity. The skill itself encodes this in
  // applyRecommendation, but defend the boundary here too.
  //
  // applyLocatorFix performs a single locator-for-locator SUBSTRING SWAP
  // (oldLocator → newLocator). That is only meaningful for kinds that ARE
  // such a swap. `wait_added` (insert an await/waitFor statement) and
  // `structure_changed` (a deeper rewrite) are NOT substring swaps — a
  // naive replace would no-op or mangle the spec. Refuse them here and
  // route to human review rather than silently corrupting the file.
  if (opts.fix.fixKind === 'no_fix_found') {
    return {
      applied: false,
      reason: 'no_fix_kind',
      detail: 'fixKind is "no_fix_found" — nothing to apply.',
      oldContents: null,
      newContents: null,
    };
  }
  if (opts.fix.fixKind !== 'selector_updated' && opts.fix.fixKind !== 'alternative_strategy') {
    return {
      applied: false,
      reason: 'no_fix_kind',
      detail:
        `fixKind "${opts.fix.fixKind}" is not a locator substring swap — ` +
        `auto-apply supports only selector_updated / alternative_strategy. ` +
        // `qaira review` handles workflow gates, not heals (live test).
        `Edit the test by hand.`,
      oldContents: null,
      newContents: null,
    };
  }

  // Step 2 — read file and check uniqueness.
  const cwd = opts.cwd ?? process.cwd();
  const absPath = path.isAbsolute(opts.testFile) ? opts.testFile : path.resolve(cwd, opts.testFile);
  const oldContents = readFileSync(absPath, 'utf-8');

  if (opts.expectedOldContents !== undefined && oldContents !== opts.expectedOldContents) {
    return {
      applied: false,
      reason: 'source_changed',
      detail: `source changed after the validated preview: ${path.relative(cwd, absPath)}`,
      oldContents,
      newContents: null,
    };
  }

  const occurrences = countOccurrences(oldContents, opts.fix.oldLocator);
  if (occurrences === 0) {
    return {
      applied: false,
      reason: 'old_locator_not_found',
      detail: `old locator not present in ${path.relative(cwd, absPath)}: ${opts.fix.oldLocator}`,
      oldContents,
      newContents: null,
    };
  }
  if (occurrences > 1) {
    return {
      applied: false,
      reason: 'old_locator_not_unique',
      detail: `old locator appears ${occurrences} times in ${path.relative(cwd, absPath)}; refusing to patch ambiguously.`,
      oldContents,
      newContents: null,
    };
  }

  // Step 3 — defense-in-depth: the new locator's salient token must
  // exist in the captured page snapshot. Skip the check (with no
  // rejection) only when no token can be extracted from the locator
  // expression OR no snapshot was captured at all.
  if (opts.pageSnapshotHtml !== null) {
    const token = extractLocatorToken(opts.fix.newLocator);
    if (token !== null && !opts.pageSnapshotHtml.includes(token)) {
      return {
        applied: false,
        reason: 'snapshot_mismatch',
        detail: `proposed locator token "${token}" not found in page snapshot — possible LLM hallucination.`,
        oldContents,
        newContents: null,
      };
    }
  }

  // Step 4 — compute patched contents + parse.
  const newContents =
    oldContents.slice(0, oldContents.indexOf(opts.fix.oldLocator)) +
    opts.fix.newLocator +
    oldContents.slice(oldContents.indexOf(opts.fix.oldLocator) + opts.fix.oldLocator.length);

  const diags = syntaxDiagnostics(absPath, newContents);
  if (diags.length > 0) {
    const messages = diags
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      .join('; ');
    return {
      applied: false,
      reason: 'syntax_broken_after_patch',
      detail: `TypeScript syntax errors after patch: ${messages}`,
      oldContents,
      newContents,
    };
  }

  // Step 5 — prove that the exact text replacement is locator-only. This runs after the
  // established syntax check so syntax failures keep their stable rejection reason.
  const semanticGuard = guardLocatorOnlyPatch({
    fileName: absPath,
    contents: oldContents,
    oldLocator: opts.fix.oldLocator,
    newLocator: opts.fix.newLocator,
  });
  if (semanticGuard.status === 'failed') {
    return {
      applied: false,
      reason: 'semantic_guard_failed',
      detail: semanticGuard.detail,
      oldContents,
      newContents,
    };
  }

  // Step 6 — write + audit.
  if (opts.dryRun !== true) {
    writeFileSync(absPath, newContents);
    opts.auditLogger.append({
      workflowId: opts.workflowId,
      phase: 'EXECUTION',
      skillId: 'heal.locator',
      event: 'artifact.updated',
      payload: {
        kind: 'locator_fix',
        testFile: path.relative(cwd, absPath),
        oldLocator: opts.fix.oldLocator,
        newLocator: opts.fix.newLocator,
        fixKind: opts.fix.fixKind,
        confidence: opts.fix.confidence,
      },
      actor: 'system',
    });
  }

  return {
    applied: opts.dryRun !== true,
    reason: null,
    detail: null,
    oldContents,
    newContents,
  };
}
