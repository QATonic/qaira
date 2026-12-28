/**
 * Keep tests away from the developer's real audit signing key
 * (~/.config/qaira/audit.key). Each test gets its own, initially absent,
 * key path, so a test only signs when it creates a key itself (e.g. via
 * `qaira init`) and results never depend on the machine running them.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach } from 'vitest';

// A git hook (the pre-commit hook runs these tests) exports GIT_DIR,
// GIT_INDEX_FILE and similar, pointing at the repository being committed.
// Tests that run git in temporary folders would then act on that repository:
// a test's sample commit once replaced a release commit on main. Unset them so
// every git a test spawns sees only its own folder.
for (const name of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
]) {
  delete process.env[name];
}

const dir = mkdtempSync(path.join(tmpdir(), 'qaira-audit-key-'));
let n = 0;

beforeEach(() => {
  delete process.env['QAIRA_AUDIT_KEY'];
  n += 1;
  process.env['QAIRA_AUDIT_KEY_FILE'] = path.join(dir, `audit-${n}.key`);
});
