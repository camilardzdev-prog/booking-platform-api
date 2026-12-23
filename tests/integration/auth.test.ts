import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bearer,
  closeTestApp,
  createTestApp,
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

  it('treats emails case-insensitively and rejects duplicates with 409', async () => {
    const email = `${unique('Dup')}@Example.test`;
    const payload = { email, password: 'long-enough-pass', name: 'X' };
    expect(
      (await ctx.app.inject({ method: 'POST', url: '/v1/auth/register', payload })).statusCode,
    ).toBe(201);
    const again = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { ...payload, email: email.toUpperCase() },
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('CONFLICT');
  });

  it('returns the uniform error shape for validation failures', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'not-an-email', password: 'short', name: '' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.requestId).toEqual(expect.any(String));
    expect(body.error.details.issues.length).toBeGreaterThanOrEqual(2);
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
