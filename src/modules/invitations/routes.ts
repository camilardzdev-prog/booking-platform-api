import { createHash, randomBytes } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withTransaction, type Pool } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import { Email, OrgParams, RoleEnum, bearerSecurity, errorResponses } from '../../lib/schemas.js';
import { ADMIN_ONLY, lockOrganization, requireRole } from '../../plugins/auth.js';

const INVITATION_DAYS = 7;
const InvitationOut = z.object({
  id: z.uuid(),
  email: z.string(),
  role: RoleEnum,
  expiresAt: z.string(),
});
const MembershipOut = z.object({ organizationId: z.uuid(), role: RoleEnum });
type InvitationRow = Omit<z.infer<typeof InvitationOut>, 'expiresAt'> & { expiresAt: Date };

const INVITATION_COLUMNS = 'id, email, role, expires_at AS "expiresAt"';
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const serialize = (row: InvitationRow) => ({ ...row, expiresAt: row.expiresAt.toISOString() });

export const invitationRoutes: FastifyPluginAsyncZod<{ pool: Pool }> = async (app, { pool }) => {
  app.addHook('onRequest', app.authenticate);

  app.post(
    '/organizations/:orgId/invitations',
    {
      schema: {
        tags: ['invitations'],
        summary: 'Invite an email address (admin). The token is returned once.',
        security: bearerSecurity,
        params: OrgParams,
        body: z.object({ email: Email, role: RoleEnum }),
        response: { 201: InvitationOut.extend({ token: z.string() }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { orgId } = req.params;
      const { email, role } = req.body;
      const token = randomBytes(32).toString('base64url');
      const invitation = await withTransaction(pool, async (db) => {
        await lockOrganization(db, orgId);
        await requireRole(db, req.user.sub, orgId, ADMIN_ONLY);
        const member = await db.query(
          `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
           WHERE m.organization_id = $1 AND lower(u.email) = $2`,
          [orgId, email],
        );
        if (member.rowCount) throw conflict('This person is already a member');
        const { rows } = await db.query<InvitationRow>(
          `INSERT INTO invitations (organization_id, invited_by, email, role, token_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6))
           ON CONFLICT (organization_id, email) DO UPDATE
           SET invited_by = EXCLUDED.invited_by, role = EXCLUDED.role,
               token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at
           RETURNING ${INVITATION_COLUMNS}`,
          [orgId, req.user.sub, email, role, hashToken(token), INVITATION_DAYS],
        );
        return rows[0]!;
      });
      return reply.status(201).send({ ...serialize(invitation), token });
    },
  );

  app.get(
    '/organizations/:orgId/invitations',
    {
      schema: {
        tags: ['invitations'],
        summary: 'List pending invitations (admin)',
        security: bearerSecurity,
        params: OrgParams,
        response: { 200: z.object({ data: z.array(InvitationOut) }), ...errorResponses },
      },
    },
    async (req) => {
      await requireRole(pool, req.user.sub, req.params.orgId, ADMIN_ONLY);
      const { rows } = await pool.query<InvitationRow>(
        `SELECT ${INVITATION_COLUMNS} FROM invitations
         WHERE organization_id = $1 AND expires_at > now() ORDER BY email`,
        [req.params.orgId],
      );
      return { data: rows.map(serialize) };
    },
  );

  app.delete(
    '/organizations/:orgId/invitations/:invitationId',
    {
      schema: {
        tags: ['invitations'],
        summary: 'Revoke an invitation (admin)',
        security: bearerSecurity,
        params: OrgParams.extend({ invitationId: z.uuid() }),
        response: { 204: z.null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { orgId, invitationId } = req.params;
      await requireRole(pool, req.user.sub, orgId, ADMIN_ONLY);
      const deleted = await pool.query(
        'DELETE FROM invitations WHERE id = $1 AND organization_id = $2',
        [invitationId, orgId],
      );
      if (!deleted.rowCount) throw notFound('Invitation');
      return reply.status(204).send(null);
    },
  );

  app.post(
    '/invitations/accept',
    {
      schema: {
        tags: ['invitations'],
        summary: 'Accept an invitation sent to your email address',
        security: bearerSecurity,
        body: z.object({ token: z.string().min(1).max(100) }),
        response: { 200: MembershipOut, ...errorResponses },
      },
    },
    async (req) =>
      withTransaction(pool, async (db) => {
        const { rows } = await db.query<z.infer<typeof MembershipOut>>(
          `DELETE FROM invitations i USING users u
           WHERE i.token_hash = $1 AND i.expires_at > now()
             AND u.id = $2 AND lower(u.email) = i.email
           RETURNING i.organization_id AS "organizationId", i.role`,
          [hashToken(req.body.token), req.user.sub],
        );
        const accepted = rows[0];
        if (!accepted) throw notFound('Invitation');
        await db.query(
          'INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
          [accepted.organizationId, req.user.sub, accepted.role],
        );
        return accepted;
      }),
  );
};
