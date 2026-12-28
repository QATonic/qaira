import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseProjectMemory, type ProjectMemory } from './parse.js';

/**
 * Default filename for the Qaira project-memory document. Matches what
 * `qaira init` writes (W1-T6 template).
 */
export const PROJECT_MEMORY_FILENAME = 'QAIRA.md';

/**
 * Read + parse the QAIRA.md at the project root.
 *
 *   - Returns `null` if the file is missing — projects that haven't run
 *     `qaira init` yet are valid; the runtime simply has no memory to
 *     inject. Skills should still work with empty context.
 *   - Read errors (permissions, transient I/O) propagate. We don't
 *     swallow them because they usually indicate a broken setup the
 *     user should see.
 */
export function loadProjectMemory(projectRoot: string): ProjectMemory | null {
  const fullPath = path.join(projectRoot, PROJECT_MEMORY_FILENAME);
  if (!existsSync(fullPath)) return null;
  const text = readFileSync(fullPath, 'utf-8');
  return parseProjectMemory(text);
}
