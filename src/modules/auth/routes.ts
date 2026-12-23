import { Algorithm, hash, verify } from '@node-rs/argon2';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Pool } from '../../lib/db.js';
import { PgCodes, conflict, pgErrorCode, unauthorized } from '../../lib/errors.js';
import { Email, RoleEnum, bearerSecurity, errorResponses, text } from '../../lib/schemas.js';

const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};
const UserOut = z.object({ id: z.uuid(), email: z.string(), name: z.string() });
const OrganizationOut = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  role: RoleEnum,
});
type User = z.infer<typeof UserOut>;

export const authRoutes: FastifyPluginAsyncZod<{ pool: Pool; rateLimitMax: number }> = async (
  app,
  { pool, rateLimitMax },
) => {
  const rateLimit = { max: rateLimitMax, timeWindow: '1 minute' };
  // Verified when the email is unknown, so both login failures take the same time.
  const dummyHash = await hash('unknown-user', ARGON2_OPTIONS);

  app.post(
    '/register',
    {
      config: { rateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Create a user account',
        body: z.object({ email: Email, password: z.string().min(10).max(128), name: text(1, 100) }),
        response: { 201: UserOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { email, password, name } = req.body;
      const passwordHash = await hash(password, ARGON2_OPTIONS);
      try {
        const { rows } = await pool.query<User>(
          `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
           RETURNING id, email, name`,
          [email, name, passwordHash],
        );
        return await reply.status(201).send(rows[0]!);
      } catch (err) {
        if (pgErrorCode(err) === PgCodes.uniqueViolation) {
          throw conflict('An account with this email already exists');
        }
        throw err;
      }
    },
  );

  app.post(
    '/login',
    {
      config: { rateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Exchange credentials for a bearer token',
        body: z.object({ email: Email, password: z.string().min(1).max(128) }),
        response: {
          200: z.object({
            accessToken: z.string(),
            tokenType: z.literal('Bearer'),
            user: UserOut,
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const { rows } = await pool.query<User & { passwordHash: string }>(
        `SELECT id, email, name, password_hash AS "passwordHash"
         FROM users WHERE lower(email) = $1`,
        [req.body.email],
      );
      const user = rows[0];
      const valid = await verify(user?.passwordHash ?? dummyHash, req.body.password);
      if (!user || !valid) throw unauthorized('Invalid email or password');
      return {
        accessToken: app.jwt.sign({ sub: user.id }),
        tokenType: 'Bearer' as const,
        user: { id: user.id, email: user.email, name: user.name },
      };
    },
  );

  app.get(
    '/me',
    {
      onRequest: [app.authenticate],
      schema: {
        tags: ['auth'],
        summary: 'Current user and their organizations',
        security: bearerSecurity,
        response: {
          200: UserOut.extend({ organizations: z.array(OrganizationOut) }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const users = await pool.query<User>('SELECT id, email, name FROM users WHERE id = $1', [
        req.user.sub,
      ]);
      const user = users.rows[0];
      if (!user) throw unauthorized('User no longer exists');
      const organizations = await pool.query<z.infer<typeof OrganizationOut>>(
        `SELECT o.id, o.name, o.slug, m.role
         FROM memberships m JOIN organizations o ON o.id = m.organization_id
         WHERE m.user_id = $1 ORDER BY o.name, o.id`,
        [user.id],
      );
      return { ...user, organizations: organizations.rows };
    },
  );
};
