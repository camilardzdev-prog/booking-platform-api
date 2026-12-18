import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Pool } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { PaginationQuery, paginated } from '../../lib/pagination.js';
import { availability, cancelBooking, createBooking, listBookings } from './service.js';

const OrgParams = z.object({ orgId: z.uuid() });
const BookingOut = z.object({
  id: z.uuid(), organizationId: z.uuid(), professionalId: z.uuid(), serviceId: z.uuid(), clientId: z.uuid(),
  startsAt: z.string(), endsAt: z.string(), status: z.enum(['confirmed', 'cancelled']), notes: z.string().nullable(),
});
const IsoWithOffset = z.iso.datetime({ offset: true }).describe('ISO-8601 instant with offset, e.g. 2027-03-02T13:00:00-03:00');

export const bookingRoutes: FastifyPluginAsyncZod<{ pool: Pool }> = async (app, { pool }) => {
  app.addHook('onRequest', app.authenticate);
  const security = [{ bearerAuth: [] }];

  app.get('/:orgId/availability', {
    schema: {
      tags: ['bookings'], summary: 'Free slots for a professional and service on a local date', security, params: OrgParams,
      querystring: z.object({
        professionalId: z.uuid(), serviceId: z.uuid(),
        date: z.iso.date().describe('Local date in the organization timezone (YYYY-MM-DD)'),
        stepMinutes: z.coerce.number().int().min(5).max(120).default(15),
      }),
      response: { 200: z.object({ date: z.string(), timezone: z.string(), slots: z.array(z.object({ startsAt: z.string(), endsAt: z.string() })) }) },
    },
  }, async (req) => availability(pool, req.user.sub, req.params.orgId, req.query));

  app.post('/:orgId/bookings', {
    schema: {
      tags: ['bookings'],
      summary: 'Create a booking. Requires an Idempotency-Key header; retries with the same key return the original response.',
      security, params: OrgParams,
      headers: z.object({ 'idempotency-key': z.string().min(8).max(100).regex(/^[A-Za-z0-9_\-:.]+$/).optional() }),
      body: z.object({
        professionalId: z.uuid(), serviceId: z.uuid(), startsAt: IsoWithOffset,
        clientId: z.uuid().optional().describe('Staff/admin only: book on behalf of a member'),
        notes: z.string().trim().max(500).optional(),
      }),
      response: { 201: BookingOut },
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (!key) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
    let result;
    try {
      result = await createBooking(pool, req.user.sub, req.params.orgId, key, req.body);
    } catch (err) {
      if (err instanceof AppError && err.code === 'SLOT_UNAVAILABLE') app.metrics.bookingConflicts.inc();
      throw err;
    }
    if (result.replayed) reply.header('Idempotent-Replayed', 'true');
    else app.metrics.bookingsCreated.inc();
    return reply.status(result.status as 201).send(result.body);
  });

  app.get('/:orgId/bookings', {
    schema: {
      tags: ['bookings'], summary: 'List bookings (clients see only their own)', security, params: OrgParams,
      querystring: PaginationQuery.extend({
        from: IsoWithOffset.optional(), to: IsoWithOffset.optional(),
        professionalId: z.uuid().optional(), status: z.enum(['confirmed', 'cancelled']).optional(),
      }),
      response: { 200: paginated(BookingOut) },
    },
  }, async (req) => listBookings(pool, req.user.sub, req.params.orgId, req.query));

  app.post('/:orgId/bookings/:bookingId/cancel', {
    schema: {
      tags: ['bookings'], summary: 'Cancel a booking that has not started', security,
      params: OrgParams.extend({ bookingId: z.uuid() }), response: { 200: BookingOut },
    },
  }, async (req) => cancelBooking(pool, req.user.sub, req.params.orgId, req.params.bookingId));
};
