import type { z } from 'zod';

/**
 * Generate a deterministic, minimal-valid example value for a Zod schema.
 *
 * Used by `MockLlmClient`'s schema-driven mode to fabricate responses that
 * the runtime's validator will accept without scripting every fixture by
 * hand. NOT intended for production use — outputs are intentionally uniform
 * (all strings are "mock-string", all numbers are 0) so test assertions
 * stay readable.
 *
 * **Why this is more involved than it looks:** Zod 3.25 ships two internal
 * shapes for the same schemas depending on which import path the consumer
 * resolves:
 *   - "v3 shape" (legacy): `_def.typeName === 'ZodEnum'`, `_def.values`,
 *     `_def.shape()` is a function
 *   - "v4 shape": `_def.type === 'enum'`, `_def.entries`, `_def.shape` is
 *     an object directly
 * In a single test process, schemas from `@qaira/shared` (built against
 * shared's resolved zod) come through as v3-shape, while a locally-imported
 * `z.string()` produces v4-shape. We normalize on the way in so callers
 * never have to think about it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDef = Record<string, any>;

function kindOf(def: AnyDef): string {
  if (typeof def['type'] === 'string') return def['type'];
  if (typeof def['typeName'] === 'string') {
    // 'ZodEnum' -> 'enum', 'ZodNativeEnum' -> 'enum' (we don't distinguish),
    // 'ZodDiscriminatedUnion' -> 'discriminated_union', etc.
    const stripped = (def['typeName'] as string).replace(/^Zod/, '');
    if (stripped === 'NativeEnum') return 'enum';
    if (stripped === 'DiscriminatedUnion') return 'discriminated_union';
    return (
      stripped[0]!.toLowerCase() +
      stripped
        .slice(1)
        .replace(/([A-Z])/g, '_$1')
        .toLowerCase()
    );
  }
  return 'unknown';
}

function isOptionalDef(def: AnyDef): boolean {
  return def['type'] === 'optional' || def['typeName'] === 'ZodOptional';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function generateValid(schema: z.ZodTypeAny): any {
  const def = schema._def as unknown as AnyDef;
  const kind = kindOf(def);

  switch (kind) {
    case 'string':
      return 'mock-string';
    case 'number':
      return 0;
    case 'bigint':
      return 0n;
    case 'boolean':
      return false;
    case 'date':
      return new Date(0);

    case 'literal': {
      // v4: `values: any[]` (an array of allowed literals).
      // v3: `value: any` (single literal).
      const values = def['values'] as unknown[] | undefined;
      if (values && Array.isArray(values)) return values[0];
      return def['value'];
    }

    case 'enum': {
      // v4: `entries` is an object map (label -> value).
      // v3 `z.enum([...])`: `values` is an array of allowed values.
      // v3 `z.nativeEnum(E)`: `values` is an object map (label -> value),
      // not an array — so handle both array and object forms.
      const entries = def['entries'] as Record<string, unknown> | undefined;
      if (entries) return Object.values(entries)[0];
      const values = def['values'] as unknown[] | Record<string, unknown> | undefined;
      if (Array.isArray(values)) return values[0];
      if (values && typeof values === 'object') return Object.values(values)[0];
      return undefined;
    }

    case 'array': {
      // v4: `element` is the inner schema.
      // v3: `type` is the inner schema (collides with the discriminator name
      // in v4, but in v3 there's no `type` field at all).
      const inner = (def['element'] ?? def['type']) as z.ZodTypeAny;
      return [generateValid(inner)];
    }

    case 'object': {
      // v4: `shape` is an object.
      // v3: `shape` is a () => object thunk.
      const shapeRaw = def['shape'];
      const shape = (
        typeof shapeRaw === 'function'
          ? (shapeRaw as () => Record<string, z.ZodTypeAny>)()
          : (shapeRaw as Record<string, z.ZodTypeAny>)
      ) as Record<string, z.ZodTypeAny>;
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(shape)) {
        const childDef = child._def as unknown as AnyDef;
        if (isOptionalDef(childDef)) continue;
        out[key] = generateValid(child);
      }
      return out;
    }

    case 'optional':
      return undefined;
    case 'nullable':
      return null;

    case 'default': {
      // v4: `defaultValue` is the value directly.
      // v3: `defaultValue` is a () => value thunk.
      const dv = def['defaultValue'];
      return typeof dv === 'function' ? (dv as () => unknown)() : dv;
    }

    case 'union': {
      const options = def['options'] as z.ZodTypeAny[];
      return generateValid(options[0]!);
    }

    case 'discriminated_union':
    case 'discriminatedUnion': {
      const options = def['options'] as z.ZodTypeAny[] | Map<unknown, z.ZodTypeAny>;
      const arr = Array.isArray(options) ? options : Array.from(options.values());
      return generateValid(arr[0]!);
    }

    case 'record':
      return {};

    case 'unknown':
    case 'any':
      return null;

    case 'tuple': {
      const items = def['items'] as z.ZodTypeAny[];
      return items.map((it) => generateValid(it));
    }

    case 'lazy': {
      const getter = def['getter'] as () => z.ZodTypeAny;
      return generateValid(getter());
    }

    case 'effects': {
      // v3 only — wraps an inner schema with a refine/transform.
      const inner = def['schema'] as z.ZodTypeAny | undefined;
      if (inner) return generateValid(inner);
      return null;
    }

    case 'pipe': {
      // v4 — `z.string().refine()` wraps as a pipe; the input schema has
      // the original type.
      const input = def['in'] as z.ZodTypeAny | undefined;
      if (input) return generateValid(input);
      return null;
    }

    case 'transform':
    case 'readonly': {
      const inner = (def['innerType'] ?? def['schema']) as z.ZodTypeAny | undefined;
      if (inner) return generateValid(inner);
      return null;
    }

    default:
      throw new Error(`schema-mock: unsupported Zod kind "${kind}"`);
  }
}
