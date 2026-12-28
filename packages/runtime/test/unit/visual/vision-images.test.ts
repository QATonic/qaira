/**
 * Defect 12: screenshots are prepared for the model within provider limits —
 * baseline/current cropped to the changed area, plus a scaled full-page diff.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  prepareDiffVisionImages,
  VISION_MAX_EDGE,
  VISION_MAX_PIXELS,
} from '../../../src/visual/vision-images.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'qaira-vision-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write a solid-colour PNG, optionally with one filled rectangle. */
function writePng(
  name: string,
  width: number,
  height: number,
  rgb: [number, number, number],
  rect?: { x: number; y: number; w: number; h: number; rgb: [number, number, number] },
): string {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inRect =
        rect !== undefined &&
        x >= rect.x &&
        x < rect.x + rect.w &&
        y >= rect.y &&
        y < rect.y + rect.h;
      const c = inRect ? rect.rgb : rgb;
      const i = (y * width + x) * 4;
      png.data[i] = c[0];
      png.data[i + 1] = c[1];
      png.data[i + 2] = c[2];
      png.data[i + 3] = 255;
    }
  }
  const file = path.join(dir, name);
  writeFileSync(file, PNG.sync.write(png));
  return file;
}

function decode(data: string): PNG {
  return PNG.sync.read(Buffer.from(data, 'base64'));
}

describe('prepareDiffVisionImages', () => {
  it('returns baseline, current, diff as base64 PNGs in that order', () => {
    const baseline = writePng('b.png', 800, 600, [255, 255, 255]);
    const current = writePng('c.png', 800, 600, [255, 255, 255], {
      x: 100,
      y: 100,
      w: 50,
      h: 20,
      rgb: [0, 0, 0],
    });
    const diff = writePng('d.png', 800, 600, [240, 240, 240]);
    const images = prepareDiffVisionImages({
      baselinePath: baseline,
      currentPath: current,
      diffPath: diff,
      changedRegions: [{ x: 100, y: 100, width: 50, height: 20 }],
    });
    expect(images.map((i) => i.mediaType)).toEqual(['image/png', 'image/png', 'image/png']);
    expect(images[0]!.label).toMatch(/baseline/i);
    expect(images[1]!.label).toMatch(/current/i);
    expect(images[2]!.label).toMatch(/diff/i);
    for (const img of images) {
      const png = decode(img.data);
      expect(png.width).toBe(img.width);
      expect(png.height).toBe(img.height);
    }
  });

  // Full-size PNG work is slow under coverage instrumentation (~45 s on a
  // laptop), well past the 30 s default.
  const SLOW_IMAGE_TEST_MS = 180_000;

  it(
    'crops baseline and current to the changed area plus padding, same box for both',
    () => {
      const baseline = writePng('b.png', 4000, 3000, [255, 255, 255]);
      const current = writePng('c.png', 4000, 3000, [255, 255, 255], {
        x: 2000,
        y: 1500,
        w: 40,
        h: 20,
        rgb: [0, 0, 0],
      });
      const diff = writePng('d.png', 4000, 3000, [240, 240, 240]);
      const [b, c] = prepareDiffVisionImages({
        baselinePath: baseline,
        currentPath: current,
        diffPath: diff,
        changedRegions: [{ x: 2000, y: 1500, width: 40, height: 20 }],
      });
      // Small region + padding: far smaller than the 4000x3000 page, not downscaled.
      expect(b!.width).toBe(c!.width);
      expect(b!.height).toBe(c!.height);
      expect(b!.width).toBeLessThan(400);
      expect(b!.width).toBeGreaterThanOrEqual(40);
      // The crop really contains the changed pixels: current has black, baseline does not.
      const cur = decode(c!.data);
      const base = decode(b!.data);
      expect(Math.min(...cur.data.filter((_, i) => i % 4 === 0))).toBe(0);
      expect(Math.min(...base.data.filter((_, i) => i % 4 === 0))).toBe(255);
    },
    SLOW_IMAGE_TEST_MS,
  );

  it(
    'downscales images above the size limit before sending',
    () => {
      const baseline = writePng('b.png', 4000, 3000, [255, 255, 255]);
      const current = writePng('c.png', 4000, 3000, [10, 10, 10]);
      const diff = writePng('d.png', 4000, 3000, [255, 0, 0]);
      // Change spans the whole page, so no useful crop: everything must shrink.
      const images = prepareDiffVisionImages({
        baselinePath: baseline,
        currentPath: current,
        diffPath: diff,
        changedRegions: [{ x: 0, y: 0, width: 4000, height: 3000 }],
      });
      for (const img of images) {
        expect(Math.max(img.width, img.height)).toBeLessThanOrEqual(VISION_MAX_EDGE);
        expect(img.width * img.height).toBeLessThanOrEqual(VISION_MAX_PIXELS);
        expect(img.width).toBeGreaterThan(0);
      }
      // Aspect ratio is preserved (4:3) within a pixel of rounding.
      const d = images[2]!;
      expect(Math.abs(d.width / d.height - 4 / 3)).toBeLessThan(0.01);
      // Colour survives the box filter.
      const px = decode(d.data).data;
      expect([px[0], px[1], px[2]]).toEqual([255, 0, 0]);
    },
    SLOW_IMAGE_TEST_MS,
  );

  it('uses the whole page when there are no changed regions', () => {
    const p = writePng('x.png', 300, 200, [1, 2, 3]);
    const images = prepareDiffVisionImages({
      baselinePath: p,
      currentPath: p,
      diffPath: p,
      changedRegions: [],
    });
    expect(images.map((i) => [i.width, i.height])).toEqual([
      [300, 200],
      [300, 200],
      [300, 200],
    ]);
  });

  it('rejects baseline and current images of different sizes', () => {
    const a = writePng('a.png', 300, 200, [0, 0, 0]);
    const b = writePng('b.png', 301, 200, [0, 0, 0]);
    expect(() =>
      prepareDiffVisionImages({ baselinePath: a, currentPath: b, diffPath: a, changedRegions: [] }),
    ).toThrow(/size/i);
  });
});
