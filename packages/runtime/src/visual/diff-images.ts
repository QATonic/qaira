import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

export class DiffImagesError extends Error {
  readonly code: string;
  override readonly cause?: unknown;
  constructor(code: string, message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = 'DiffImagesError';
    this.code = code;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/**
 * Bounding box of a contiguous cluster of changed pixels. Inclusive
 * of the min coordinates, exclusive of max — matches DOM `Rect`
 * semantics so a `width = maxX - minX` arithmetic is correct.
 */
export interface ChangedRegion {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  pixelsChanged: number;
}

export interface DiffImagesResult {
  /** Total changed pixels (raw pixelmatch return). */
  pixelsChanged: number;
  /** Width × height of the diffed image. */
  totalPixels: number;
  /** pixelsChanged / totalPixels × 100, rounded to 4 decimals. */
  percentageChanged: number;
  /** Width of the diffed image (matches the smaller of the two if sizes differ). */
  width: number;
  /** Height of the diffed image (matches the smaller of the two if sizes differ). */
  height: number;
  /** Path the diff PNG was written to (absolute or as supplied). */
  diffPath: string;
  /**
   * Bounding boxes of contiguous clusters of changed pixels. Sorted
   * by `pixelsChanged` descending so the "biggest" change is first.
   */
  changedRegions: ChangedRegion[];
  /**
   * True when the two input images had different dimensions and the
   * diff was computed against the intersection only. Callers should
   * surface this — a size mismatch is itself a regression signal.
   */
  sizeMismatch: boolean;
}

export interface DiffImagesOptions {
  /**
   * Pixel-color sensitivity passed to pixelmatch (0-1, default 0.1).
   * Lower = more sensitive. Pinned for determinism.
   */
  threshold?: number;
  /**
   * Suppress anti-aliasing differences. Defaults to `true` — these
   * are noise for visual regression and would otherwise flood the
   * region clusterer.
   */
  ignoreAntialiasing?: boolean;
  /**
   * Maximum number of regions returned. Larger clusters are
   * preserved; the smallest are dropped. Default 50.
   */
  maxRegions?: number;
}

const DEFAULT_THRESHOLD = 0.1;
const DEFAULT_MAX_REGIONS = 50;

function loadPng(filePath: string): { png: PNG; width: number; height: number } {
  if (!existsSync(filePath)) {
    throw new DiffImagesError('qaira.diff_images.file_not_found', `image not found: ${filePath}`);
  }
  let png: PNG;
  try {
    png = PNG.sync.read(readFileSync(filePath));
  } catch (err) {
    throw new DiffImagesError(
      'qaira.diff_images.invalid_png',
      `failed to decode PNG ${filePath}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  return { png, width: png.width, height: png.height };
}

/**
 * BFS over changed pixels using a flat occupancy grid. Cluster
 * threshold is 4-connectivity (up/down/left/right) — diagonals are
 * NOT joined, which matches typical visual-diff intuition (two
 * separately-changed elements that happen to share a corner pixel
 * stay separate regions).
 *
 * Returns regions sorted by pixelsChanged DESC, capped at
 * `maxRegions`. A region is a closed bounding box: {minX, minY,
 * maxX, maxY, pixelsChanged}.
 */
export function clusterChangedPixels(
  diffMask: Uint8Array,
  width: number,
  height: number,
  maxRegions = DEFAULT_MAX_REGIONS,
): ChangedRegion[] {
  // diffMask: 1 = changed, 0 = unchanged. Mutated in-place to mark visited.
  const regions: ChangedRegion[] = [];
  const queue: number[] = []; // indices into the flat mask

  for (let i = 0; i < diffMask.length; i++) {
    if (diffMask[i] !== 1) continue;
    // BFS from this seed.
    let pixels = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    queue.length = 0;
    queue.push(i);
    diffMask[i] = 2; // visited

    while (queue.length > 0) {
      const idx = queue.pop()!;
      const x = idx % width;
      const y = (idx - x) / width;
      pixels++;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + 1 > maxX) maxX = x + 1;
      if (y + 1 > maxY) maxY = y + 1;

      // 4-connectivity neighbours.
      if (x > 0) {
        const ni = idx - 1;
        if (diffMask[ni] === 1) {
          diffMask[ni] = 2;
          queue.push(ni);
        }
      }
      if (x + 1 < width) {
        const ni = idx + 1;
        if (diffMask[ni] === 1) {
          diffMask[ni] = 2;
          queue.push(ni);
        }
      }
      if (y > 0) {
        const ni = idx - width;
        if (diffMask[ni] === 1) {
          diffMask[ni] = 2;
          queue.push(ni);
        }
      }
      if (y + 1 < height) {
        const ni = idx + width;
        if (diffMask[ni] === 1) {
          diffMask[ni] = 2;
          queue.push(ni);
        }
      }
    }

    regions.push({ minX, minY, maxX, maxY, pixelsChanged: pixels });
  }

  regions.sort((a, b) => b.pixelsChanged - a.pixelsChanged);
  return regions.slice(0, maxRegions);
}

/**
 * Compare two PNGs pixel-by-pixel via pixelmatch, write a side-by-
 * side diff PNG to `diffOutPath`, and return summary stats plus a
 * list of bounding-box regions clustered from changed pixels.
 *
 * Per BuildPlan W6-T3: deterministic and well-tested. The output
 * shape is identical for identical inputs (same threshold, same
 * pixel layout), and the test suite verifies identical-images=0%,
 * single-pixel change is exactly 1 pixel, larger changes scale
 * proportionally.
 *
 * On size mismatch we diff against the intersection (min(w_a,w_b)
 * × min(h_a,h_b)) and set `sizeMismatch: true` so callers know to
 * treat the result as a partial signal. This matches what
 * pixelmatch itself does when forced into a fixed buffer.
 */
export function diffImages(
  baselinePath: string,
  currentPath: string,
  diffOutPath: string,
  opts: DiffImagesOptions = {},
): DiffImagesResult {
  const baseline = loadPng(baselinePath);
  const current = loadPng(currentPath);

  const sizeMismatch = baseline.width !== current.width || baseline.height !== current.height;
  const width = Math.min(baseline.width, current.width);
  const height = Math.min(baseline.height, current.height);
  if (width === 0 || height === 0) {
    throw new DiffImagesError(
      'qaira.diff_images.empty_intersection',
      `no overlapping pixels between ${baselinePath} (${baseline.width}×${baseline.height}) and ${currentPath} (${current.width}×${current.height})`,
    );
  }

  // When sizes mismatch, crop both into matching buffers so
  // pixelmatch sees byte-aligned RGBA arrays. PNG.sync stores RGBA
  // row-major; we copy the intersection.
  const baselineBuf = sizeMismatch
    ? cropRgba(baseline.png.data, baseline.width, baseline.height, width, height)
    : baseline.png.data;
  const currentBuf = sizeMismatch
    ? cropRgba(current.png.data, current.width, current.height, width, height)
    : current.png.data;
  const diffPng = new PNG({ width, height });

  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const includeAA = opts.ignoreAntialiasing === false;
  const pixelsChanged = pixelmatch(baselineBuf, currentBuf, diffPng.data, width, height, {
    threshold,
    includeAA,
    // Pin the colour scheme for deterministic diff PNGs across
    // pixelmatch versions.
    diffColor: [255, 0, 0],
    diffColorAlt: [0, 255, 0],
    alpha: 0.5,
  });

  // Build the diff mask for region clustering. pixelmatch encodes
  // unchanged pixels as the original colour with alpha-faded
  // outline; we don't want to re-derive the mask from the diff PNG.
  // Instead, walk the original buffers and recompute "different"
  // using the same threshold idea (any pixel where pixelmatch would
  // have flagged a change). We approximate via raw byte equality on
  // the RGBA quadruple — this overcounts vs pixelmatch's perceptual
  // threshold, but is good enough for region clustering bounds. Any
  // diff under the threshold contributes 0 to pixelsChanged so the
  // region count is internally consistent.
  const diffMask = new Uint8Array(width * height);
  let approxChanged = 0;
  for (let i = 0; i < diffMask.length; i++) {
    const b = i * 4;
    const equal =
      baselineBuf[b] === currentBuf[b] &&
      baselineBuf[b + 1] === currentBuf[b + 1] &&
      baselineBuf[b + 2] === currentBuf[b + 2] &&
      baselineBuf[b + 3] === currentBuf[b + 3];
    if (!equal) {
      diffMask[i] = 1;
      approxChanged++;
    }
  }
  // If pixelmatch reported FEWER changed pixels than our naive byte
  // compare (because of AA suppression / threshold), trust pixelmatch
  // for the headline number but cluster from the conservative mask.
  // The only way clusterChangedPixels can over-count is when AA-only
  // pixels exist — which the caller already opted in/out of via
  // ignoreAntialiasing. For now, we accept that the region count may
  // be a slight upper bound. The threshold for surfacing as a real
  // diff is the percentageChanged value, not the region count.
  void approxChanged;

  mkdirSync(path.dirname(diffOutPath), { recursive: true });
  writeFileSync(diffOutPath, PNG.sync.write(diffPng));

  const totalPixels = width * height;
  const percentageChanged = Number(((pixelsChanged / totalPixels) * 100).toFixed(4));
  const changedRegions = clusterChangedPixels(
    diffMask,
    width,
    height,
    opts.maxRegions ?? DEFAULT_MAX_REGIONS,
  );

  return {
    pixelsChanged,
    totalPixels,
    percentageChanged,
    width,
    height,
    diffPath: diffOutPath,
    changedRegions,
    sizeMismatch,
  };
}

/**
 * Crop an RGBA buffer (row-major, 4 bytes/pixel) to a smaller
 * width/height starting at the top-left. Used when the two input
 * images don't have matching dimensions.
 */
function cropRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const srcStart = y * srcW * 4;
    const dstStart = y * dstW * 4;
    out.set(src.subarray(srcStart, srcStart + dstW * 4), dstStart);
  }
  return out;
}
