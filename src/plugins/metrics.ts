import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { Counter, Histogram, Registry, collectDefaultMetrics, Gauge } from 'prom-client';
import type { Pool } from '../lib/db.js';

export interface MetricsOptions {
  pool: Pool;
  /** Bearer token required to read /metrics. When unset, /metrics is only served to loopback clients. */
  token?: string | undefined;
}

declare module 'fastify' {
  interface FastifyInstance {
    metrics: { registry: Registry; bookingConflicts: Counter; bookingsCreated: Counter };
  }
}

/**
 * Prometheus metrics. Labels use the *route pattern* (e.g. /v1/organizations/:orgId/bookings), never the raw URL,
 * so ids do not explode label cardinality or leak into the monitoring system.
 */
export const metricsPlugin = fp<MetricsOptions>(async (app: FastifyInstance, { pool, token }) => {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const duration = new Histogram({
    name: 'http_server_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });
  const bookingConflicts = new Counter({
    name: 'booking_conflicts_total', help: 'Booking attempts rejected because the slot was taken', registers: [registry],
  });
  const bookingsCreated = new Counter({
    name: 'bookings_created_total', help: 'Bookings created (idempotent replays excluded)', registers: [registry],
  });
  new Gauge({
    name: 'db_pool_connections', help: 'PostgreSQL pool connections by state', labelNames: ['state'] as const,
    registers: [registry],
    collect() {
      this.set({ state: 'total' }, pool.totalCount);
      this.set({ state: 'idle' }, pool.idleCount);
      this.set({ state: 'waiting' }, pool.waitingCount);
    },
  });

  app.decorate('metrics', { registry, bookingConflicts, bookingsCreated });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    if (route === '/metrics') return;
    duration.observe({ method: req.method, route, status_code: String(reply.statusCode) }, reply.elapsedTime / 1000);
  });

  app.get('/metrics', { schema: { hide: true }, config: { rateLimit: false } }, async (req, reply) => {
    const authorized = token
      ? req.headers.authorization === `Bearer ${token}`
      : ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip);
    if (!authorized) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.id } });
    return reply.type(registry.contentType).send(await registry.metrics());
  });
});
