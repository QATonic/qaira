import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { zodToDraft7 } from '../../../src/utils/json-schema.js';

describe('zodToDraft7', () => {
  it('describes the accepted input: a defaulted property is optional', () => {
    const schema = zodToDraft7(z.object({ a: z.string(), b: z.number().default(1) }));
    expect(schema).toMatchObject({ type: 'object', required: ['a'] });
  });

  it('closes objects, except where the schema allows extra keys', () => {
    const inner = z.object({ x: z.string() });
    const schema = zodToDraft7(
      z.object({ closed: inner, open: z.looseObject({ y: z.string() }) }),
    ) as { additionalProperties: unknown; properties: Record<string, Record<string, unknown>> };
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties['closed']!['additionalProperties']).toBe(false);
    expect(schema.properties['open']!['additionalProperties']).not.toBe(false);
  });

  it('leaves out bounds and key rules that only restate the type, and keeps real ones', () => {
    const schema = zodToDraft7(
      z.object({
        any: z.number().int(),
        bounded: z.number().int().min(1).max(5),
        map: z.record(z.string(), z.number()),
      }),
    );
    expect(schema['properties']).toEqual({
      any: { type: 'integer' },
      bounded: { type: 'integer', minimum: 1, maximum: 5 },
      map: { type: 'object', additionalProperties: { type: 'number' } },
    });
  });

  it('writes a reused schema out in place instead of using $ref', () => {
    const level = z.enum(['low', 'high']);
    const schema = zodToDraft7(z.object({ a: level, b: z.array(level) }));
    expect(JSON.stringify(schema)).not.toContain('$ref');
  });
});
