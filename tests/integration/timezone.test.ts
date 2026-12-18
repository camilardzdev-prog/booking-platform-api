import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, closeTestApp, createTestApp, idemKey, seedOrg, type SeededOrg, type TestContext } from '../helpers.js';

// US daylight saving time starts on Sunday 2030-03-10. Opening hours stay 09:00 local,
// so the UTC instant of "09:00" moves from 14:00Z (EST, -05) to 13:00Z (EDT, -04).
let ctx: TestContext;
let org: SeededOrg;
beforeAll(async () => {
  ctx = await createTestApp();
  org = await seedOrg(ctx.app, 'America/New_York');
});
afterAll(async () => { await closeTestApp(ctx); });

const book = (startsAt: string) => ctx.app.inject({
  method: 'POST', url: `/v1/organizations/${org.orgId}/bookings`,
  headers: { ...bearer(org.admin.token), 'idempotency-key': idemKey() },
  payload: { professionalId: org.professionalId, serviceId: org.serviceId, startsAt },
});

describe('organization timezone and DST', () => {
  it('before DST (EST): 09:00 local is 14:00Z; 13:00Z is outside hours', async () => {
    expect((await book('2030-03-08T13:00:00Z')).statusCode).toBe(422);
    expect((await book('2030-03-08T14:00:00Z')).statusCode).toBe(201);
  });

  it('after DST (EDT): 09:00 local is 13:00Z', async () => {
    expect((await book('2030-03-11T12:00:00Z')).statusCode).toBe(422);
    expect((await book('2030-03-11T13:00:00Z')).statusCode).toBe(201);
  });

  it('availability follows the shift', async () => {
    const slots = async (date: string) => (await ctx.app.inject({
      method: 'GET', headers: bearer(org.admin.token),
      url: `/v1/organizations/${org.orgId}/availability?professionalId=${org.professionalId}&serviceId=${org.serviceId}&date=${date}&stepMinutes=60`,
    })).json().slots as { startsAt: string }[];
    expect((await slots('2030-03-06'))[0]!.startsAt).toBe('2030-03-06T14:00:00Z');
    expect((await slots('2030-03-13'))[0]!.startsAt).toBe('2030-03-13T13:00:00Z');
  });

  it('rejects an unknown timezone when creating an organization', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/v1/organizations', headers: bearer(org.admin.token), payload: { name: 'Bad', slug: 'bad-tz', timezone: 'Mars/Olympus' } });
    expect(res.statusCode).toBe(422);
  });
});
