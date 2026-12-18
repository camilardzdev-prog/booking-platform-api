import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { Queryable } from '../lib/db.js';
import { forbidden, notFound, unauthorized } from '../lib/errors.js';

export type Role = 'admin' | 'staff' | 'client';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string };
    user: { sub: string };
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest) => Promise<void>;
  }
}

export interface AuthOptions {
  secret: string;
  expiresIn: string;
}

export const authPlugin = fp<AuthOptions>(async (app: FastifyInstance, opts) => {
  await app.register(fastifyJwt, { secret: opts.secret, sign: { expiresIn: opts.expiresIn } });
  app.decorate('authenticate', async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw unauthorized('Missing or invalid bearer token');
    }
  });
});

/**
 * Loads the caller's role in an organization. Non-members get 404 (not 403) so the API does not
 * reveal which organization ids exist. Members whose role is not allowed get 403.
 * Roles are always read from the database, never from token claims, so revocation is immediate.
 */
export async function requireRole(db: Queryable, userId: string, orgId: string, allowed: readonly Role[]): Promise<Role> {
  const { rows } = await db.query<{ role: Role }>(
    'SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2',
    [orgId, userId],
  );
  const role = rows[0]?.role;
  if (!role) throw notFound('Organization');
  if (!allowed.includes(role)) throw forbidden();
  return role;
}

export const ANY_MEMBER: readonly Role[] = ['admin', 'staff', 'client'];
export const STAFF_OR_ADMIN: readonly Role[] = ['admin', 'staff'];
export const ADMIN_ONLY: readonly Role[] = ['admin'];
