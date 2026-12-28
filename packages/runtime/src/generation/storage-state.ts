/**
 * Check the Playwright storage state that grounding signs in with
 * (`testing.groundStorageState`). The file holds session cookies, so Qaira
 * only checks its shape here and hands its path to the capture browser; the
 * contents are never logged, audited or sent to a model.
 */
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isPortableRelativePath } from '@qaira/shared';
import { safeDestination } from '../validation/paths.js';

export type CheckStorageStateResult =
  | { ok: true; path: string }
  | { ok: false; code: string; message: string };

/**
 * Validate a project-relative Playwright storage-state file.
 *
 * @param opts.cwd Project root.
 * @param opts.storageState Project-relative path, e.g. `playwright/.auth/user.json`.
 * @returns The absolute path to pass to the capture, or why the file cannot be used.
 */
export function checkStorageState(opts: {
  cwd: string;
  storageState: string;
}): CheckStorageStateResult {
  const rel = opts.storageState;
  const fail = (detail: string): CheckStorageStateResult => ({
    ok: false,
    code: 'qaira.config.ground_storage_state_invalid',
    message: `testing.groundStorageState (${rel}) ${detail}`,
  });
  const cwd = path.resolve(opts.cwd);
  const abs = path.join(cwd, rel);
  let isFile = false;
  try {
    isFile = lstatSync(abs).isFile();
  } catch {
    /* reported below */
  }
  if (!isPortableRelativePath(rel) || !rel.endsWith('.json') || !safeDestination(cwd, rel)) {
    return fail('must be a .json file inside the project (no symlinks).');
  }
  if (!isFile) {
    return fail(
      'was not found. Create it with your sign-in setup step (Playwright: page.context().storageState({ path })).',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf-8'));
  } catch {
    return fail('is not valid JSON.');
  }
  // Playwright's storage state: { cookies: [...], origins: [...] }. Either
  // list may be empty, but a file with neither is not a storage state.
  const state = parsed as { cookies?: unknown; origins?: unknown } | null;
  const shaped =
    state !== null &&
    typeof state === 'object' &&
    !Array.isArray(state) &&
    (Array.isArray(state.cookies) || Array.isArray(state.origins)) &&
    (state.cookies === undefined || Array.isArray(state.cookies)) &&
    (state.origins === undefined || Array.isArray(state.origins));
  if (!shaped) {
    return fail('is not a Playwright storage state (expected "cookies" and "origins" lists).');
  }
  return { ok: true, path: abs };
}
