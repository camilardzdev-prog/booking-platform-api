import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { Counter, Histogram, Registry, collectDefaultMetrics, Gauge } from 'prom-client';
import type { Pool } from '../lib/db.js';

export interface MetricsOptions {
  pool: Pool;
  allowLocal: boolean;
  token?: string | undefined;
}

declare module 'fastify' {
  interface FastifyInstance {
    metrics: { registry: Registry; bookingConflicts: Counter; bookingsCreated: Counter };
  }
}

const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const safeEqual = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

export const metricsPlugin = fp<MetricsOptions>(
  async (app: FastifyInstance, { pool, token, allowLocal }) => {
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
      name: 'booking_conflicts_total',
      help: 'Booking attempts rejected because the slot was taken',
      registers: [registry],
    });
    const bookingsCreated = new Counter({
      name: 'bookings_created_total',
      help: 'Bookings created (idempotent replays excluded)',
      registers: [registry],
    });
    new Gauge({
      name: 'db_pool_connections',
      help: 'PostgreSQL pool connections by state',
      labelNames: ['state'] as const,
      registers: [registry],
      collect() {
        this.set({ state: 'total' }, pool.totalCount);
        this.set({ state: 'idle' }, pool.idleCount);
        this.set({ state: 'waiting' }, pool.waitingCount);
      },
    });

    app.decorate('metrics', { registry, bookingConflicts, bookingsCreated });

    app.addHook('onResponse', async (req, reply) => {
      // The route pattern keeps ids out of the labels.
      const route = req.routeOptions.url ?? 'unmatched';
      if (route === '/metrics') return;
      duration.observe(
        { method: req.method, route, status_code: String(reply.statusCode) },
        reply.elapsedTime / 1000,
      );
    });

    app.get(
      '/metrics',
      { schema: { hide: true }, config: { rateLimit: false } },
      async (req, reply) => {
        const authorized = token
          ? safeEqual(req.headers.authorization ?? '', `Bearer ${token}`)
          : allowLocal && LOOPBACK.includes(req.ip);
        if (!authorized)
          return reply
            .status(404)
            .send({ error: { code: 'NOT_FOUND', message: 'Not found', requestId: req.id } });
        return reply.type(registry.contentType).send(await registry.metrics());
      },
    );
  },
);
