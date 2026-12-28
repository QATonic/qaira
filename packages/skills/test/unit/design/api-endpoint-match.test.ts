import { describe, expect, it } from 'vitest';
import { endpointStepPattern } from '../../../src/design/api.js';

describe('endpointStepPattern — boundary-matched endpoint coverage (no prefix collision)', () => {
  it('matches the exact endpoint', () => {
    const re = endpointStepPattern('/pets', 'GET');
    expect(re.test('GET /pets to list all pets')).toBe(true);
    expect(re.test('send a GET /pets request')).toBe(true);
  });

  it('does NOT credit a base path from a sub-path step (the prefix-collision bug)', () => {
    const re = endpointStepPattern('/pets', 'GET');
    // A scenario for /pets/{id} must NOT count toward /pets coverage.
    expect(re.test('GET /pets/123 to fetch one pet')).toBe(false);
    expect(re.test('GET /pets/{id}')).toBe(false);
  });

  it('matches a parameterised endpoint against a concrete id', () => {
    const re = endpointStepPattern('/pets/{id}', 'GET');
    expect(re.test('GET /pets/123')).toBe(true);
    expect(re.test('GET /pets/abc?expand=true')).toBe(true);
  });

  it('respects the HTTP method', () => {
    const re = endpointStepPattern('/pets', 'POST');
    expect(re.test('POST /pets with a body')).toBe(true);
    expect(re.test('GET /pets')).toBe(false);
  });

  it('allows a trailing query or fragment as a boundary', () => {
    const re = endpointStepPattern('/pets', 'GET');
    expect(re.test('GET /pets?limit=10')).toBe(true);
    expect(re.test('GET /pets#section')).toBe(true);
  });
});
