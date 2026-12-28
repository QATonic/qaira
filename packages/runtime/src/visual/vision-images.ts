/**
 * Prepare visual-diff screenshots for a vision model (defect 12).
 *
 * The classifier gets three images: the baseline and current screenshots
 * cropped to the changed area (plus padding) so small changes stay legible,
 * and the full-page diff scaled down as an overview of where pixels changed.
 * Every image is bounded so requests stay within provider limits and cost
 * stays predictable. Uses pngjs, which the runtime already depends on.
 */
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import type { LlmImage } from '../llm/types.js';

/**
 * Longest edge sent to the model. Anthropic downsizes anything larger anyway
 * (and charges ~w*h/750 tokens up to ~1,600 per image), so sending more only
 * costs bandwidth.
 */
export const VISION_MAX_EDGE = 1568;
/** Pixel budget per image (≈1.15 MP keeps each image near ~1,600 input tokens). */
export const VISION_MAX_PIXELS = 1_150_000;
/** Padding around the changed area so the model sees surrounding context. */
export const VISION_CROP_PADDING = 48;

export type VisionImage = LlmImage & { mediaType: 'image/png'; width: number; height: number };

type Box = { x: number; y: number; width: number; height: number };

export interface PrepareDiffVisionImagesOptions {
  baselinePath: string;
  currentPath: string;
  diffPath: string;
  /** Changed-region bounding boxes from the pixel diff. Empty → whole page. */
  changedRegions: ReadonlyArray<Box>;
  /** Override the padding around the changed area (tests). */
  padding?: number;
}

/**
 * Build the three labelled images the visual.diff classifier sees.
 *
 * @returns `[baseline crop, current crop, full-page diff]` as base64 PNGs.
 * @throws When a file is unreadable or baseline/current sizes differ.
 */
export function prepareDiffVisionImages(opts: PrepareDiffVisionImagesOptions): VisionImage[] {
  const baseline = readPng(opts.baselinePath);
  const current = readPng(opts.currentPath);
  const diff = readPng(opts.diffPath);
  if (baseline.width !== current.width || baseline.height !== current.height) {
    throw new Error(
      `baseline (${baseline.width}x${baseline.height}) and current (${current.width}x${current.height}) differ in size`,
    );
  }

  const box = cropBox(
    opts.changedRegions,
    baseline.width,
    baseline.height,
    opts.padding ?? VISION_CROP_PADDING,
  );
  const whole = box.width === baseline.width && box.height === baseline.height;
  const where = whole
    ? `full page ${baseline.width}x${baseline.height}`
    : `changed area x=${box.x} y=${box.y} ${box.width}x${box.height} of ${baseline.width}x${baseline.height}`;

  return [
    encode(fit(crop(baseline, box)), `[Image 1: baseline — ${where}]`),
    encode(fit(crop(current, box)), `[Image 2: current — same ${whole ? 'page' : 'area'}]`),
    encode(
      fit(diff),
      // Colours from diff-images.ts (pixelmatch diffColor / diffColorAlt).
      `[Image 3: diff of the full page ${diff.width}x${diff.height} — red = pixels that got lighter (content removed), green = pixels that got darker (content added)]`,
    ),
  ];
}

function readPng(file: string): PNG {
  return PNG.sync.read(readFileSync(file));
}

/** Union of the changed regions, padded and clamped to the image. */
function cropBox(regions: ReadonlyArray<Box>, width: number, height: number, pad: number): Box {
  if (regions.length === 0) return { x: 0, y: 0, width, height };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of regions) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + Math.max(1, r.width));
    maxY = Math.max(maxY, r.y + Math.max(1, r.height));
  }
  const x = Math.max(0, Math.floor(minX - pad));
  const y = Math.max(0, Math.floor(minY - pad));
  const right = Math.min(width, Math.ceil(maxX + pad));
  const bottom = Math.min(height, Math.ceil(maxY + pad));
  return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
}

function crop(src: PNG, box: Box): PNG {
  if (box.x === 0 && box.y === 0 && box.width === src.width && box.height === src.height) {
    return src;
  }
  const out = new PNG({ width: box.width, height: box.height });
  for (let row = 0; row < box.height; row++) {
    const start = ((box.y + row) * src.width + box.x) * 4;
    src.data.copy(out.data, row * box.width * 4, start, start + box.width * 4);
  }
  return out;
}

/** Downscale (box filter, aspect preserved) until within the edge and pixel limits. */
function fit(src: PNG): PNG {
  const scale = Math.max(
    1,
    src.width / VISION_MAX_EDGE,
    src.height / VISION_MAX_EDGE,
    Math.sqrt((src.width * src.height) / VISION_MAX_PIXELS),
  );
  if (scale === 1) return src;
  const width = Math.max(1, Math.floor(src.width / scale));
  const height = Math.max(1, Math.floor(src.height / scale));
  const out = new PNG({ width, height });
  for (let ty = 0; ty < height; ty++) {
    const y0 = Math.floor((ty * src.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * src.height) / height));
    for (let tx = 0; tx < width; tx++) {
      const x0 = Math.floor((tx * src.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * src.width) / width));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * src.width + x) * 4;
          r += src.data[i]!;
          g += src.data[i + 1]!;
          b += src.data[i + 2]!;
          a += src.data[i + 3]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (ty * width + tx) * 4;
      out.data[o] = Math.round(r / n);
      out.data[o + 1] = Math.round(g / n);
      out.data[o + 2] = Math.round(b / n);
      out.data[o + 3] = Math.round(a / n);
    }
  }
  return out;
}

function encode(png: PNG, label: string): VisionImage {
  return {
    label,
    mediaType: 'image/png',
    data: PNG.sync.write(png).toString('base64'),
    width: png.width,
    height: png.height,
  };
}
