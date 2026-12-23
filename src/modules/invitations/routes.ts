import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withTransaction, type Pool } from '../../lib/db.js';
import { conflict, notFound } from '../../lib/errors.js';
import { Email, OrgParams, RoleEnum, bearerSecurity, errorResponses } from '../../lib/schemas.js';
import type { Mailer } from '../../lib/mailer.js';
import { createToken, hashToken } from '../../lib/tokens.js';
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
const serialize = (row: InvitationRow) => ({ ...row, expiresAt: row.expiresAt.toISOString() });

interface InvitationOptions {
  pool: Pool;
  mailer: Mailer;
  rateLimitMax: number;
}

export const invitationRoutes: FastifyPluginAsyncZod<InvitationOptions> = async (
  app,
  { pool, mailer, rateLimitMax },
) => {
  app.addHook('onRequest', app.authenticate);

  app.post(
    '/organizations/:orgId/invitations',
    {
      config: { rateLimit: { max: rateLimitMax, timeWindow: '1 minute' } },
      schema: {
        tags: ['invitations'],
        summary: 'Send an invitation by email (admin)',
        security: bearerSecurity,
        params: OrgParams,
        body: z.object({ email: Email, role: RoleEnum }),
        response: { 201: InvitationOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { orgId } = req.params;
      const { email, role } = req.body;
      const token = createToken();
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
      await mailer.send({
        to: email,
        subject: 'You have been invited to an organization',
        text: `Sign in with this email address and accept the invitation within ${INVITATION_DAYS} days.\n\nInvitation code: ${token}`,
      });
      return reply.status(201).send(serialize(invitation));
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
