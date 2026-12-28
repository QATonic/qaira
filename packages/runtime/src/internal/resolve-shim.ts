/**
 * Cross-platform spawn-resolver. Replaces the W6-era `shell: true` +
 * DEP0190-suppression workaround per IMPROVEMENT_PLAN.md B1.
 *
 * The problem: Node 18+ refuses to directly spawn `.cmd`/`.bat`
 * shims (npx.cmd, etc.) without `shell: true`. Node 22+ then emits
 * DEP0190 ("args aren't escaped when shell is true") on every such
 * call. The original workaround was to use `shell: true` + suppress
 * DEP0190 — clever but brittle (Node may escalate DEP0190 to an
 * error eventually, breaking Windows support overnight).
 *
 * The proper fix: resolve `bin` to its absolute path. When the
 * resolved path is a Windows `.cmd`/`.bat`, invoke it via
 * `cmd.exe /c <path> args` explicitly. That's a controlled cmd.exe
 * call with our exact args — no shell-metachar interpretation,
 * no DEP0190.
 *
 * POSIX paths flow through unchanged (no shimming needed).
 *
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

export interface ResolvedSpawn {
  bin: string;
  args: readonly string[];
  /**
   * Pass to `spawn()` as-is. True when `args` is an already-escaped cmd.exe
   * line that Node must not quote again.
   */
  windowsVerbatimArguments: boolean;
}

const whereCache = new Map<string, string | null>();

function resolveBinaryWindows(name: string): string | null {
  if (path.isAbsolute(name)) return name;
  if (name.includes(path.sep) || name.includes('/')) return path.resolve(name);
  if (whereCache.has(name)) return whereCache.get(name) ?? null;
  // `where.exe` is in C:\Windows\System32 on every Windows PATH —
  // directly invokable without shell:true.
  const r = spawnSync('where', [name], { encoding: 'utf8', shell: false });
  if (r.status !== 0) {
    whereCache.set(name, null);
    return null;
  }
  const lines = (r.stdout ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  // `where` returns multiple matches for a name like `npx`:
  //   C:\Program Files\nodejs\npx          (a POSIX shell script — UNRUNNABLE by Node on Win32)
  //   C:\Program Files\nodejs\npx.cmd      (the Windows shim — what we want)
  //   C:\Program Files\nodejs\npx.ps1      (PowerShell shim)
  // Prefer .cmd/.exe/.bat over .ps1 over extension-less, matching
  // Windows' own PATHEXT resolution order (cmd before exe doesn't
  // matter for npx, but .cmd before extensionless is the bug fix).
  const priority = (p: string): number => {
    if (/\.exe$/i.test(p)) return 0;
    if (/\.cmd$/i.test(p)) return 1;
    if (/\.bat$/i.test(p)) return 2;
    if (/\.ps1$/i.test(p)) return 4; // PowerShell shim — last resort
    if (/\.[a-z0-9]+$/i.test(p)) return 5;
    return 3; // extension-less (POSIX script in node-on-win) → don't prefer
  };
  lines.sort((a, b) => priority(a) - priority(b));
  const first = lines[0] ?? null;
  whereCache.set(name, first);
  return first;
}

/**
 * Resolve a (bin, args) pair into a spawn-ready (bin, args) pair
 * that does NOT need `shell: true`. The returned tuple is safe to
 * pass to `spawn()` / `spawnSync()` with `shell: false`.
 *
 * - POSIX: bin/args returned unchanged.
 * - Windows + bin already a path or absolute: kept as-is, except a
 *   `.cmd`/`.bat` extension gets wrapped in `cmd.exe /c`.
 * - Windows + bin is a bare name like 'npx': resolves via `where`.
 *   If resolution fails (binary not on PATH) the original (bin,
 *   args) is returned; the caller may fall back to shell:true and
 *   the filter guards the resulting deprecation noise.
 */
export function resolveSpawn(bin: string, args: readonly string[]): ResolvedSpawn {
  if (process.platform !== 'win32') return { bin, args, windowsVerbatimArguments: false };
  const resolved = resolveBinaryWindows(bin);
  if (resolved === null) return { bin, args, windowsVerbatimArguments: false };
  if (/\.(cmd|bat)$/i.test(resolved)) {
    // Node's default argument quoting is for C programs, not cmd.exe: with
    // `cmd /c "<shim>" "a b"` cmd strips the first and last quote of the line
    // and the arguments break apart (live finding O3). Build the line
    // ourselves: `/s` keeps everything inside the outer quotes literally, each
    // argument is C-quoted, then cmd metacharacters are caret-escaped twice:
    // once for this cmd.exe and once for the shim's own `%*` re-expansion.
    const line = [
      escapeCmdMeta(resolved),
      ...args.map((a) => escapeCmdMeta(escapeCmdMeta(quoteForC(a)))),
    ].join(' ');
    return {
      bin: 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { bin: resolved, args, windowsVerbatimArguments: false };
}

// Characters cmd.exe treats specially (the set cross-spawn escapes).
const CMD_META = /([()\][%!^"`<>&|;, *?])/gu;

function escapeCmdMeta(text: string): string {
  return text.replace(CMD_META, '^$1');
}

/** Quote one argument the way the C runtime (and Node) parses argv. */
function quoteForC(arg: string): string {
  // Backslashes are literal unless they precede a quote, so double the ones
  // before a quote (and before the closing quote added below).
  const escaped = arg.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\*)$/u, '$1$1');
  return `"${escaped}"`;
}

/**
 * @deprecated B1 fixed the underlying issue; new code should call
 * `resolveSpawn()` and spawn with `{ shell: false }`. Always
 * returns `false` now; retained as a no-op for any out-of-tree
 * callers that may have imported it.
 */
export function spawnShellOption(): boolean {
  return false;
}
