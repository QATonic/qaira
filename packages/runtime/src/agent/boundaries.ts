/**
 * Boundaries no permission mode can lift (docs/internal/QAIRA_Agent_Design.md §6.3).
 * Tools call these before acting; a violation is refused outright, never asked.
 */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

export class BoundaryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BoundaryError';
    this.code = code;
  }
}

/** Files the agent may never read, whatever the mode: secrets and credentials. */
const SECRET_PATH =
  /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|\.pypirc|id_[a-z0-9]+|.*\.(pem|key|p12|pfx|keystore|jks)|credentials(\.json)?|secrets?(\.[a-z]+)?)$/iu;
/** Directories the agent never reads into: VCS internals, dependencies, Qaira's key store. */
const BLOCKED_DIR = /(^|\/)(\.git|node_modules)(\/|$)/iu;

/**
 * Resolve a project-relative path, refusing anything outside the project
 * (including through a symlink) and secret files.
 *
 * @returns The absolute path.
 */
export function resolveReadablePath(
  projectRoot: string,
  relative: string,
  denied: readonly string[] = [],
): string {
  const abs = resolveInside(projectRoot, relative);
  const rel = path.relative(realRoot(projectRoot), abs).replaceAll('\\', '/');
  // Check what was asked for as well as what it resolved to: a name the
  // filesystem treats as an alias must not slip past either.
  const asked = relative.replaceAll('\\', '/');
  if (BLOCKED_DIR.test(rel) || BLOCKED_DIR.test(asked)) {
    throw new BoundaryError(
      'qaira.agent.path_blocked',
      `${relative} is not readable by the agent.`,
    );
  }
  if (SECRET_PATH.test(rel) || SECRET_PATH.test(asked)) {
    throw new BoundaryError(
      'qaira.agent.secret_path',
      `${relative} looks like a secret or credentials file; the agent never reads those.`,
    );
  }
  for (const d of denied) {
    const deniedAbs = canonical(path.resolve(realRoot(projectRoot), d));
    if (samePath(abs, deniedAbs)) {
      throw new BoundaryError(
        'qaira.agent.secret_path',
        `${relative} holds signed-in browser state; the agent never reads it.`,
      );
    }
  }
  return abs;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function canonical(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * Resolve a path the agent may write: inside the test directory or `.qaira/`
 * only (hard rule 10).
 *
 * @returns The absolute path.
 */
export function resolveWritablePath(
  projectRoot: string,
  testDir: string,
  relative: string,
): string {
  const abs = resolveInside(projectRoot, relative);
  const root = realRoot(projectRoot);
  const allowed = [path.resolve(root, testDir), path.resolve(root, '.qaira')];
  if (!allowed.some((dir) => abs === dir || abs.startsWith(dir + path.sep))) {
    throw new BoundaryError(
      'qaira.agent.write_outside_tests',
      `${relative} is outside ${testDir}/ and .qaira/; the agent writes nowhere else.`,
    );
  }
  return abs;
}

/**
 * Refuse a URL whose origin is not one of the app's configured origins
 * (hard rule 5: no outbound network except the app, the provider and MCP).
 */
export function assertAllowedOrigin(url: string, origins: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BoundaryError('qaira.agent.invalid_url', `${url} is not a valid absolute URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BoundaryError('qaira.agent.invalid_url', `${url}: only http and https are allowed.`);
  }
  const allowed = origins.map((o) => {
    try {
      return new URL(o).origin;
    } catch {
      return o;
    }
  });
  if (!allowed.includes(parsed.origin)) {
    throw new BoundaryError(
      'qaira.agent.origin_not_allowed',
      `${parsed.origin} is not the app under test (${allowed.join(', ') || 'no app.baseUrl configured'}). ` +
        'The agent only sends requests to the app.',
    );
  }
  return parsed;
}

function realRoot(projectRoot: string): string {
  try {
    return realpathSync.native(projectRoot);
  } catch {
    return path.resolve(projectRoot);
  }
}

/** Resolve inside the project, following symlinks of what exists. */
function resolveInside(projectRoot: string, relative: string): string {
  const root = realRoot(projectRoot);
  if (path.isAbsolute(relative) || /^[a-zA-Z]:/u.test(relative)) {
    throw new BoundaryError(
      'qaira.agent.path_outside',
      `${relative}: use a project-relative path.`,
    );
  }
  // No `:` anywhere: on Windows `name::$DATA` and `name:stream` are other
  // names for a file's contents. No control characters either.
  // eslint-disable-next-line no-control-regex
  if (/[:\u0000-\u001f]/u.test(relative)) {
    throw new BoundaryError('qaira.agent.path_invalid', `${relative}: not a valid project path.`);
  }
  let abs = path.resolve(root, relative);
  // Follow the deepest existing ancestor's real path, so a symlink can't lead out.
  let probe = abs;
  for (;;) {
    try {
      lstatSync(probe);
      // The native call expands Windows short names (ENV~1) and returns the
      // file's real case, so the name checks see the file's true name.
      const real = realpathSync.native(probe);
      abs = path.join(real, path.relative(probe, abs));
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new BoundaryError('qaira.agent.path_outside', `${relative} is outside the project.`);
  }
  return abs;
}
