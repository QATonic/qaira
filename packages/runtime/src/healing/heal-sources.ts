import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** A source file shown to heal.locator; `path` is project-relative with `/` separators. */
export type HealSourceFile = { path: string; contents: string };

const RELATIVE_IMPORT = /\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/gu;

function resolveImport(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, path.join(base, 'index.ts')];
  if (base.endsWith('.js')) candidates.unshift(`${base.slice(0, -3)}.ts`);
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * The failing spec and the files it imports by relative path (page objects,
 * helpers), breadth-first and de-duplicated, spec first. Qaira generates page
 * objects by default, so the locator to heal is often not in the spec (live
 * test H4). Package imports are ignored; files outside `cwd` are skipped.
 *
 * @param cwd Project root.
 * @param specFile The spec, project-relative or absolute.
 * @param opts.maxFiles Most files returned (default 6).
 */
export function healSourceFiles(
  cwd: string,
  specFile: string,
  opts: { maxFiles?: number } = {},
): HealSourceFile[] {
  const root = path.resolve(cwd);
  const maxFiles = opts.maxFiles ?? 6;
  const queue = [path.resolve(root, specFile)];
  const seen = new Set<string>();
  const out: HealSourceFile[] = [];
  while (queue.length > 0 && out.length < maxFiles) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !existsSync(file)) continue;
    const contents = readFileSync(file, 'utf-8');
    out.push({ path: relative.split(path.sep).join('/'), contents });
    for (const match of contents.matchAll(RELATIVE_IMPORT)) {
      const target = resolveImport(file, match[1]!);
      if (target !== null && !seen.has(target)) queue.push(target);
    }
  }
  return out;
}

/**
 * The file that contains `locator` exactly once — the one a heal must patch.
 * The spec (first file) wins when it qualifies; otherwise the single imported
 * file that does. Null when no file, or more than one imported file, has it.
 */
export function locatorSourceFile(
  files: readonly HealSourceFile[],
  locator: string,
): string | null {
  if (locator.length === 0) return null;
  const once = files.filter((f) => f.contents.split(locator).length === 2);
  if (once.length === 0) return null;
  if (once[0] === files[0]) return once[0]!.path;
  return once.length === 1 ? once[0]!.path : null;
}
