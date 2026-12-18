import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, closeTestApp, createTestApp, futureWednesday, idemKey, seedOrg, type TestContext } from '../helpers.js';

let ctx: TestContext;
beforeAll(async () => { ctx = await createTestApp(); });
afterAll(async () => { await closeTestApp(ctx); });

describe('metrics', () => {
  it('exposes Prometheus metrics with route-pattern labels and domain counters', async () => {
    const org = await seedOrg(ctx.app);
    const startsAt = `${futureWednesday(20)}T10:00:00-03:00`;
    const book = () => ctx.app.inject({
      method: 'POST', url: `/v1/organizations/${org.orgId}/bookings`,
      headers: { ...bearer(org.admin.token), 'idempotency-key': idemKey() },
      payload: { professionalId: org.professionalId, serviceId: org.serviceId, startsAt },
    });
    expect((await book()).statusCode).toBe(201);
    expect((await book()).statusCode).toBe(409);

    const res = await ctx.app.inject({ method: 'GET', url: '/metrics', remoteAddress: '127.0.0.1' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    const body = res.body;
    expect(body).toMatch(/http_server_request_duration_seconds_count\{method="POST",route="\/v1\/organizations\/:orgId\/bookings",status_code="201"\} \d+/);
    expect(body).toMatch(/booking_conflicts_total \d+/);
    expect(body).toMatch(/db_pool_connections\{state="total"\} \d+/);
    // Raw ids never appear in labels.
    expect(body).not.toContain(org.orgId);
  });

  it('hides /metrics from non-loopback clients when no token is configured', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/metrics', remoteAddress: '203.0.113.7' });
    expect(res.statusCode).toBe(404);
  });
});
