import { describe, expect, it } from 'vitest';
import { canonicalJson, requestHash } from '../../src/lib/request-hash.js';

describe('canonicalJson', () => {
  it('sorts keys recursively so key order does not change the output', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      canonicalJson({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }),
    );
  });
  it('drops undefined properties like JSON.stringify does', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
  it('keeps array order significant', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});

describe('requestHash', () => {
  it('is stable for equal bodies and differs by scope or body', () => {
    const body = { professionalId: 'p', startsAt: '2030-01-01T10:00:00Z' };
    expect(requestHash('scope', body)).toBe(requestHash('scope', { ...body }));
    expect(requestHash('scope', body)).not.toBe(requestHash('other', body));
    expect(requestHash('scope', body)).not.toBe(requestHash('scope', { ...body, notes: 'x' }));
  });
});
