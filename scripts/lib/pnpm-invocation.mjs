/**
 * Resolve pnpm to its JavaScript entry point so child processes never need
 * `shell: true` to execute the Windows `.cmd` shim.
 */
export function pnpmInvocation(args, env = process.env) {
  const pnpmEntry = env.npm_execpath;
  if (!pnpmEntry) {
    throw new Error('pnpm executable path is unavailable; run this command through a pnpm script');
  }
  return {
    command: process.execPath,
    args: [pnpmEntry, ...args],
  };
}
