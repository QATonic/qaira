import { InvalidArgumentError } from 'commander';

/**
 * Commander parsers for numeric options. A bare `parseInt` turned
 * `history --limit abc` into NaN and a crash (exit 5, live test); these make
 * a bad value a usage error (exit 1) that says what is allowed.
 */

/** An integer of at least `min`. */
export function intArg(min: number): (value: string) => number {
  return (value) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) {
      throw new InvalidArgumentError(`"${value}" is not a whole number of at least ${min}.`);
    }
    return n;
  };
}

/** A number from 0 to 1. */
export function fractionArg(value: string): number {
  const n = Number(value);
  if (value.trim() === '' || !Number.isFinite(n) || n < 0 || n > 1) {
    throw new InvalidArgumentError(`"${value}" is not a number from 0 to 1.`);
  }
  return n;
}

const PERMISSION_CLASSES = ['read', 'observe', 'write', 'execute', 'external'] as const;

/** `--allow write,execute`: permission classes an agent session may use without asking. */
export function permissionClassesArg(value: string): Array<(typeof PERMISSION_CLASSES)[number]> {
  const classes = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const unknown = classes.filter((c) => !(PERMISSION_CLASSES as readonly string[]).includes(c));
  if (classes.length === 0 || unknown.length > 0) {
    throw new InvalidArgumentError(
      `"${value}" is not a list of permission classes (${PERMISSION_CLASSES.join(', ')}).`,
    );
  }
  return classes as Array<(typeof PERMISSION_CLASSES)[number]>;
}
