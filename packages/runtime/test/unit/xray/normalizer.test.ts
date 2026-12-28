import { describe, expect, it } from 'vitest';
import {
  canonicalizeBody,
  detectGraphql,
  normalizeRequest,
  parseRedactionRules,
  redactJson,
} from '../../../src/xray/normalizer.js';

// Normalizer golden tests — the Phase-2 release gate. Noisy diffs kill adoption,
// so every canonicalization rule is pinned here.

describe('canonicalizeBody — JSON', () => {
  it('sorts keys so key order does not change the hash', () => {
    const a = canonicalizeBody('{"b":1,"a":2}', 'application/json', []);
    const b = canonicalizeBody('{"a":2,"b":1}', 'application/json', []);
    expect(a.hash).toBe(b.hash);
    expect(a.isJson).toBe(true);
  });

  it('replaces volatile leaf values with typed placeholders (timestamp drift = same hash)', () => {
    const r1 = canonicalizeBody(
      '{"id":"a","ts":"2026-06-14T10:00:00.000Z"}',
      'application/json',
      [],
    );
    const r2 = canonicalizeBody(
      '{"id":"a","ts":"2025-01-01T00:00:00.000Z"}',
      'application/json',
      [],
    );
    expect(r1.hash).toBe(r2.hash); // both timestamps → <iso-date>
  });

  it('templates uuid / jwt / epoch values', () => {
    const canon = (body: string): string =>
      canonicalizeBody(body, 'application/json', []).canonical.toString('utf-8');
    expect(canon('{"x":"3f2504e0-4f89-41d3-9a0c-0305e82c3301"}')).toContain('<uuid>');
    expect(canon('{"x":"aaaa.bbbb.cccccccccccccccccccccccccccccc"}')).toContain('<jwt>');
    expect(canon('{"x":"1718360400000"}')).toContain('<epoch-ms>');
  });

  it('computes a shape signature that ignores values but catches type changes', () => {
    const a = canonicalizeBody('{"n":1,"s":"x"}', 'application/json', []);
    const b = canonicalizeBody('{"n":2,"s":"y"}', 'application/json', []);
    const typeChanged = canonicalizeBody('{"n":"1","s":"x"}', 'application/json', []);
    expect(a.shapeHash).toBe(b.shapeHash); // same shape, different values
    expect(a.shapeHash).not.toBe(typeChanged.shapeHash); // number → string
  });

  it('hashes non-JSON text opaquely with a fixed shape', () => {
    const r = canonicalizeBody('plain text body', 'text/plain', []);
    expect(r.isJson).toBe(false);
    const r2 = canonicalizeBody('different text', 'text/plain', []);
    expect(r.hash).not.toBe(r2.hash);
    expect(r.shapeHash).toBe(r2.shapeHash); // both 'text' shape
  });
});

describe('redactJson — secrets never reach the hash or canonical bytes', () => {
  it('redacts an anchored JSONPath ($.password) before hashing', () => {
    const rules = parseRedactionRules(['$.password']);
    const out = redactJson({ user: 'a', password: 'hunter2' }, rules) as Record<string, unknown>;
    expect(out.password).toBe('<redacted>');
    expect(out.user).toBe('a');
  });

  it('redacts a recursive field ($..creditCard) at any depth', () => {
    const rules = parseRedactionRules(['$..creditCard']);
    const out = redactJson(
      { a: { creditCard: '4111111111111111' }, list: [{ creditCard: 'x' }] },
      rules,
    ) as { a: { creditCard: string }; list: Array<{ creditCard: string }> };
    expect(out.a.creditCard).toBe('<redacted>');
    expect(out.list[0]!.creditCard).toBe('<redacted>');
  });

  it('the redacted secret never appears in the canonical bytes or hash', () => {
    const rules = parseRedactionRules(['$.password']);
    const out = canonicalizeBody('{"password":"hunter2","ok":true}', 'application/json', rules);
    const canonStr = out.canonical.toString('utf-8');
    expect(canonStr).not.toContain('hunter2');
    expect(canonStr).toContain('<redacted>');
    // A body that differs ONLY in the redacted field hashes identically.
    const other = canonicalizeBody('{"password":"different","ok":true}', 'application/json', rules);
    expect(out.hash).toBe(other.hash);
  });
});

describe('detectGraphql', () => {
  it('detects a GraphQL POST and keys identity on operationName + query', () => {
    const body = JSON.stringify({
      operationName: 'GetCart',
      query: 'query GetCart { cart { id } }',
      variables: {},
    });
    const gql = detectGraphql('https://api.test/graphql', body);
    expect(gql).not.toBeNull();
    expect(gql!.operationName).toBe('GetCart');
    expect(gql!.queryHash).toHaveLength(16);
  });

  it('extracts the operation name from the query when operationName is absent', () => {
    const body = JSON.stringify({ query: 'mutation AddItem { addItem { id } }' });
    expect(detectGraphql('https://api.test/graphql', body)!.operationName).toBe('AddItem');
  });

  it('is null for a non-GraphQL JSON POST', () => {
    expect(detectGraphql('https://api.test/cart', '{"qty":1}')).toBeNull();
  });

  it('whitespace-only query differences do not change the query hash', () => {
    const a = detectGraphql('https://api.test/graphql', JSON.stringify({ query: 'query Q { a }' }));
    const b = detectGraphql(
      'https://api.test/graphql',
      JSON.stringify({ query: 'query Q {   a   }' }),
    );
    expect(a!.queryHash).toBe(b!.queryHash);
  });
});

describe('normalizeRequest — end to end', () => {
  it('produces a GraphQL identity that ignores the (constant) URL', () => {
    const body = JSON.stringify({
      operationName: 'GetCart',
      query: 'query GetCart { cart { id } }',
    });
    const norm = normalizeRequest({
      method: 'POST',
      url: 'https://api.test/graphql',
      mime: 'application/json',
      reqBody: body,
      respBody: '{"data":{"cart":{"id":"1"}}}',
      volatileParams: [],
      redactionRules: [],
    });
    expect(norm.identityKey).toContain('GetCart');
    expect(norm.gqlOperation).toBe('GetCart');
    expect(norm.respHash).not.toBeNull();
    expect(norm.shapeHash).not.toBeNull();
  });

  it('two requests differing only in a volatile id share an identity key', () => {
    const a = normalizeRequest({
      method: 'GET',
      url: 'https://api.test/users/123/cart',
      mime: null,
      reqBody: null,
      respBody: null,
      volatileParams: [],
      redactionRules: [],
    });
    const b = normalizeRequest({
      method: 'GET',
      url: 'https://api.test/users/999/cart',
      mime: null,
      reqBody: null,
      respBody: null,
      volatileParams: [],
      redactionRules: [],
    });
    expect(a.identityKey).toBe(b.identityKey);
    expect(a.urlTemplate).toBe('/users/{id}/cart');
  });
});
