import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  Artifact,
  DesignSpec,
  Mode,
  RequirementsIntakeOutput,
  RiskScoreOutput,
  Workflow,
} from '@qaira/shared';
import { generateValid } from '../../../src/test-helpers/schema-mock.js';

describe('generateValid — primitives', () => {
  it('generates a valid string', () => {
    expect(typeof generateValid(z.string())).toBe('string');
  });

  it('generates a valid number', () => {
    expect(typeof generateValid(z.number())).toBe('number');
  });

  it('default integer satisfies .int().nonnegative()', () => {
    const schema = z.number().int().nonnegative();
    const out = generateValid(schema);
    expect(Number.isInteger(out)).toBe(true);
    expect(() => schema.parse(out)).not.toThrow();
  });

  it('generates a boolean', () => {
    expect(typeof generateValid(z.boolean())).toBe('boolean');
  });
});

describe('generateValid — enums + literals', () => {
  it('returns the first enum value', () => {
    expect(generateValid(z.enum(['LITE', 'FULL', 'TRUST']))).toBe('LITE');
  });

  it('returns a literal exactly', () => {
    expect(generateValid(z.literal(1))).toBe(1);
    expect(generateValid(z.literal('foo'))).toBe('foo');
  });

  it('handles native enums', () => {
    enum Color {
      Red = 'red',
      Blue = 'blue',
    }
    expect(generateValid(z.nativeEnum(Color))).toBe(Color.Red);
  });
});

describe('generateValid — composite', () => {
  it('object: skips optional fields, fills required ones', () => {
    const schema = z.object({
      name: z.string(),
      age: z.number().int().min(0),
      nickname: z.string().optional(),
    });
    const out = generateValid(schema) as Record<string, unknown>;
    expect(out['name']).toBeTypeOf('string');
    expect(out['age']).toBeTypeOf('number');
    expect(out).not.toHaveProperty('nickname');
    expect(() => schema.parse(out)).not.toThrow();
  });

  it('array: returns at least one element so callers see element shape', () => {
    const out = generateValid(z.array(z.string())) as unknown[];
    expect(out.length).toBeGreaterThanOrEqual(1);
    expect(out.every((s) => typeof s === 'string')).toBe(true);
  });

  it('array with .min(1) is satisfied by the 1-element default (covers Qaira schemas)', () => {
    const schema = z.array(z.string()).min(1);
    expect(() => schema.parse(generateValid(schema))).not.toThrow();
  });

  it('nullable: returns null', () => {
    expect(generateValid(z.string().nullable())).toBeNull();
  });

  it('default: returns the default value', () => {
    expect(generateValid(z.string().default('hello'))).toBe('hello');
    expect(generateValid(z.array(z.string()).default([]))).toEqual([]);
  });

  it('union: picks the first option', () => {
    expect(generateValid(z.union([z.literal('a'), z.literal('b')]))).toBe('a');
  });

  it('record: returns empty object', () => {
    expect(generateValid(z.record(z.string(), z.unknown()))).toEqual({});
  });

  it('unknown / any: returns null', () => {
    expect(generateValid(z.unknown())).toBeNull();
    expect(generateValid(z.any())).toBeNull();
  });

  it('tuple: generates one valid value per position', () => {
    const out = generateValid(z.tuple([z.string(), z.number()])) as unknown[];
    expect(out).toHaveLength(2);
    expect(typeof out[0]).toBe('string');
    expect(typeof out[1]).toBe('number');
  });

  it('lazy: resolves the lazy thunk', () => {
    const lazy: z.ZodTypeAny = z.lazy(() => z.string());
    expect(typeof generateValid(lazy)).toBe('string');
  });

  it('throws on truly unsupported types', () => {
    // ZodNever has no inhabitants; we throw rather than silently return undefined.
    expect(() => generateValid(z.never())).toThrowError(/unsupported Zod kind/);
  });
});

describe('generateValid — round-trip against Qaira schemas', () => {
  it('Mode parses', () => {
    expect(() => Mode.parse(generateValid(Mode))).not.toThrow();
  });

  it('Workflow parses', () => {
    const w = generateValid(Workflow);
    expect(() => Workflow.parse(w)).not.toThrow();
  });

  it('RequirementsIntakeOutput parses', () => {
    const r = generateValid(RequirementsIntakeOutput);
    expect(() => RequirementsIntakeOutput.parse(r)).not.toThrow();
  });

  it('RiskScoreOutput parses', () => {
    expect(() => RiskScoreOutput.parse(generateValid(RiskScoreOutput))).not.toThrow();
  });

  it('DesignSpec parses (the most complex schema in v0.1)', () => {
    const d = generateValid(DesignSpec);
    expect(() => DesignSpec.parse(d)).not.toThrow();
  });

  it('Artifact parses', () => {
    expect(() => Artifact.parse(generateValid(Artifact))).not.toThrow();
  });
});
