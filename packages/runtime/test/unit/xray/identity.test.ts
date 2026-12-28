import { describe, expect, it } from 'vitest';
import { templateUrl, identityKey } from '../../../src/xray/identity.js';

describe('templateUrl', () => {
  it('templates numeric path segments to {id}', () => {
    expect(templateUrl('https://api.test/users/12345/orders').urlTemplate).toBe(
      '/users/{id}/orders',
    );
  });

  it('templates uuid / ulid / objectid / long-hex segments to {id}', () => {
    const uuid = 'https://api.test/u/3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const ulid = 'https://api.test/u/01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const oid = 'https://api.test/u/507f1f77bcf86cd799439011';
    const hex = 'https://api.test/u/deadbeefdeadbeef';
    for (const url of [uuid, ulid, oid, hex]) {
      expect(templateUrl(url).urlTemplate).toBe('/u/{id}');
    }
  });

  it('templates long base64url segments to {token}', () => {
    expect(templateUrl('https://api.test/r/abcdefghijklmnopqrstuvwxyz012345').urlTemplate).toBe(
      '/r/{token}',
    );
  });

  it('sorts query keys and reduces volatile params to key-presence', () => {
    const out = templateUrl('https://api.test/s?b=2&timestamp=999&a=1&nonce=xyz');
    // a + b templated by value (numeric → {id}); nonce/timestamp volatile → key only; sorted.
    expect(out.urlTemplate).toBe('/s?a={id}&b={id}&nonce&timestamp');
  });

  it('honours extra user volatile params', () => {
    const out = templateUrl('https://api.test/s?tenant=acme&id=5', ['tenant']);
    expect(out.urlTemplate).toBe('/s?id={id}&tenant');
  });

  it('extracts the host', () => {
    expect(templateUrl('https://api.test:8080/x').host).toBe('api.test:8080');
  });

  it('passes through an unparseable URL untouched', () => {
    expect(templateUrl('not a url').urlTemplate).toBe('not a url');
  });
});

describe('identityKey', () => {
  it('joins method|host|template', () => {
    expect(identityKey('get', 'api.test', '/users/{id}')).toBe('GET|api.test|/users/{id}');
  });

  it('appends the graphql operation when present', () => {
    expect(identityKey('POST', 'api.test', '/graphql', 'GetCart')).toBe(
      'POST|api.test|/graphql|GetCart',
    );
  });
});
