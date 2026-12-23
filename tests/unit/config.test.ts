import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db', JWT_SECRET: 'a'.repeat(32) };

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c.PORT).toBe(3000);
    expect(c.NODE_ENV).toBe('development');
  });
  it('rejects a short JWT secret with a readable message', () => {
    expect(() => loadConfig({ ...base, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });
  it('rejects a missing DATABASE_URL', () => {
    expect(() => loadConfig({ JWT_SECRET: base.JWT_SECRET })).toThrow(/DATABASE_URL/);
  });
});

it('rejects the previous example secret and wildcard proxy configuration', () => {
  expect(() =>
    loadConfig({ ...base, JWT_SECRET: 'change-me-to-a-long-random-string-of-32-plus-chars' }),
  ).toThrow(/JWT_SECRET/);
  expect(() => loadConfig({ ...base, TRUSTED_PROXIES: '*' })).toThrow(/TRUSTED_PROXIES/);
  expect(loadConfig(base).TRUSTED_PROXIES).toEqual([]);
  expect(loadConfig({ ...base, TRUSTED_PROXIES: '127.0.0.1, ::1' }).TRUSTED_PROXIES).toEqual([
    '127.0.0.1',
    '::1',
  ]);
});

it('requires a unit in the token lifetime', () => {
  expect(loadConfig({ ...base, JWT_EXPIRES_IN: '15m' }).JWT_EXPIRES_IN).toBe('15m');
  for (const value of ['3600', '0h', 'banana']) {
    expect(() => loadConfig({ ...base, JWT_EXPIRES_IN: value })).toThrow(/JWT_EXPIRES_IN/);
  }
});

it('requires an SMTP server in production', () => {
  const production = { ...base, NODE_ENV: 'production' };
  expect(loadConfig({ ...production, DEMO_MODE: 'true' }).DEMO_MODE).toBe(true);
  expect(() => loadConfig(production)).toThrow(/SMTP_URL/);
  expect(() => loadConfig({ ...production, SMTP_URL: 'https://mail.test' })).toThrow(/SMTP_URL/);
  expect(loadConfig({ ...production, SMTP_URL: 'smtp://localhost:1025' }).NODE_ENV).toBe(
    'production',
  );
});
