import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { inject } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool, type Pool } from '../src/lib/db.js';
import type { Mail, Mailer } from '../src/lib/mailer.js';

export const outbox: Mail[] = [];
export const mailer: Mailer = { send: async (mail) => void outbox.push(mail) };
export const mailsTo = (email: string) => outbox.filter((mail) => mail.to === email);
export const codeFor = (email: string) =>
  mailsTo(email)
    .at(-1)
    ?.text.match(/code: (\S+)/)?.[1] ?? '';

export interface TestContext {
  app: FastifyInstance;
  pool: Pool;
}

export async function createTestApp(): Promise<TestContext> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('databaseUrl'),
    JWT_SECRET: 'test-secret-'.padEnd(48, 'x'),
    LOG_LEVEL: 'silent',
    RATE_LIMIT_MAX: '10000',
    AUTH_RATE_LIMIT_MAX: '10000',
  });
  const pool = createPool(config.DATABASE_URL, { max: 20 });
  const app = await buildApp({ config, pool, mailer });
  await app.ready();
  return { app, pool };
}

export async function closeTestApp({ app, pool }: TestContext) {
  await app.close();
  await pool.end();
}

export const unique = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;
export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export async function registerAndLogin(app: FastifyInstance, name = 'Test User') {
  const email = `${unique('user')}@example.test`;
  const password = 'correct-horse-battery';
  const reg = await app.inject({
    method: 'POST',
    url: '/v1/auth/register',
    payload: { email },
  });
  if (reg.statusCode !== 202) throw new Error(`register failed: ${reg.body}`);
  const created = await app.inject({
    method: 'POST',
    url: '/v1/auth/register/complete',
    payload: { token: codeFor(email), name, password },
  });
  if (created.statusCode !== 201) throw new Error(`register failed: ${created.body}`);
  const login = await app.inject({
    method: 'POST',
    url: '/v1/auth/login',
    payload: { email, password },
  });
  return { id: created.json().id as string, email, token: login.json().accessToken as string };
}

export interface SeededOrg {
  orgId: string;
  admin: { id: string; email: string; token: string };
  professionalId: string;
  serviceId: string;
  timezone: string;
}

/** Org with one professional working Mon–Sat 09:00–18:00 local time and a 60-minute service. */
export async function seedOrg(
  app: FastifyInstance,
  timezone = 'America/Argentina/Buenos_Aires',
): Promise<SeededOrg> {
  const admin = await registerAndLogin(app, 'Admin');
  const org = await app.inject({
    method: 'POST',
    url: '/v1/organizations',
    headers: bearer(admin.token),
    payload: { name: 'Test Studio', slug: unique('studio'), timezone },
  });
  if (org.statusCode !== 201) throw new Error(`org failed: ${org.body}`);
  const orgId = org.json().id as string;
  const pro = await app.inject({
    method: 'POST',
    url: `/v1/organizations/${orgId}/professionals`,
    headers: bearer(admin.token),
    payload: { name: 'Ana' },
  });
  const professionalId = pro.json().id as string;
  const blocks = [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start: '09:00', end: '18:00' }));
  const hours = await app.inject({
    method: 'PUT',
    url: `/v1/organizations/${orgId}/professionals/${professionalId}/working-hours`,
    headers: bearer(admin.token),
    payload: { blocks },
  });
  if (hours.statusCode !== 200) throw new Error(`hours failed: ${hours.body}`);
  const svc = await app.inject({
    method: 'POST',
    url: `/v1/organizations/${orgId}/services`,
    headers: bearer(admin.token),
    payload: { name: 'Haircut', durationMinutes: 60, priceCents: 1500000 },
  });
  return { orgId, admin, professionalId, serviceId: svc.json().id as string, timezone };
}

export function invite(
  app: FastifyInstance,
  org: SeededOrg,
  email: string,
  role: 'admin' | 'staff' | 'client',
) {
  return app.inject({
    method: 'POST',
    url: `/v1/organizations/${org.orgId}/invitations`,
    headers: bearer(org.admin.token),
    payload: { email, role },
  });
}

export async function addMember(
  app: FastifyInstance,
  org: SeededOrg,
  role: 'admin' | 'staff' | 'client',
) {
  const user = await registerAndLogin(app, role);
  await invite(app, org, user.email, role);
  const res = await app.inject({
    method: 'POST',
    url: '/v1/invitations/accept',
    headers: bearer(user.token),
    payload: { token: codeFor(user.email) },
  });
  if (res.statusCode !== 200) throw new Error(`add member failed: ${res.body}`);
  return user;
}

/** A Wednesday at least 7 days ahead, as YYYY-MM-DD. */
export function futureWednesday(weeksAhead = 1): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 7 * weeksAhead);
  while (d.getUTCDay() !== 3) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export const idemKey = () => `test-${randomUUID()}`;
