/**
 * `qaira run [pattern] -- <playwright args>`: everything after `--` goes to
 * Playwright as is. Commander hands operands after `--` to `[pattern]` too, so
 * `run --xray -- -g "login"` used to make `-g` the file pattern and drop
 * "login" (live test H7). Kept free of imports so the CLI entry can use it.
 */

/** Playwright flags Qaira sets itself; passing them would break its report or capture. */
const RESERVED = /^(?:--reporter|--config|-c)(?:=|$)/u;

export type PlaywrightPassthrough =
  | { ok: true; pattern: string | undefined; playwrightArgs: string[] }
  | { ok: false; message: string };

/**
 * Split the raw argv into the command's own `[pattern]` and the arguments
 * after `--`.
 *
 * @param rawArgs The argv Commander parsed (`program.rawArgs`).
 * @param pattern The `[pattern]` operand Commander assigned.
 */
export function splitPlaywrightArgs(
  rawArgs: readonly string[],
  pattern: string | undefined,
): PlaywrightPassthrough {
  const dd = rawArgs.indexOf('--');
  const playwrightArgs = dd >= 0 ? rawArgs.slice(dd + 1) : [];
  const reserved = playwrightArgs.find((a) => RESERVED.test(a));
  if (reserved !== undefined) {
    return {
      ok: false,
      message: `${reserved} cannot be passed to Playwright: Qaira sets its own reporter and config.`,
    };
  }
  // The operand Commander took from after `--` is Playwright's, not a pattern.
  const own = pattern !== undefined && pattern === playwrightArgs[0] ? undefined : pattern;
  return { ok: true, pattern: own, playwrightArgs };
}
