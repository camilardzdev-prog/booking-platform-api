import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ADMIN_ONLY, ANY_MEMBER, requireRole } from '../../plugins/auth.js';
import { withTransaction, type Pool } from '../../lib/db.js';
import { AppError, PgCodes, pgErrorCode, notFound, unprocessable } from '../../lib/errors.js';

const OrgOut = z.object({ id: z.uuid(), name: z.string(), slug: z.string(), timezone: z.string() });
const OrgParams = z.object({ orgId: z.uuid() });
const RoleEnum = z.enum(['admin', 'staff', 'client']);

export const organizationRoutes: FastifyPluginAsyncZod<{ pool: Pool }> = async (app, { pool }) => {
  app.addHook('onRequest', app.authenticate);

  app.post('/', {
    schema: {
      tags: ['organizations'],
      summary: 'Create an organization; the caller becomes its admin',
      security: [{ bearerAuth: [] }],
      body: z.object({
        name: z.string().trim().min(2).max(120),
        slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(60),
        timezone: z.string().min(1).max(64).describe('IANA timezone, e.g. America/Argentina/Buenos_Aires'),
      }),
      response: { 201: OrgOut },
    },
  }, async (req, reply) => {
    const { name, slug, timezone } = req.body;
    const tz = await pool.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [timezone]);
    if (tz.rowCount === 0) throw unprocessable('VALIDATION_ERROR', `Unknown timezone "${timezone}"`);
    try {
      const org = await withTransaction(pool, async (c) => {
        const { rows } = await c.query<z.infer<typeof OrgOut>>(
          'INSERT INTO organizations (name, slug, timezone) VALUES ($1, $2, $3) RETURNING id, name, slug, timezone',
          [name, slug, timezone]);
        await c.query("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'admin')", [rows[0]!.id, req.user.sub]);
        return rows[0]!;
      });
      return reply.status(201).send(org);
    } catch (err) {
      if (pgErrorCode(err) === PgCodes.uniqueViolation) throw new AppError(409, 'CONFLICT', 'Slug already taken');
      throw err;
    }
  });

  app.get('/:orgId', {
    schema: { tags: ['organizations'], summary: 'Get an organization you belong to', security: [{ bearerAuth: [] }], params: OrgParams, response: { 200: OrgOut } },
  }, async (req) => {
    await requireRole(pool, req.user.sub, req.params.orgId, ANY_MEMBER);
    const { rows } = await pool.query<z.infer<typeof OrgOut>>('SELECT id, name, slug, timezone FROM organizations WHERE id = $1', [req.params.orgId]);
    return rows[0]!;
  });

  app.get('/:orgId/members', {
    schema: {
      tags: ['organizations'], summary: 'List members (admin)', security: [{ bearerAuth: [] }], params: OrgParams,
      response: { 200: z.object({ data: z.array(z.object({ userId: z.uuid(), email: z.string(), name: z.string(), role: RoleEnum })) }) },
    },
  }, async (req) => {
    await requireRole(pool, req.user.sub, req.params.orgId, ADMIN_ONLY);
    const { rows } = await pool.query<{ userId: string; email: string; name: string; role: z.infer<typeof RoleEnum> }>(
      `SELECT u.id AS "userId", u.email, u.name, m.role FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = $1 ORDER BY u.name`, [req.params.orgId]);
    return { data: rows };
  });

  app.put('/:orgId/members', {
    schema: {
      tags: ['organizations'],
      summary: 'Add an existing user to the organization or change their role (admin)',
      security: [{ bearerAuth: [] }],
      params: OrgParams,
      body: z.object({ email: z.email().transform((e) => e.toLowerCase()), role: RoleEnum }),
      response: { 200: z.object({ userId: z.uuid(), role: RoleEnum }) },
    },
  }, async (req) => {
    await requireRole(pool, req.user.sub, req.params.orgId, ADMIN_ONLY);
    const user = await pool.query<{ id: string }>('SELECT id FROM users WHERE lower(email) = $1', [req.body.email]);
    const userId = user.rows[0]?.id;
    if (!userId) throw notFound('User');
    if (userId === req.user.sub && req.body.role !== 'admin') {
      throw unprocessable('VALIDATION_ERROR', 'Admins cannot demote themselves; ask another admin');
    }
    await pool.query(
      `INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [req.params.orgId, userId, req.body.role]);
    return { userId, role: req.body.role };
  });
};
