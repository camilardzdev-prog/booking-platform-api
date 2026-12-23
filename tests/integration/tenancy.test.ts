import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
  bearer,
  closeTestApp,
  createTestApp,
  futureWednesday,
  idemKey,
  registerAndLogin,
  seedOrg,
  type SeededOrg,
  type TestContext,
} from '../helpers.js';

let ctx: TestContext;
let orgA: SeededOrg;
let orgB: SeededOrg;
beforeAll(async () => {
  ctx = await createTestApp();
  orgA = await seedOrg(ctx.app);
  orgB = await seedOrg(ctx.app);
});
afterAll(async () => {
  await closeTestApp(ctx);
});

describe('tenant isolation', () => {
  it('hides another organization behind 404 (no existence leak)', async () => {
    const h = bearer(orgB.admin.token);
    for (const url of [
      `/v1/organizations/${orgA.orgId}`,
      `/v1/organizations/${orgA.orgId}/members`,
      `/v1/organizations/${orgA.orgId}/services`,
      `/v1/organizations/${orgA.orgId}/bookings`,
    ]) {
      const res = await ctx.app.inject({ method: 'GET', url, headers: h });
      expect(res.statusCode, url).toBe(404);
    }
    const write = await ctx.app.inject({
      method: 'POST',
      url: `/v1/organizations/${orgA.orgId}/professionals`,
      headers: h,
      payload: { name: 'Intruder' },
    });
    expect(write.statusCode).toBe(404);
  });

  it('rejects using a service or professional of org B inside org A', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/v1/organizations/${orgA.orgId}/bookings`,
      headers: { ...bearer(orgA.admin.token), 'idempotency-key': idemKey() },
      payload: {
        professionalId: orgA.professionalId,
        serviceId: orgB.serviceId,
        startsAt: `${futureWednesday()}T10:00:00-03:00`,
      },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.message).toBe('Service not found');
  });

  it('also enforces org consistency in the schema (composite foreign keys)', async () => {
    const insert = ctx.pool.query(
      `INSERT INTO bookings (organization_id, professional_id, service_id, client_id, starts_at, ends_at)
       VALUES ($1, $2, $3, $4, now() + interval '30 days', now() + interval '30 days 1 hour')`,
      [orgA.orgId, orgA.professionalId, orgB.serviceId, orgA.admin.id],
    );
    await expect(insert).rejects.toMatchObject({ code: '23503' });
  });

  it('enforces roles inside an organization', async () => {
    const client = await addMember(ctx.app, orgA, 'client');
    const staff = await addMember(ctx.app, orgA, 'staff');
    const asClient = await ctx.app.inject({
      method: 'POST',
      url: `/v1/organizations/${orgA.orgId}/services`,
      headers: bearer(client.token),
      payload: { name: 'Free', durationMinutes: 30, priceCents: 0 },
    });
    expect(asClient.statusCode).toBe(403);
    const asStaff = await ctx.app.inject({
      method: 'GET',
      url: `/v1/organizations/${orgA.orgId}/members`,
      headers: bearer(staff.token),
    });
    expect(asStaff.statusCode).toBe(200);
    expect(asStaff.json().data.map((m: { role: string }) => m.role)).toEqual(['client']);
    const canRead = await ctx.app.inject({
      method: 'GET',
      url: `/v1/organizations/${orgA.orgId}/services`,
      headers: bearer(client.token),
    });
    expect(canRead.statusCode).toBe(200);
  });

  it('applies role changes immediately (roles come from the DB, not the token)', async () => {
    const user = await addMember(ctx.app, orgA, 'admin');
    const before = await ctx.app.inject({
      method: 'GET',
      url: `/v1/organizations/${orgA.orgId}/members`,
      headers: bearer(user.token),
    });
    expect(before.statusCode).toBe(200);
    await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/organizations/${orgA.orgId}/members/${user.id}`,
      headers: bearer(orgA.admin.token),
      payload: { role: 'client' },
    });
    const after = await ctx.app.inject({
      method: 'GET',
      url: `/v1/organizations/${orgA.orgId}/members`,
      headers: bearer(user.token),
    });
    expect(after.statusCode).toBe(403);
  });

  it('does not let a client book on behalf of someone else', async () => {
    const client = await addMember(ctx.app, orgA, 'client');
    const other = await registerAndLogin(ctx.app);
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/v1/organizations/${orgA.orgId}/bookings`,
      headers: { ...bearer(client.token), 'idempotency-key': idemKey() },
      payload: {
        professionalId: orgA.professionalId,
        serviceId: orgA.serviceId,
        startsAt: `${futureWednesday(3)}T11:00:00-03:00`,
        clientId: other.id,
      },
    });
    expect(res.statusCode).toBe(403);
  });

  it('rejects malformed ids with 400 instead of a database error', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/v1/organizations/not-a-uuid',
      headers: bearer(orgA.admin.token),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});

it('keeps an administrator when two admins demote each other concurrently', async () => {
  const org = await seedOrg(ctx.app);
  const second = await addMember(ctx.app, org, 'admin');
  const demote = (token: string, userId: string) =>
    ctx.app.inject({
      method: 'PATCH',
      url: `/v1/organizations/${org.orgId}/members/${userId}`,
      headers: bearer(token),
      payload: { role: 'client' },
    });
  const results = await Promise.all([
    demote(org.admin.token, second.id),
    demote(second.token, org.admin.id),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 403]);
  const admins = await ctx.pool.query(
    "SELECT user_id FROM memberships WHERE organization_id = $1 AND role = 'admin'",
    [org.orgId],
  );
  expect(admins.rowCount).toBe(1);
});
