export {
  discardCaptureFiles,
  materializeWrapperConfig,
  resolveUserConfig,
  type MaterializeWrapperOptions,
  type MaterializedWrapper,
} from './wrapper-config.js';
export { parseHarFile } from './har-parser.js';
export { parseStepWindows, testIdFor, type TestStepWindows } from './step-windows.js';
export {
  attributeRequests,
  type AttributedRequest,
  type AttributeOptions,
} from './causality-engine.js';
export {
  templateUrl,
  identityKey,
  DEFAULT_VOLATILE_PARAMS,
  type TemplatedUrl,
} from './identity.js';
export {
  CaptureSession,
  type CaptureSessionDeps,
  type IngestCaptureOptions,
  type IngestCaptureResult,
} from './capture-session.js';
export {
  normalizeRequest,
  canonicalizeBody,
  detectGraphql,
  redactJson,
  parseRedactionRules,
  DEFAULT_HEADER_DENYLIST,
  type NormalizeInput,
  type NormalizedRequest,
  type CanonicalBody,
  type GraphqlInfo,
  type RedactionRule,
} from './normalizer.js';
export { BaselineSelector, buildRunGraph, type RunGraph, type GraphEntry } from './baseline.js';
export {
  diffGraphs,
  summarizeForClassifier,
  FAIL_SIGNAL_CLASSES,
  type DiffClass,
  type Divergence,
  type DiffResult,
  type DiffOptions,
} from './diff-engine.js';
export { learnVolatility, VolatilityLearner } from './volatility.js';
export { networkDiffForTest, type NetworkDiffSummary } from './classify-bridge.js';
