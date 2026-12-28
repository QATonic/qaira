/**
 * The minimum Node version Qaira runs on (defect 5). Kept free of imports so
 * the CLI entry point can check it before loading @qaira/runtime, which would
 * otherwise crash with "No such built-in module: node:sqlite" on older Node.
 */

/**
 * First Node release where `node:sqlite` loads without a flag (22.13.0;
 * 22.5–22.12 need --experimental-sqlite). Keep in step with `engines.node`.
 */
export const MIN_NODE_VERSION = '22.13.0';

/** True when a Node version string (`22.13.0`, `v24.1.0`) meets {@link MIN_NODE_VERSION}. */
export function meetsMinimumNode(version: string): boolean {
  const parse = (v: string): number[] =>
    v
      .replace(/^v/, '')
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  const have = parse(version);
  const need = parse(MIN_NODE_VERSION);
  for (let i = 0; i < need.length; i++) {
    if ((have[i] ?? 0) !== need[i]) return (have[i] ?? 0) > need[i]!;
  }
  return true;
}

/** The message the CLI prints when Node is too old. */
export function unsupportedNodeMessage(version: string): string {
  return (
    `Qaira needs Node ${MIN_NODE_VERSION} or newer (this is Node ${version}); ` +
    `its built-in SQLite (node:sqlite) is not available without a flag before that. ` +
    `Upgrade Node, then rerun.\n`
  );
}
