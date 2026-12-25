import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  org = await seedOrg(ctx.app); // America/Argentina/Buenos_Aires (UTC-3), Mon–Sat 09:00–18:00, 60-min service
});
afterAll(async () => {
  await closeTestApp(ctx);
});

function book(
  token: string,
  startsAt: string,
  key = idemKey(),
  extra: Record<string, unknown> = {},
) {
  return ctx.app.inject({
    method: 'POST',
    url: `/v1/organizations/${org.orgId}/bookings`,
    headers: { ...bearer(token), 'idempotency-key': key },
    payload: { professionalId: org.professionalId, serviceId: org.serviceId, startsAt, ...extra },
  });
}

describe('creating bookings', () => {
  it('creates a booking, stores UTC and computes the end from the service duration', async () => {
    const res = await book(org.admin.token, `${futureWednesday(1)}T10:00:00-03:00`);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      startsAt: `${futureWednesday(1)}T13:00:00Z`,
      endsAt: `${futureWednesday(1)}T14:00:00Z`,
      status: 'confirmed',
      clientId: org.admin.id,
    });
  });

  it('rejects an overlapping booking with 409 SLOT_UNAVAILABLE but allows back-to-back', async () => {
    const day = futureWednesday(2);
    expect((await book(org.admin.token, `${day}T10:00:00-03:00`)).statusCode).toBe(201);
    const overlap = await book(org.admin.token, `${day}T10:30:00-03:00`);
    expect(overlap.statusCode).toBe(409);
    expect(overlap.json().error.code).toBe('SLOT_UNAVAILABLE');
    // [10:00, 11:00) and [11:00, 12:00) touch but do not overlap.
    expect((await book(org.admin.token, `${day}T11:00:00-03:00`)).statusCode).toBe(201);
    expect((await book(org.admin.token, `${day}T09:00:00-03:00`)).statusCode).toBe(201);
  });

  it('lets exactly one of many concurrent requests take the same slot', async () => {
    const startsAt = `${futureWednesday(3)}T15:00:00-03:00`;
    const clients = await Promise.all(
      Array.from({ length: 10 }, () => addMember(ctx.app, org, 'client')),
    );
    const results = await Promise.all(clients.map((c) => book(c.token, startsAt)));
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(9);
    const { rows } = await ctx.pool.query(
      "SELECT count(*)::int AS n FROM bookings WHERE professional_id = $1 AND starts_at = $2::timestamptz AND status = 'confirmed'",
      [org.professionalId, startsAt],
    );
    expect(rows[0].n).toBe(1);
  });

  it('makes bookings of the same professional take turns, so they cannot deadlock', async () => {
    const startsAt = `${futureWednesday(3)}T11:00:00-03:00`;
    const holder = await ctx.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM professionals WHERE id = $1 FOR NO KEY UPDATE', [
        org.professionalId,
      ]);
      const responses = Promise.all([
        book(org.admin.token, startsAt),
        book(org.admin.token, startsAt),
      ]);
      await vi.waitFor(async () => {
        const { rows } = await ctx.pool.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND query LIKE '%FROM professionals%'`,
        );
        expect(rows).toHaveLength(2);
      });
      await holder.query('COMMIT');
      expect((await responses).map((res) => res.statusCode).sort()).toEqual([201, 409]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('enforces working hours in the organization timezone, including exact boundaries', async () => {
    const day = futureWednesday(4);
    expect((await book(org.admin.token, `${day}T17:00:00-03:00`)).statusCode).toBe(201); // ends exactly at 18:00
    const late = await book(org.admin.token, `${day}T17:30:00-03:00`); // would end 18:30
    expect(late.statusCode).toBe(422);
    expect(late.json().error.code).toBe('OUTSIDE_WORKING_HOURS');
    expect((await book(org.admin.token, `${day}T08:30:00-03:00`)).statusCode).toBe(422); // before opening
    // 12:00Z is 09:00 local: the same instant expressed in UTC is accepted.
    expect((await book(org.admin.token, `${day}T12:00:00Z`)).statusCode).toBe(201);
  });

  it('rejects Sundays (no working hours) and past instants', async () => {
    const wed = futureWednesday(5);
    const sunday = new Date(`${wed}T12:00:00Z`);
    sunday.setUTCDate(sunday.getUTCDate() + 4);
    const sun = sunday.toISOString().slice(0, 10);
    expect((await book(org.admin.token, `${sun}T10:00:00-03:00`)).json().error.code).toBe(
      'OUTSIDE_WORKING_HOURS',
    );
    const past = await book(org.admin.token, '2020-01-01T10:00:00-03:00');
    expect(past.statusCode).toBe(422);
    expect(past.json().error.message).toMatch(/future/);
  });

  it('validates the body and requires an Idempotency-Key', async () => {
    const noKey = await ctx.app.inject({
      method: 'POST',
      url: `/v1/organizations/${org.orgId}/bookings`,
      headers: bearer(org.admin.token),
      payload: {
        professionalId: org.professionalId,
        serviceId: org.serviceId,
        startsAt: `${futureWednesday(6)}T10:00:00-03:00`,
      },
    });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const noOffset = await book(org.admin.token, `${futureWednesday(6)}T10:00:00`);
    expect(noOffset.statusCode).toBe(400);
  });
});

describe('idempotency', () => {
  it('replays the original response for a retried request', async () => {
    const key = idemKey();
    const startsAt = `${futureWednesday(7)}T10:00:00-03:00`;
    const first = await book(org.admin.token, startsAt, key);
    const retry = await book(org.admin.token, startsAt, key);
    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(retry.json().id).toBe(first.json().id);
    expect(retry.headers['idempotent-replayed']).toBe('true');
  });

  it('handles concurrent retries with the same key as a single booking', async () => {
    const key = idemKey();
    const startsAt = `${futureWednesday(7)}T14:00:00-03:00`;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => book(org.admin.token, startsAt, key)),
    );
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
  });

  it('rejects reusing a key with a different body', async () => {
    const key = idemKey();
    expect(
      (await book(org.admin.token, `${futureWednesday(8)}T10:00:00-03:00`, key)).statusCode,
    ).toBe(201);
    const reuse = await book(org.admin.token, `${futureWednesday(8)}T12:00:00-03:00`, key);
    expect(reuse.statusCode).toBe(422);
    expect(reuse.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('does not burn the key when the first attempt fails', async () => {
    const day = futureWednesday(9);
    expect((await book(org.admin.token, `${day}T10:00:00-03:00`)).statusCode).toBe(201);
    const key = idemKey();
    expect((await book(org.admin.token, `${day}T10:00:00-03:00`, key)).statusCode).toBe(409);
    // Slot is freed; the same key + same body is retried and now succeeds.
    const list = await ctx.app.inject({
      method: 'GET',
      url: `/v1/organizations/${org.orgId}/bookings?from=${day}T00:00:00-03:00&to=${day}T23:59:00-03:00`,
      headers: bearer(org.admin.token),
    });
    const id = list.json().data[0].id;
    await ctx.app.inject({
      method: 'POST',
      url: `/v1/organizations/${org.orgId}/bookings/${id}/cancel`,
      headers: bearer(org.admin.token),
    });
    expect((await book(org.admin.token, `${day}T10:00:00-03:00`, key)).statusCode).toBe(201);
  });
});

describe('listing, cancelling and availability', () => {
  it('shows clients only their own bookings and paginates', async () => {
    const day = futureWednesday(10);
    const c1 = await addMember(ctx.app, org, 'client');
    const c2 = await addMember(ctx.app, org, 'client');
    await book(c1.token, `${day}T09:00:00-03:00`);
    await book(c1.token, `${day}T10:00:00-03:00`);
    await book(c2.token, `${day}T11:00:00-03:00`);
    const range = `from=${day}T00:00:00-03:00&to=${day}T23:59:00-03:00`;
    const mine = await ctx.app.inject({
      method: 'GET',
      url: `/v1/organizations/${org.orgId}/bookings?${range}`,
      headers: bearer(c1.token),
    });
    expect(mine.json().meta.total).toBe(2);
    expect(mine.json().data.every((b: { clientId: string }) => b.clientId === c1.id)).toBe(true);
    const page2 = await ctx.app.inject({
      method: 'GET',
      url: `/v1/organizations/${org.orgId}/bookings?${range}&pageSize=2&page=2`,
      headers: bearer(org.admin.token),
    });
    expect(page2.json().meta).toEqual({ page: 2, pageSize: 2, total: 3 });
    expect(page2.json().data).toHaveLength(1);
  });

  it("lets a client cancel their own booking but not someone else's", async () => {
    const day = futureWednesday(11);
    const owner = await addMember(ctx.app, org, 'client');
    const other = await addMember(ctx.app, org, 'client');
    const id = (await book(owner.token, `${day}T10:00:00-03:00`)).json().id;
    const url = `/v1/organizations/${org.orgId}/bookings/${id}/cancel`;
    expect(
      (await ctx.app.inject({ method: 'POST', url, headers: bearer(other.token) })).statusCode,
    ).toBe(404);
    const ok = await ctx.app.inject({ method: 'POST', url, headers: bearer(owner.token) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('cancelled');
    expect(
      (await ctx.app.inject({ method: 'POST', url, headers: bearer(owner.token) })).statusCode,
    ).toBe(409);
    // A cancelled booking no longer blocks the slot.
    expect((await book(other.token, `${day}T10:00:00-03:00`)).statusCode).toBe(201);
  });

  it('lists free slots in UTC and excludes booked ones', async () => {
    const day = futureWednesday(12);
    await book(org.admin.token, `${day}T10:00:00-03:00`);
    const res = await ctx.app.inject({
      method: 'GET',
      headers: bearer(org.admin.token),
      url: `/v1/organizations/${org.orgId}/availability?professionalId=${org.professionalId}&serviceId=${org.serviceId}&date=${day}&stepMinutes=60`,
    });
    expect(res.statusCode).toBe(200);
    const starts = res.json().slots.map((s: { startsAt: string }) => s.startsAt.slice(11, 16));
    // Local 09..17 => UTC 12..20, minus the 10:00 local (13:00Z) booking.
    expect(starts).toEqual([
      '12:00',
      '14:00',
      '15:00',
      '16:00',
      '17:00',
      '18:00',
      '19:00',
      '20:00',
    ]);
    expect(res.json().timezone).toBe('America/Argentina/Buenos_Aires');
  });
});

it('checks current permissions before replaying a booking for another client', async () => {
  const staff = await addMember(ctx.app, org, 'staff');
  const client = await addMember(ctx.app, org, 'client');
  const key = idemKey();
  const retry = () =>
    book(staff.token, futureWednesday(50) + 'T11:00:00-03:00', key, { clientId: client.id });
  expect((await retry()).statusCode).toBe(201);

  const change = await ctx.app.inject({
    method: 'PATCH',
    url: `/v1/organizations/${org.orgId}/members/${staff.id}`,
    headers: bearer(org.admin.token),
    payload: { role: 'client' },
  });
  expect(change.statusCode).toBe(200);
  expect((await retry()).statusCode).toBe(403);

  await ctx.pool.query('DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2', [
    org.orgId,
    staff.id,
  ]);
  expect((await retry()).statusCode).toBe(404);
});
