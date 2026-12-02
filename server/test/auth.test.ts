import { describe, expect, it } from 'vitest';
import { bearerToken, tokensMatch } from '../src/auth.js';

describe('bearerToken', () => {
  it('extracts the token case-insensitively and trims whitespace', () => {
    expect(bearerToken('Bearer synthetic-token')).toBe('synthetic-token');
    expect(bearerToken('  bearer \t synthetic-token  ')).toBe('synthetic-token');
  });

  it('rejects other schemes and empty credentials', () => {
    expect(bearerToken('')).toBeUndefined();
    expect(bearerToken('Bearer')).toBeUndefined();
    expect(bearerToken('Bearer    ')).toBeUndefined();
    expect(bearerToken('Basic synthetic-token')).toBeUndefined();
    expect(bearerToken('Bearersynthetic-token')).toBeUndefined();
  });

  it('parses long whitespace runs in linear time', () => {
    const header = `bearer ${' '.repeat(100_000)}x`;
    const started = performance.now();
    expect(bearerToken(header)).toBe('x');
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe('tokensMatch', () => {
  it('matches only identical tokens', () => {
    expect(tokensMatch('synthetic-token', 'synthetic-token')).toBe(true);
    expect(tokensMatch('synthetic-tokem', 'synthetic-token')).toBe(false);
    expect(tokensMatch('synthetic-token\0', 'synthetic-token')).toBe(false);
    expect(tokensMatch('synthetic', 'synthetic-token')).toBe(false);
    expect(tokensMatch('', '')).toBe(true);
  });
});
