import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withTransaction, type Pool } from '../../lib/db.js';
import { PgCodes, conflict, notFound, pgErrorCode, unprocessable } from '../../lib/errors.js';
import { OrgParams, RoleEnum, bearerSecurity, errorResponses, text } from '../../lib/schemas.js';
import {
  ADMIN_ONLY,
  ANY_MEMBER,
  STAFF_OR_ADMIN,
  lockOrganization,
  requireRole,
} from '../../plugins/auth.js';

const OrgOut = z.object({ id: z.uuid(), name: z.string(), slug: z.string(), timezone: z.string() });
const MemberOut = z.object({
  userId: z.uuid(),
  email: z.string(),
  name: z.string(),
  role: RoleEnum,
});
const MemberParams = OrgParams.extend({ userId: z.uuid() });

export const organizationRoutes: FastifyPluginAsyncZod<{ pool: Pool }> = async (app, { pool }) => {
  app.addHook('onRequest', app.authenticate);

  app.post(
    '/',
    {
      schema: {
        tags: ['organizations'],
        summary: 'Create an organization; the caller becomes its admin',
        security: bearerSecurity,
        body: z.object({
          name: text(2, 120),
          slug: z
            .string()
            .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
            .max(60),
          timezone: text(1, 64).describe('IANA timezone, e.g. America/Argentina/Buenos_Aires'),
        }),
        response: { 201: OrgOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { name, slug, timezone } = req.body;
      const known = await pool.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [timezone]);
      if (!known.rowCount) {
        throw unprocessable('VALIDATION_ERROR', `Unknown timezone "${timezone}"`);
      }
      try {
        const org = await withTransaction(pool, async (db) => {
          const { rows } = await db.query<z.infer<typeof OrgOut>>(
            `INSERT INTO organizations (name, slug, timezone) VALUES ($1, $2, $3)
             RETURNING id, name, slug, timezone`,
            [name, slug, timezone],
          );
          const created = rows[0]!;
          await db.query(
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'admin')",
            [created.id, req.user.sub],
          );
          return created;
        });
        return await reply.status(201).send(org);
      } catch (err) {
        if (pgErrorCode(err) === PgCodes.uniqueViolation) throw conflict('Slug already taken');
        throw err;
      }
    },
  );

  app.get(
    '/:orgId',
    {
      schema: {
        tags: ['organizations'],
        summary: 'Get an organization you belong to',
        security: bearerSecurity,
        params: OrgParams,
        response: { 200: OrgOut, ...errorResponses },
      },
    },
    async (req) => {
      await requireRole(pool, req.user.sub, req.params.orgId, ANY_MEMBER);
      const { rows } = await pool.query<z.infer<typeof OrgOut>>(
        'SELECT id, name, slug, timezone FROM organizations WHERE id = $1',
        [req.params.orgId],
      );
      return rows[0]!;
    },
  );

  app.get(
    '/:orgId/members',
    {
      schema: {
        tags: ['organizations'],
        summary: 'List members (admins see everyone, staff see clients)',
        security: bearerSecurity,
        params: OrgParams,
        response: { 200: z.object({ data: z.array(MemberOut) }), ...errorResponses },
      },
    },
    async (req) => {
      const role = await requireRole(pool, req.user.sub, req.params.orgId, STAFF_OR_ADMIN);
      const { rows } = await pool.query<z.infer<typeof MemberOut>>(
        `SELECT u.id AS "userId", u.email, u.name, m.role
         FROM memberships m JOIN users u ON u.id = m.user_id
         WHERE m.organization_id = $1 AND ($2 OR m.role = 'client') ORDER BY u.name, u.id`,
        [req.params.orgId, role === 'admin'],
      );
      return { data: rows };
    },
  );

  app.patch(
    '/:orgId/members/:userId',
    {
      schema: {
        tags: ['organizations'],
        summary: 'Change the role of a member (admin)',
        security: bearerSecurity,
        params: MemberParams,
        body: z.object({ role: RoleEnum }),
        response: { 200: z.object({ userId: z.uuid(), role: RoleEnum }), ...errorResponses },
      },
    },
    async (req) => {
      const { orgId, userId } = req.params;
      const { role } = req.body;
      return withTransaction(pool, async (db) => {
        await lockOrganization(db, orgId);
        await requireRole(db, req.user.sub, orgId, ADMIN_ONLY);
        if (userId === req.user.sub && role !== 'admin') {
          throw unprocessable('VALIDATION_ERROR', 'Admins cannot demote themselves');
        }
        const updated = await db.query(
          'UPDATE memberships SET role = $3 WHERE organization_id = $1 AND user_id = $2',
          [orgId, userId, role],
        );
        if (!updated.rowCount) throw notFound('Member');
        if (role !== 'admin') {
          await db.query('DELETE FROM invitations WHERE organization_id = $1 AND invited_by = $2', [
            orgId,
            userId,
          ]);
        }
        return { userId, role };
      });
    },
  );

  app.delete(
    '/:orgId/members/:userId',
    {
      schema: {
        tags: ['organizations'],
        summary: 'Remove a member (admin). Existing bookings are kept.',
        security: bearerSecurity,
        params: MemberParams,
        response: { 204: z.null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { orgId, userId } = req.params;
      await withTransaction(pool, async (db) => {
        await lockOrganization(db, orgId);
        await requireRole(db, req.user.sub, orgId, ADMIN_ONLY);
        if (userId === req.user.sub) {
          throw unprocessable('VALIDATION_ERROR', 'Admins cannot remove themselves');
        }
        const removed = await db.query(
          'DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2',
          [orgId, userId],
        );
        if (!removed.rowCount) throw notFound('Member');
        await db.query('DELETE FROM invitations WHERE organization_id = $1 AND invited_by = $2', [
          orgId,
          userId,
        ]);
      });
      return reply.status(204).send(null);
    },
  );
};
