import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { DEMO_PASSWORD, resetDemo } from '../../src/demo.js';
import { createMailer } from '../../src/lib/mailer.js';
import { bearer, closeTestApp, createTestApp, seedOrg, type TestContext } from '../helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  const base = await createTestApp();
  await base.app.close();
  const config = loadConfig({
    NODE_ENV: 'production',
    DEMO_MODE: 'true',
    DATABASE_URL: inject('databaseUrl'),
    JWT_SECRET: 'test-only'.padEnd(48, 'x'),
    LOG_LEVEL: 'silent',
  });
  ctx = {
    pool: base.pool,
    app: await buildApp({ config, pool: base.pool, mailer: createMailer(config) }),
  };
  await resetDemo(ctx.pool);
});
afterAll(async () => {
  await closeTestApp(ctx);
});

const post = (url: string, payload: object, headers = {}) =>
  ctx.app.inject({ method: 'POST', url, payload, headers });
const login = async (email: string) =>
  (await post('/v1/auth/login', { email, password: DEMO_PASSWORD })).json().accessToken as string;
const organizations = async (token: string) =>
  (await ctx.app.inject({ url: '/v1/auth/me', headers: bearer(token) })).json().organizations as {
    id: string;
    name: string;
  }[];

it('restores what visitors changed and keeps other data', async () => {
  const real = await createTestApp();
  const other = await seedOrg(real.app);
  const token = await login('admin@aurora.test');
  const [aurora] = await organizations(token);
  const created = await post(
    '/v1/organizations',
    { name: 'Visitor', slug: 'visitor', timezone: 'UTC' },
    bearer(token),
  );
  expect(created.statusCode).toBe(201);
  await ctx.app.inject({
    method: 'POST',
    url: `/v1/organizations/${aurora!.id}/services`,
    headers: bearer(token),
    payload: { name: 'Visitor service', durationMinutes: 30, priceCents: 1 },
  });
  await Promise.all([resetDemo(ctx.pool), resetDemo(ctx.pool)]);
  const names = await ctx.pool.query<{ name: string }>(
    'SELECT name FROM services UNION ALL SELECT name FROM organizations',
  );
  expect(names.rows.filter((row) => row.name.startsWith('Visitor'))).toEqual([]);
  expect((await organizations(await login('admin@aurora.test'))).map((o) => o.name)).toEqual([
    'Estudio Aurora',
  ]);
  const kept = await ctx.pool.query('SELECT 1 FROM organizations WHERE id = $1', [other.orgId]);
  expect(kept.rowCount).toBe(1);
  await closeTestApp(real);
});

it('shows future bookings, the demo accounts and no email', async () => {
  const token = await login('client@aurora.test');
  for (const { id } of await organizations(token)) {
    const list = await ctx.app.inject({
      url: `/v1/organizations/${id}/bookings`,
      headers: bearer(token),
    });
    expect(list.json().data).toHaveLength(1);
    expect(Date.parse(list.json().data[0].startsAt)).toBeGreaterThan(Date.now());
  }
  expect((await ctx.app.inject('/')).headers.location).toBe('/docs');
  expect((await ctx.app.inject('/docs/json')).json().info.description).toContain(
    'admin@aurora.test',
  );
  expect((await post('/v1/auth/register', { email: 'visitor@example.test' })).statusCode).toBe(503);
});
