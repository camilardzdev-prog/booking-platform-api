import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import {
  bearer,
  closeTestApp,
  createTestApp,
  codeFor,
  mailer,
  mailsTo,
  registerAndLogin,
  unique,
  type TestContext,
} from '../helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => {
  await closeTestApp(ctx);
});

const register = (email: string) =>
  ctx.app.inject({ method: 'POST', url: '/v1/auth/register', payload: { email } });
const complete = (token: string) =>
  ctx.app.inject({
    method: 'POST',
    url: '/v1/auth/register/complete',
    payload: { token, name: 'New User', password: 'long-enough-pass' },
  });

describe('auth', () => {
  it('registers, logs in and returns the current user', async () => {
    const u = await registerAndLogin(ctx.app, 'Lucía');
    const me = await ctx.app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: bearer(u.token),
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ id: u.id, email: u.email, name: 'Lucía', organizations: [] });
  });

  it('stores an Argon2id hash, never the password', async () => {
    const u = await registerAndLogin(ctx.app);
    const { rows } = await ctx.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [u.id],
    );
    expect(rows[0]!.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });

  it('answers the same for new and registered emails, ignoring case', async () => {
    const user = await registerAndLogin(ctx.app);
    await ctx.pool.query('DELETE FROM registrations');
    const known = await register(user.email.toUpperCase());
    const unknown = await register(`${unique('new')}@example.test`);
    expect([known.statusCode, unknown.statusCode]).toEqual([202, 202]);
    expect(known.json()).toEqual(unknown.json());
    expect(mailsTo(user.email).at(-1)?.subject).toBe('You already have an account');
    expect(codeFor(user.email)).toBe('');
  });

  it('requires the emailed code, which works once and expires', async () => {
    const email = `${unique('code')}@example.test`;
    await register(email);
    expect((await complete('wrong-code')).statusCode).toBe(404);
    await ctx.pool.query("UPDATE registrations SET expires_at = now() - interval '1 second'");
    expect((await complete(codeFor(email))).statusCode).toBe(404);
    await ctx.pool.query("UPDATE registrations SET expires_at = now() + interval '1 minute'");
    expect((await complete(codeFor(email))).json()).toMatchObject({ email });
    expect((await complete(codeFor(email))).statusCode).toBe(404);
  });

  it('sends at most one email per minute to the same address', async () => {
    const email = `${unique('repeat')}@example.test`;
    await register(email);
    const code = codeFor(email);
    expect((await register(email)).statusCode).toBe(202);
    expect(mailsTo(email)).toHaveLength(1);
    expect((await complete(code)).statusCode).toBe(201);
  });

  it('allows an immediate retry when the email cannot be sent', async () => {
    const email = `${unique('retry')}@example.test`;
    vi.spyOn(mailer, 'send').mockRejectedValueOnce(new Error('offline'));
    expect((await register(email)).statusCode).toBe(500);
    expect((await register(email)).statusCode).toBe(202);
    expect(mailsTo(email)).toHaveLength(1);
  });

  it('returns the uniform error shape for validation failures', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/register/complete',
      payload: { token: '', password: 'short', name: 'a\0' },
    });
    expect(res.statusCode).toBe(400);
    const { error } = res.json();
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.requestId).toEqual(expect.any(String));
    expect(error.details.issues).toHaveLength(3);
  });

  it('limits login attempts per client address', async () => {
    const config = loadConfig({
      DATABASE_URL: inject('databaseUrl'),
      JWT_SECRET: 'test-only'.padEnd(48, 'x'),
      LOG_LEVEL: 'silent',
      AUTH_RATE_LIMIT_MAX: '2',
    });
    const app = await buildApp({ config, pool: ctx.pool, mailer });
    const attempt = (forwarded: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        headers: { 'x-forwarded-for': forwarded },
        payload: { email: 'nobody@example.test', password: 'wrong' },
      });
    const statuses = [];
    for (const ip of ['10.0.0.1', '10.0.0.2', '10.0.0.3'])
      statuses.push((await attempt(ip)).statusCode);
    expect(statuses).toEqual([401, 401, 429]);
    await app.close();
  });

  it('gives the same 401 for unknown email and wrong password', async () => {
    const u = await registerAndLogin(ctx.app);
    const wrong = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: u.email, password: 'wrong-password!' },
    });
    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'nobody@example.test', password: 'wrong-password!' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json().error.message).toBe(unknown.json().error.message);
  });

  it('rejects missing and tampered tokens', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/v1/auth/me' })).statusCode).toBe(401);
    const u = await registerAndLogin(ctx.app);
    const tampered = `${u.token.slice(0, -4)}AAAA`;
    expect(
      (await ctx.app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer(tampered) }))
        .statusCode,
    ).toBe(401);
  });

  it('serves health probes and the OpenAPI document', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/health/ready' })).json()).toEqual({
      status: 'ok',
    });
    const spec = await ctx.app.inject({ method: 'GET', url: '/docs/json' });
    expect(spec.statusCode).toBe(200);
    expect(Object.keys(spec.json().paths)).toContain('/v1/organizations/{orgId}/bookings');
  });
});
