import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withTransaction, type Pool } from '../../lib/db.js';
import { PgCodes, notFound, pgErrorCode, unprocessable } from '../../lib/errors.js';
import { OrgParams, bearerSecurity, errorResponses, text } from '../../lib/schemas.js';
import { ADMIN_ONLY, ANY_MEMBER, requireRole } from '../../plugins/auth.js';

const ProfessionalParams = OrgParams.extend({ professionalId: z.uuid() });
const ServiceParams = OrgParams.extend({ serviceId: z.uuid() });
const ProfessionalOut = z.object({ id: z.uuid(), name: z.string(), active: z.boolean() });
const ServiceOut = z.object({
  id: z.uuid(),
  name: z.string(),
  durationMinutes: z.number().int(),
  priceCents: z.number().int(),
  active: z.boolean(),
});
const ServiceIn = z.object({
  name: text(1, 120),
  durationMinutes: z.number().int().min(5).max(480).multipleOf(5),
  priceCents: z.number().int().min(0).max(100_000_000),
});
const ListQuery = z.object({
  includeInactive: z.enum(['true', 'false']).default('false').describe('Admin only'),
});
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM (24h)');
const HoursIn = z
  .object({
    weekday: z.number().int().min(1).max(7).describe('ISO weekday, 1 = Monday'),
    start: Time,
    end: Time,
  })
  .refine((block) => block.start < block.end, 'start must be before end');
const HoursOut = z.object({
  data: z.array(z.object({ weekday: z.number(), start: z.string(), end: z.string() })),
});
type Professional = z.infer<typeof ProfessionalOut>;
type Service = z.infer<typeof ServiceOut>;

const SERVICE_COLUMNS =
  'id, name, duration_minutes AS "durationMinutes", price_cents AS "priceCents", active';
const hasFields = (body: object) => Object.values(body).some((value) => value !== undefined);

export const catalogRoutes: FastifyPluginAsyncZod<{ pool: Pool }> = async (app, { pool }) => {
  app.addHook('onRequest', app.authenticate);

  app.post(
    '/:orgId/professionals',
    {
      schema: {
        tags: ['catalog'],
        summary: 'Create a professional (admin)',
        security: bearerSecurity,
        params: OrgParams,
        body: z.object({ name: text(1, 120) }),
        response: { 201: ProfessionalOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      await requireRole(pool, req.user.sub, req.params.orgId, ADMIN_ONLY);
      const { rows } = await pool.query<Professional>(
        `INSERT INTO professionals (organization_id, name) VALUES ($1, $2)
         RETURNING id, name, active`,
        [req.params.orgId, req.body.name],
      );
      return reply.status(201).send(rows[0]!);
    },
  );

  app.get(
    '/:orgId/professionals',
    {
      schema: {
        tags: ['catalog'],
        summary: 'List professionals',
        security: bearerSecurity,
        params: OrgParams,
        querystring: ListQuery,
        response: { 200: z.object({ data: z.array(ProfessionalOut) }), ...errorResponses },
      },
    },
    async (req) => {
      const all = req.query.includeInactive === 'true';
      await requireRole(pool, req.user.sub, req.params.orgId, all ? ADMIN_ONLY : ANY_MEMBER);
      const { rows } = await pool.query<Professional>(
        `SELECT id, name, active FROM professionals
         WHERE organization_id = $1 AND (active OR $2) ORDER BY name, id`,
        [req.params.orgId, all],
      );
      return { data: rows };
    },
  );

  app.patch(
    '/:orgId/professionals/:professionalId',
    {
      schema: {
        tags: ['catalog'],
        summary: 'Rename, deactivate or reactivate a professional (admin)',
        security: bearerSecurity,
        params: ProfessionalParams,
        body: z
          .object({ name: text(1, 120), active: z.boolean() })
          .partial()
          .refine(hasFields, 'Provide at least one field'),
        response: { 200: ProfessionalOut, ...errorResponses },
      },
    },
    async (req) => {
      const { orgId, professionalId } = req.params;
      await requireRole(pool, req.user.sub, orgId, ADMIN_ONLY);
      const { rows } = await pool.query<Professional>(
        `UPDATE professionals SET name = COALESCE($3, name), active = COALESCE($4, active)
         WHERE id = $1 AND organization_id = $2 RETURNING id, name, active`,
        [professionalId, orgId, req.body.name, req.body.active],
      );
      if (!rows[0]) throw notFound('Professional');
      return rows[0];
    },
  );

  app.put(
    '/:orgId/professionals/:professionalId/working-hours',
    {
      schema: {
        tags: ['catalog'],
        summary: 'Replace weekly working hours, in the organization timezone (admin)',
        security: bearerSecurity,
        params: ProfessionalParams,
        body: z.object({ blocks: z.array(HoursIn).max(50) }),
        response: { 200: HoursOut, ...errorResponses },
      },
    },
    async (req) => {
      const { orgId, professionalId } = req.params;
      const { blocks } = req.body;
      await requireRole(pool, req.user.sub, orgId, ADMIN_ONLY);
      try {
        await withTransaction(pool, async (db) => {
          const professional = await db.query(
            'SELECT 1 FROM professionals WHERE id = $1 AND organization_id = $2 FOR UPDATE',
            [professionalId, orgId],
          );
          if (!professional.rowCount) throw notFound('Professional');
          await db.query('DELETE FROM working_hours WHERE professional_id = $1', [professionalId]);
          await db.query(
            `INSERT INTO working_hours (organization_id, professional_id, weekday, start_time, end_time)
             SELECT $1, $2, * FROM unnest($3::smallint[], $4::time[], $5::time[])`,
            [
              orgId,
              professionalId,
              blocks.map((block) => block.weekday),
              blocks.map((block) => block.start),
              blocks.map((block) => block.end),
            ],
          );
        });
      } catch (err) {
        if (pgErrorCode(err) === PgCodes.exclusionViolation) {
          throw unprocessable('VALIDATION_ERROR', 'Working hours overlap on the same weekday');
        }
        throw err;
      }
      return { data: await listHours(pool, professionalId) };
    },
  );

  app.get(
    '/:orgId/professionals/:professionalId/working-hours',
    {
      schema: {
        tags: ['catalog'],
        summary: 'Weekly working hours of a professional',
        security: bearerSecurity,
        params: ProfessionalParams,
        response: { 200: HoursOut, ...errorResponses },
      },
    },
    async (req) => {
      const { orgId, professionalId } = req.params;
      await requireRole(pool, req.user.sub, orgId, ANY_MEMBER);
      const professional = await pool.query(
        'SELECT 1 FROM professionals WHERE id = $1 AND organization_id = $2',
        [professionalId, orgId],
      );
      if (!professional.rowCount) throw notFound('Professional');
      return { data: await listHours(pool, professionalId) };
    },
  );

  app.post(
    '/:orgId/services',
    {
      schema: {
        tags: ['catalog'],
        summary: 'Create a service (admin)',
        security: bearerSecurity,
        params: OrgParams,
        body: ServiceIn,
        response: { 201: ServiceOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { name, durationMinutes, priceCents } = req.body;
      await requireRole(pool, req.user.sub, req.params.orgId, ADMIN_ONLY);
      const { rows } = await pool.query<Service>(
        `INSERT INTO services (organization_id, name, duration_minutes, price_cents)
         VALUES ($1, $2, $3, $4) RETURNING ${SERVICE_COLUMNS}`,
        [req.params.orgId, name, durationMinutes, priceCents],
      );
      return reply.status(201).send(rows[0]!);
    },
  );

  app.get(
    '/:orgId/services',
    {
      schema: {
        tags: ['catalog'],
        summary: 'List services',
        security: bearerSecurity,
        params: OrgParams,
        querystring: ListQuery,
        response: { 200: z.object({ data: z.array(ServiceOut) }), ...errorResponses },
      },
    },
    async (req) => {
      const all = req.query.includeInactive === 'true';
      await requireRole(pool, req.user.sub, req.params.orgId, all ? ADMIN_ONLY : ANY_MEMBER);
      const { rows } = await pool.query<Service>(
        `SELECT ${SERVICE_COLUMNS} FROM services
         WHERE organization_id = $1 AND (active OR $2) ORDER BY name, id`,
        [req.params.orgId, all],
      );
      return { data: rows };
    },
  );

  app.patch(
    '/:orgId/services/:serviceId',
    {
      schema: {
        tags: ['catalog'],
        summary: 'Update, deactivate or reactivate a service (admin)',
        security: bearerSecurity,
        params: ServiceParams,
        body: ServiceIn.extend({ active: z.boolean() })
          .partial()
          .refine(hasFields, 'Provide at least one field'),
        response: { 200: ServiceOut, ...errorResponses },
      },
    },
    async (req) => {
      const { orgId, serviceId } = req.params;
      const { name, durationMinutes, priceCents, active } = req.body;
      await requireRole(pool, req.user.sub, orgId, ADMIN_ONLY);
      const { rows } = await pool.query<Service>(
        `UPDATE services SET name = COALESCE($3, name),
           duration_minutes = COALESCE($4, duration_minutes),
           price_cents = COALESCE($5, price_cents), active = COALESCE($6, active)
         WHERE id = $1 AND organization_id = $2 RETURNING ${SERVICE_COLUMNS}`,
        [serviceId, orgId, name, durationMinutes, priceCents, active],
      );
      if (!rows[0]) throw notFound('Service');
      return rows[0];
    },
  );
};

async function listHours(pool: Pool, professionalId: string) {
  const { rows } = await pool.query<{ weekday: number; start: string; end: string }>(
    `SELECT weekday, to_char(start_time, 'HH24:MI') AS start, to_char(end_time, 'HH24:MI') AS "end"
     FROM working_hours WHERE professional_id = $1 ORDER BY weekday, start_time`,
    [professionalId],
  );
  return rows;
}
