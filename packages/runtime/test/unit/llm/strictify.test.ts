import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  anthropicStrictify,
  openaiFunctionSchema,
  openaiStrictify,
} from '../../../src/llm/strictify.js';

/** Convenience: a Zod schema → its zod-to-json-schema → strictified form. */
function strictifyZod(schema: z.ZodTypeAny): Record<string, unknown> {
  return openaiStrictify(zodToJsonSchema(schema, { target: 'jsonSchema7' }));
}

describe('openaiStrictify', () => {
  it('strips unsupported validation keywords (minLength, exclusiveMinimum, default, $schema)', () => {
    const out = strictifyZod(
      z.object({
        name: z.string().min(1),
        count: z.number().int().positive(),
        tags: z.array(z.string()).default([]),
      }),
    );
    expect(out['$schema']).toBeUndefined();
    const props = out['properties'] as Record<string, Record<string, unknown>>;
    expect(props['name']['minLength']).toBeUndefined();
    expect(props['count']['exclusiveMinimum']).toBeUndefined();
    // The array `default: []` must be gone too.
    expect(props['tags']['default']).toBeUndefined();
  });

  it('sets additionalProperties:false on every object', () => {
    const out = strictifyZod(
      z.object({
        outer: z.string(),
        nested: z.object({ inner: z.string() }),
      }),
    );
    expect(out['additionalProperties']).toBe(false);
    const nested = (out['properties'] as Record<string, Record<string, unknown>>)['nested'];
    expect(nested['additionalProperties']).toBe(false);
  });

  it('promotes every property into required (strict-mode rule)', () => {
    const out = strictifyZod(
      z.object({
        a: z.string(),
        b: z.string().optional(),
      }),
    );
    expect(out['required']).toEqual(expect.arrayContaining(['a', 'b']));
    expect((out['required'] as string[]).sort()).toEqual(['a', 'b']);
  });

  it('makes an optional property nullable rather than omitting it', () => {
    const out = strictifyZod(
      z.object({
        required: z.string(),
        note: z.string().optional(),
      }),
    );
    const props = out['properties'] as Record<string, Record<string, unknown>>;
    // required field keeps its bare type
    expect(props['required']['type']).toBe('string');
    // optional field becomes a nullable union
    expect(props['note']['type']).toEqual(['string', 'null']);
  });

  it('recurses into array items', () => {
    const out = strictifyZod(
      z.object({
        rows: z.array(z.object({ id: z.string(), opt: z.number().optional() })),
      }),
    );
    const rows = (out['properties'] as Record<string, Record<string, unknown>>)['rows'];
    const items = rows['items'] as Record<string, unknown>;
    expect(items['additionalProperties']).toBe(false);
    expect(items['required']).toEqual(expect.arrayContaining(['id', 'opt']));
  });

  it('recurses into anyOf/oneOf combinators', () => {
    const out = openaiStrictify({
      anyOf: [
        { type: 'object', properties: { x: { type: 'string', minLength: 2 } }, required: ['x'] },
        { type: 'object', properties: { y: { type: 'number' } } },
      ],
    });
    const branches = out['anyOf'] as Array<Record<string, unknown>>;
    expect(branches[0]['additionalProperties']).toBe(false);
    const xProp = (branches[0]['properties'] as Record<string, Record<string, unknown>>)['x'];
    expect(xProp['minLength']).toBeUndefined();
    // y was not required originally → nullable now, and required after.
    const yProp = (branches[1]['properties'] as Record<string, Record<string, unknown>>)['y'];
    expect(yProp['type']).toEqual(['number', 'null']);
    expect(branches[1]['required']).toEqual(['y']);
  });

  it('preserves enum and description keywords', () => {
    const out = strictifyZod(
      z.object({
        kind: z.enum(['a', 'b']).describe('the kind'),
      }),
    );
    const kind = (out['properties'] as Record<string, Record<string, unknown>>)['kind'];
    expect(kind['enum']).toEqual(['a', 'b']);
  });

  it('is a no-op on non-object input', () => {
    expect(openaiStrictify('not-a-schema' as unknown)).toBe('not-a-schema');
  });

  it('inlines an internal $ref (OpenAI rejects nested refs)', () => {
    // Mirrors zod-to-json-schema reusing an enum: a nested $ref pointing at
    // another property's definition.
    const out = openaiStrictify({
      type: 'object',
      properties: {
        technique: { type: 'string', enum: ['a', 'b'] },
        list: {
          type: 'array',
          items: { $ref: '#/properties/technique' },
        },
      },
      required: ['technique', 'list'],
    });
    const items = (out['properties'] as Record<string, Record<string, unknown>>)['list'][
      'items'
    ] as Record<string, unknown>;
    expect(items['$ref']).toBeUndefined(); // ref gone
    expect(items['enum']).toEqual(['a', 'b']); // resolved to the target enum
  });

  it('does not infinite-loop on a recursive $ref', () => {
    const out = openaiStrictify({
      type: 'object',
      properties: {
        self: { $ref: '#' }, // points at the root
      },
      required: ['self'],
    });
    // Reaches here without hanging; the cycle guard left the ref or a shallow copy.
    expect(out['type']).toBe('object');
  });
});

// Live benchmark 2026-11-30: OpenAI refused every agent turn because http_get's
// `headers` record became an object without `properties` under strict mode.
describe('openaiFunctionSchema', () => {
  it('keeps strict mode for a schema strict mode can express', () => {
    const json = zodToJsonSchema(z.object({ path: z.string(), limit: z.number().optional() }));
    const out = openaiFunctionSchema(json);
    expect(out.strict).toBe(true);
    expect(out.parameters).toEqual(openaiStrictify(json));
  });

  it('sends a schema with a free-form map non-strict, refs inlined', () => {
    const shared = z.enum(['GET', 'HEAD']);
    const json = zodToJsonSchema(
      z.object({
        target: z.string(),
        method: shared,
        again: shared,
        headers: z.record(z.string(), z.string()).default({}),
      }),
    );
    const out = openaiFunctionSchema(json);
    expect(out.strict).toBe(false);
    expect(JSON.stringify(out.parameters)).not.toContain('$ref');
    expect(out.parameters).not.toHaveProperty('$schema');
    expect(out.parameters['properties']).toMatchObject({
      headers: { type: 'object', additionalProperties: { type: 'string' } },
      again: { enum: ['GET', 'HEAD'] },
    });
  });

  it('finds a map nested inside an optional field', () => {
    const json = zodToJsonSchema(
      z.object({ name: z.string(), args: z.record(z.string(), z.unknown()).optional() }),
    );
    expect(openaiFunctionSchema(json).strict).toBe(false);
  });
});

// Anthropic strict tool use (Claude Sonnet 5.5 / Opus 5.5 / Fable 5.1): every
// skill schema was rejected for numeric bounds, and design.* for a nested $ref.
describe('anthropicStrictify', () => {
  const schema = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: {
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      minimum: { type: 'string', minLength: 1 },
      scenarios: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            technique: { type: 'string', enum: ['a', 'b'] },
            again: { $ref: '#/properties/scenarios/items/properties/technique' },
          },
          required: ['technique'],
        },
      },
    },
    required: ['confidence'],
  };

  it('drops numeric bounds, inlines nested refs and closes objects', () => {
    const out = anthropicStrictify(schema) as any;
    expect(out.properties.confidence).toEqual({ type: 'number' });
    // A property that happens to be called "minimum" is kept.
    expect(out.properties.minimum).toEqual({ type: 'string', minLength: 1 });
    expect(out.properties.scenarios.items.properties.again).toEqual({
      type: 'string',
      enum: ['a', 'b'],
    });
    expect(out.additionalProperties).toBe(false);
    expect(out.properties.scenarios.items.additionalProperties).toBe(false);
    // Optional stays optional (unlike OpenAI strict mode).
    expect(out.required).toEqual(['confidence']);
    expect(out.properties.scenarios.items.required).toEqual(['technique']);
  });

  it('does not mutate its input', () => {
    const copy = JSON.parse(JSON.stringify(schema));
    anthropicStrictify(schema);
    expect(schema).toEqual(copy);
  });
});
