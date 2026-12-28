import { z } from 'zod';

/**
 * Generate a deterministic, minimal-valid example value for a Zod schema.
 *
 * Used by `MockLlmClient`'s schema-driven mode to fabricate responses that
 * the runtime's validator will accept without scripting every fixture by
 * hand. NOT intended for production use — outputs are intentionally uniform
 * (all strings are "mock-string", all numbers are 0) so test assertions
 * stay readable.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function generateValid(schema: z.core.$ZodType): any {
  if (schema instanceof z.ZodString) return 'mock-string';
  if (schema instanceof z.ZodNumber) return 0;
  if (schema instanceof z.ZodBigInt) return 0n;
  if (schema instanceof z.ZodBoolean) return false;
  if (schema instanceof z.ZodDate) return new Date(0);
  if (schema instanceof z.ZodLiteral) return [...schema.values][0];
  if (schema instanceof z.ZodEnum) return schema.options[0];
  if (schema instanceof z.ZodArray) return [generateValid(schema.element)];
  if (schema instanceof z.ZodObject) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(schema.shape as z.ZodRawShape)) {
      if (!(child instanceof z.ZodOptional)) out[key] = generateValid(child);
    }
    return out;
  }
  if (schema instanceof z.ZodOptional) return undefined;
  if (schema instanceof z.ZodNullable) return null;
  if (schema instanceof z.ZodDefault) return schema.def.defaultValue;
  // A prefault is parsed, so its value may omit what the inner schema fills in.
  if (schema instanceof z.ZodPrefault) return schema.parse(undefined);
  // Covers discriminated unions, which extend ZodUnion.
  if (schema instanceof z.ZodUnion) return generateValid(schema.options[0]!);
  if (schema instanceof z.ZodRecord) return {};
  if (schema instanceof z.ZodUnknown || schema instanceof z.ZodAny) return null;
  if (schema instanceof z.ZodTuple) return schema.def.items.map((item) => generateValid(item));
  if (schema instanceof z.ZodLazy) return generateValid(schema.unwrap());
  // `z.string().transform(…)`: the input side has the original type.
  if (schema instanceof z.ZodPipe) return generateValid(schema.in);
  if (schema instanceof z.ZodReadonly) return generateValid(schema.unwrap());
  throw new Error(`schema-mock: unsupported Zod kind "${schema._zod.def.type}"`);
}
