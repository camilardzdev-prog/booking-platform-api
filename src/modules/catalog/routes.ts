import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ADMIN_ONLY, ANY_MEMBER, requireRole } from '../../plugins/auth.js';
import { withTransaction, type Pool } from '../../lib/db.js';
import { PgCodes, pgErrorCode, notFound, unprocessable } from '../../lib/errors.js';

const OrgParams = z.object({ orgId: z.uuid() });
const ProParams = OrgParams.extend({ professionalId: z.uuid() });

const ProfessionalOut = z.object({ id: z.uuid(), name: z.string(), active: z.boolean() });
const ServiceOut = z.object({ id: z.uuid(), name: z.string(), durationMinutes: z.number().int(), priceCents: z.number().int(), active: z.boolean() });

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM (24h)');
const HoursBlock = z.object({
  weekday: z.number().int().min(1).max(7).describe('ISO weekday, 1 = Monday'),
  start: HHMM,
  end: HHMM,
}).refine((b) => b.start < b.end, { message: 'start must be before end' });

export const catalogRoutes: FastifyPluginAsyncZod<{ pool: Pool }> = async (app, { pool }) => {
  app.addHook('onRequest', app.authenticate);
  const security = [{ bearerAuth: [] }];

  // ---- Professionals -------------------------------------------------------------------------
  app.post('/:orgId/professionals', {
    schema: { tags: ['catalog'], summary: 'Create a professional (admin)', security, params: OrgParams,
      body: z.object({ name: z.string().trim().min(1).max(120) }), response: { 201: ProfessionalOut } },
  }, async (req, reply) => {
    await requireRole(pool, req.user.sub, req.params.orgId, ADMIN_ONLY);
    const { rows } = await pool.query<z.infer<typeof ProfessionalOut>>(
      'INSERT INTO professionals (organization_id, name) VALUES ($1, $2) RETURNING id, name, active',
      [req.params.orgId, req.body.name]);
    return reply.status(201).send(rows[0]!);
  });

  app.get('/:orgId/professionals', {
    schema: { tags: ['catalog'], summary: 'List active professionals', security, params: OrgParams,
      response: { 200: z.object({ data: z.array(ProfessionalOut) }) } },
  }, async (req) => {
    await requireRole(pool, req.user.sub, req.params.orgId, ANY_MEMBER);
    const { rows } = await pool.query<z.infer<typeof ProfessionalOut>>(
      'SELECT id, name, active FROM professionals WHERE organization_id = $1 AND active ORDER BY name', [req.params.orgId]);
    return { data: rows };
  });

  app.put('/:orgId/professionals/:professionalId/working-hours', {
    schema: {
      tags: ['catalog'],
      summary: 'Replace the weekly working hours of a professional (admin). Times are in the organization timezone.',
      security, params: ProParams,
      body: z.object({ blocks: z.array(HoursBlock).max(50) }),
      response: { 200: z.object({ data: z.array(z.object({ weekday: z.number(), start: z.string(), end: z.string() })) }) },
    },
  }, async (req) => {
    const { orgId, professionalId } = req.params;
    await requireRole(pool, req.user.sub, orgId, ADMIN_ONLY);
    try {
      await withTransaction(pool, async (c) => {
        const pro = await c.query('SELECT 1 FROM professionals WHERE id = $1 AND organization_id = $2 FOR UPDATE', [professionalId, orgId]);
        if (pro.rowCount === 0) throw notFound('Professional');
        await c.query('DELETE FROM working_hours WHERE professional_id = $1', [professionalId]);
        for (const b of req.body.blocks) {
          await c.query(
            'INSERT INTO working_hours (organization_id, professional_id, weekday, start_time, end_time) VALUES ($1, $2, $3, $4, $5)',
            [orgId, professionalId, b.weekday, b.start, b.end]);
        }
      });
    } catch (err) {
      if (pgErrorCode(err) === PgCodes.exclusionViolation) {
        throw unprocessable('VALIDATION_ERROR', 'Working hour blocks overlap on the same weekday');
      }
      throw err;
    }
    return { data: await listHours(pool, professionalId) };
  });

  app.get('/:orgId/professionals/:professionalId/working-hours', {
    schema: { tags: ['catalog'], summary: 'Weekly working hours of a professional', security, params: ProParams,
      response: { 200: z.object({ data: z.array(z.object({ weekday: z.number(), start: z.string(), end: z.string() })) }) } },
  }, async (req) => {
    await requireRole(pool, req.user.sub, req.params.orgId, ANY_MEMBER);
    const pro = await pool.query('SELECT 1 FROM professionals WHERE id = $1 AND organization_id = $2', [req.params.professionalId, req.params.orgId]);
    if (pro.rowCount === 0) throw notFound('Professional');
    return { data: await listHours(pool, req.params.professionalId) };
  });

  // ---- Services ------------------------------------------------------------------------------
  app.post('/:orgId/services', {
    schema: { tags: ['catalog'], summary: 'Create a service (admin)', security, params: OrgParams,
      body: z.object({
        name: z.string().trim().min(1).max(120),
        durationMinutes: z.number().int().min(5).max(480).refine((m) => m % 5 === 0, 'Must be a multiple of 5'),
        priceCents: z.number().int().min(0).max(100_000_000),
      }),
      response: { 201: ServiceOut } },
  }, async (req, reply) => {
    await requireRole(pool, req.user.sub, req.params.orgId, ADMIN_ONLY);
    const { rows } = await pool.query<z.infer<typeof ServiceOut>>(
      `INSERT INTO services (organization_id, name, duration_minutes, price_cents) VALUES ($1, $2, $3, $4)
       RETURNING id, name, duration_minutes AS "durationMinutes", price_cents AS "priceCents", active`,
      [req.params.orgId, req.body.name, req.body.durationMinutes, req.body.priceCents]);
    return reply.status(201).send(rows[0]!);
  });

  app.get('/:orgId/services', {
    schema: { tags: ['catalog'], summary: 'List active services', security, params: OrgParams,
      response: { 200: z.object({ data: z.array(ServiceOut) }) } },
  }, async (req) => {
    await requireRole(pool, req.user.sub, req.params.orgId, ANY_MEMBER);
    const { rows } = await pool.query<z.infer<typeof ServiceOut>>(
      `SELECT id, name, duration_minutes AS "durationMinutes", price_cents AS "priceCents", active
       FROM services WHERE organization_id = $1 AND active ORDER BY name`, [req.params.orgId]);
    return { data: rows };
  });
};

async function listHours(pool: Pool, professionalId: string) {
  const { rows } = await pool.query<{ weekday: number; start: string; end: string }>(
    `SELECT weekday, to_char(start_time, 'HH24:MI') AS start, to_char(end_time, 'HH24:MI') AS "end"
     FROM working_hours WHERE professional_id = $1 ORDER BY weekday, start_time`, [professionalId]);
  return rows;
}
