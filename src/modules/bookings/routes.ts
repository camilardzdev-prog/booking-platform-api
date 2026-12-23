import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Pool } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { PaginationQuery, paginated } from '../../lib/pagination.js';
import {
  Instant,
  LocalDate,
  OrgParams,
  bearerSecurity,
  errorResponses,
  text,
} from '../../lib/schemas.js';
import { cancelBooking, createBooking, getAvailability, listBookings } from './service.js';

const BookingStatus = z.enum(['confirmed', 'cancelled']);
const BookingOut = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  professionalId: z.uuid(),
  serviceId: z.uuid(),
  clientId: z.uuid(),
  startsAt: z.string(),
  endsAt: z.string(),
  status: BookingStatus,
  notes: z.string().nullable(),
});
const AvailabilityOut = z.object({
  date: z.string(),
  timezone: z.string(),
  slots: z.array(z.object({ startsAt: z.string(), endsAt: z.string() })),
});
const IdempotencyKey = z
  .string()
  .min(8)
  .max(100)
  .regex(/^[A-Za-z0-9_\-:.]+$/);

export const bookingRoutes: FastifyPluginAsyncZod<{ pool: Pool }> = async (app, { pool }) => {
  app.addHook('onRequest', app.authenticate);

  app.get(
    '/:orgId/availability',
    {
      schema: {
        tags: ['bookings'],
        summary: 'Free slots for a professional and service on a local date',
        security: bearerSecurity,
        params: OrgParams,
        querystring: z.object({
          professionalId: z.uuid(),
          serviceId: z.uuid(),
          date: LocalDate,
          stepMinutes: z.coerce.number().int().min(5).max(120).default(15),
        }),
        response: { 200: AvailabilityOut, ...errorResponses },
      },
    },
    async (req) => getAvailability(pool, req.user.sub, req.params.orgId, req.query),
  );

  app.post(
    '/:orgId/bookings',
    {
      schema: {
        tags: ['bookings'],
        summary: 'Create a booking. Retries with the same Idempotency-Key return the first result.',
        security: bearerSecurity,
        params: OrgParams,
        headers: z.object({ 'idempotency-key': IdempotencyKey.optional() }),
        body: z.object({
          professionalId: z.uuid(),
          serviceId: z.uuid(),
          startsAt: Instant,
          clientId: z.uuid().optional().describe('Staff and admins can book for another member'),
          notes: text(0, 500).optional(),
        }),
        response: { 201: BookingOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key'];
      if (!key) {
        throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
      }
      try {
        const { booking, replayed } = await createBooking(
          pool,
          req.user.sub,
          req.params.orgId,
          key,
          req.body,
        );
        if (replayed) reply.header('Idempotent-Replayed', 'true');
        else app.metrics.bookingsCreated.inc();
        return await reply.status(201).send(booking);
      } catch (err) {
        if (err instanceof AppError && err.code === 'SLOT_UNAVAILABLE') {
          app.metrics.bookingConflicts.inc();
        }
        throw err;
      }
    },
  );

  app.get(
    '/:orgId/bookings',
    {
      schema: {
        tags: ['bookings'],
        summary: 'List bookings (clients see only their own)',
        security: bearerSecurity,
        params: OrgParams,
        querystring: PaginationQuery.extend({
          from: Instant.optional(),
          to: Instant.optional(),
          professionalId: z.uuid().optional(),
          status: BookingStatus.optional(),
        }),
        response: { 200: paginated(BookingOut), ...errorResponses },
      },
    },
    async (req) => listBookings(pool, req.user.sub, req.params.orgId, req.query),
  );

  app.post(
    '/:orgId/bookings/:bookingId/cancel',
    {
      schema: {
        tags: ['bookings'],
        summary: 'Cancel a booking that has not started',
        security: bearerSecurity,
        params: OrgParams.extend({ bookingId: z.uuid() }),
        response: { 200: BookingOut, ...errorResponses },
      },
    },
    async (req) => cancelBooking(pool, req.user.sub, req.params.orgId, req.params.bookingId),
  );
};
