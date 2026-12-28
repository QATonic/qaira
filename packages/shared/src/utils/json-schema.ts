import { z } from 'zod';

/**
 * Convert a Zod schema to a self-contained Draft 7 JSON Schema of the values it accepts.
 *
 * Used for the tool schemas sent to the models and for the published config schemas:
 * - It describes the input, so a property with a default stays optional.
 * - Objects are closed (`additionalProperties: false`) unless the schema allows extra keys. Zod
 *   strips unknown keys; saying so stops a model from inventing them and lets editors flag typos.
 * - Bounds and key rules Zod adds to every integer and record are left out: they say nothing the
 *   type does not, and strict tool use rejects some of them.
 *
 * @param schema Any Zod schema.
 * @returns A plain JSON Schema object without internal `$ref`s for reused schemas.
 */
export function zodToDraft7(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    override: ({ zodSchema, jsonSchema }) => {
      const def = zodSchema._zod.def;
      if (def.type === 'object' && (def as { catchall?: unknown }).catchall === undefined) {
        jsonSchema.additionalProperties = false;
      }
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
      if (def.type === 'record') {
        const keys = jsonSchema.propertyNames;
        if (typeof keys === 'object' && Object.keys(keys).join() === 'type') {
          delete jsonSchema.propertyNames;
        }
      }
    },
  }) as Record<string, unknown>;
}
