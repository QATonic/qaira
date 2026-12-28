export {
  captureVisualBaselines,
  joinUrl,
  SnapshotCaptureError,
  type CapturedPair,
  type CaptureVisualBaselinesOptions,
  type CaptureVisualBaselinesResult,
} from './snapshot-capture.js';
export {
  diffImages,
  clusterChangedPixels,
  DiffImagesError,
  type ChangedRegion,
  type DiffImagesOptions,
  type DiffImagesResult,
} from './diff-images.js';
export {
  runVisualCheck,
  SnapshotCheckError,
  type CheckOutcome,
  type PerBaselineResult,
  type RunVisualCheckOptions,
  type RunVisualCheckResult,
} from './snapshot-check.js';
export {
  createBaselineUpdateKey,
  cleanupCommittedBaselineUpdates,
  executeBaselineUpdate,
  readSourceRevision,
  type BaselineUpdateFaultPoint,
  type BaselineUpdateKeyInput,
  type BaselineUpdateResult,
  type ExecuteBaselineUpdateOptions,
  type PreparedBaselineUpdate,
} from './baseline-update.js';
export {
  prepareDiffVisionImages,
  VISION_CROP_PADDING,
  VISION_MAX_EDGE,
  VISION_MAX_PIXELS,
  type PrepareDiffVisionImagesOptions,
  type VisionImage,
} from './vision-images.js';
export {
  BASELINE_MANIFEST_PATH,
  importBaselinesFromManifest,
  writeBaselineManifest,
  type ImportBaselinesResult,
} from './baseline-manifest.js';
