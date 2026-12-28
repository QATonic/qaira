export {
  applyLocatorFix,
  extractLocatorToken,
  LocatorFixError,
  type ApplyLocatorFixOptions,
  type ApplyLocatorFixResult,
  type LocatorFixRejectReason,
} from './apply-locator-fix.js';
export {
  validateLocatorPatch,
  type LocatorPatchValidation,
  type ValidateLocatorPatchOptions,
} from './validate-locator-patch.js';
export { narrowLocatorPatch, type LocatorPatch } from './narrow-locator-patch.js';
export {
  guardLocatorOnlyPatch,
  type GuardLocatorOnlyPatchOptions,
  type LocatorOnlyPatchGuardResult,
} from './guard-locator-only-patch.js';
export {
  completeHealingEvidence,
  commitPreparedHealingEvidence,
  discardPreparedHealingEvidence,
  findLatestHealingEvidence,
  findPendingHealingEvidence,
  findPreparedHealingEvidence,
  prepareHealingEvidence,
  recordHealingEvidence,
  recoverPreparedHealingPatch,
  rollbackHealingPatch,
  type CompleteHealingEvidenceOptions,
  type HealingEvidenceRecord,
  type HealingPatchRollbackResult,
  type PreparedHealingEvidence,
  type RecoverPreparedHealingPatchResult,
  type RecordHealingEvidenceOptions,
} from './evidence-manifest.js';
export {
  capturePageSnapshot,
  PageCaptureError,
  PAGE_CAPTURE_HTML_MAX_CHARS,
  truncateHtmlSafe,
  type CapturePageSnapshotOptions,
  type PageSnapshot,
} from './page-capture.js';
export { extractLocatorFromError } from './extract-locator.js';
export { resolveTestFile } from './resolve-test-file.js';
export { healSourceFiles, locatorSourceFile, type HealSourceFile } from './heal-sources.js';
export { healedTestGrep, judgeHealedTest, type HealedTestJudgement } from './verify-target.js';
