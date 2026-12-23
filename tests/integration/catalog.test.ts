import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  addMember,
  bearer,
  closeTestApp,
  createTestApp,
  futureWednesday,
  idemKey,
  seedOrg,
  type SeededOrg,
  type TestContext,
} from '../helpers.js';

let ctx: TestContext;
let org: SeededOrg;
beforeAll(async () => {
  ctx = await createTestApp();
  org = await seedOrg(ctx.app);
});
afterAll(async () => {
  await closeTestApp(ctx);
});

const patch = (path: string, payload: object, token = org.admin.token) =>
  ctx.app.inject({
    method: 'PATCH',
    url: `/v1/organizations/${org.orgId}/${path}`,
    headers: bearer(token),
    payload,
  });
const get = (path: string, token = org.admin.token) =>
  ctx.app.inject({ url: `/v1/organizations/${org.orgId}/${path}`, headers: bearer(token) });
const book = (startsAt: string, notes?: string) =>
  ctx.app.inject({
    method: 'POST',
    url: `/v1/organizations/${org.orgId}/bookings`,
    headers: { ...bearer(org.admin.token), 'idempotency-key': idemKey() },
    payload: { professionalId: org.professionalId, serviceId: org.serviceId, startsAt, notes },
  });

it.each(['professionals', 'services'] as const)('deactivates and reactivates %s', async (kind) => {
  const id = kind === 'services' ? org.serviceId : org.professionalId;
  const client = await addMember(ctx.app, org, 'client');
  expect((await patch(`${kind}/${id}`, { active: false }, client.token)).statusCode).toBe(403);
  expect((await patch(`${kind}/${id}`, { active: false })).json()).toMatchObject({
    id,
    active: false,
  });
  expect((await get(kind)).json().data).toEqual([]);
  expect((await get(`${kind}?includeInactive=true`)).json().data).toHaveLength(1);
  expect((await get(`${kind}?includeInactive=true`, client.token)).statusCode).toBe(403);
  expect((await book(`${futureWednesday(2)}T10:00:00-03:00`)).statusCode).toBe(404);
  expect((await patch(`${kind}/${id}`, { active: true })).json().active).toBe(true);
});

it('updates only the given service fields and requires at least one', async () => {
  const updated = await patch(`services/${org.serviceId}`, { priceCents: 0 });
  expect(updated.json()).toMatchObject({ name: 'Haircut', durationMinutes: 60, priceCents: 0 });
  expect((await patch(`services/${org.serviceId}`, {})).statusCode).toBe(400);
});

it('hides catalog entries of another organization', async () => {
  const other = await seedOrg(ctx.app);
  expect((await patch(`services/${other.serviceId}`, { active: false })).statusCode).toBe(404);
  expect((await patch(`professionals/${other.professionalId}`, { active: false })).statusCode).toBe(
    404,
  );
});

it('answers 400 to dates and text that PostgreSQL cannot store', async () => {
  const day = futureWednesday(3);
  const responses = await Promise.all([
    book('0000-01-01T00:00:00Z'),
    book(`${day}T12:00:00+23:59`),
    book(`${day}T12:00:00-03:00`, 'a\0b'),
    get('bookings?from=0000-01-01T00:00:00Z'),
    get(
      `availability?professionalId=${org.professionalId}&serviceId=${org.serviceId}&date=0000-01-01`,
    ),
  ]);
  expect(responses.map((response) => response.statusCode)).toEqual([400, 400, 400, 400, 400]);
});
