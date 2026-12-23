import fastifyJwt from '@fastify/jwt';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import type { PoolClient } from 'pg';
import type { Pool, Queryable } from '../lib/db.js';
import { forbidden, notFound, unauthorized } from '../lib/errors.js';
import type { Role } from '../lib/schemas.js';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; version: number };
    user: { sub: string; version: number };
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest) => Promise<void>;
  }
}

export interface AuthOptions {
  pool: Pool;
  secret: string;
  expiresIn: string;
}

export const ANY_MEMBER: readonly Role[] = ['admin', 'staff', 'client'];
export const STAFF_OR_ADMIN: readonly Role[] = ['admin', 'staff'];
export const ADMIN_ONLY: readonly Role[] = ['admin'];

export const authPlugin = fp<AuthOptions>(async (app: FastifyInstance, opts) => {
  await app.register(fastifyJwt, {
    secret: opts.secret,
    sign: { algorithm: 'HS256', expiresIn: opts.expiresIn },
    verify: { algorithms: ['HS256'] },
  });
  app.decorate('authenticate', async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw unauthorized('Missing or invalid bearer token');
    }
    // A password reset increases the version, which ends earlier sessions.
    const { rowCount } = await opts.pool.query(
      'SELECT 1 FROM users WHERE id = $1 AND session_version = $2',
      [req.user.sub, req.user.version ?? null],
    );
    if (!rowCount) throw unauthorized('Missing or invalid bearer token');
  });
});

/** Reads the role from the database. Non-members get 404 so organization ids stay private. */
export async function requireRole(
  db: Queryable,
  userId: string,
  orgId: string,
  allowed: readonly Role[],
): Promise<Role> {
  const { rows } = await db.query<{ role: Role }>(
    'SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2',
    [orgId, userId],
  );
  const role = rows[0]?.role;
  if (!role) throw notFound('Organization');
  if (!allowed.includes(role)) throw forbidden();
  return role;
}

/** Serializes membership changes within one organization. */
export async function lockOrganization(db: PoolClient, orgId: string): Promise<void> {
  await db.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [orgId]);
}
