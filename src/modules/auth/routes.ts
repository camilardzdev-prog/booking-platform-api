import { hash, verify, Algorithm } from '@node-rs/argon2';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Pool } from '../../lib/db.js';
import { AppError, PgCodes, pgErrorCode, unauthorized } from '../../lib/errors.js';

// OWASP-recommended Argon2id baseline (m=19 MiB, t=2, p=1).
const ARGON2_OPTIONS = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

// Hash of a random string, used so unknown-email logins take as long as wrong-password logins.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hash('timing-equaliser-not-a-real-password', ARGON2_OPTIONS));

const UserOut = z.object({ id: z.uuid(), email: z.string(), name: z.string() });
const Credentials = z.object({
  email: z.email().max(254).transform((e) => e.toLowerCase()),
  password: z.string().min(10).max(128),
});

export const authRoutes: FastifyPluginAsyncZod<{ pool: Pool; rateLimitMax: number }> = async (app, { pool, rateLimitMax }) => {
  const rateLimit = { max: rateLimitMax, timeWindow: '1 minute' };

  app.post('/register', {
    config: { rateLimit },
    schema: {
      tags: ['auth'],
      summary: 'Create a user account',
      body: Credentials.extend({ name: z.string().trim().min(1).max(100) }),
      response: { 201: UserOut },
    },
  }, async (req, reply) => {
    const passwordHash = await hash(req.body.password, ARGON2_OPTIONS);
    try {
      const { rows } = await pool.query<{ id: string; email: string; name: string }>(
        'INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id, email, name',
        [req.body.email, req.body.name, passwordHash],
      );
      return reply.status(201).send(rows[0]!);
    } catch (err) {
      if (pgErrorCode(err) === PgCodes.uniqueViolation) {
        throw new AppError(409, 'CONFLICT', 'An account with this email already exists');
      }
      throw err;
    }
  });

  app.post('/login', {
    config: { rateLimit },
    schema: {
      tags: ['auth'],
      summary: 'Exchange credentials for a bearer token',
      body: Credentials.extend({ password: z.string().min(1).max(128) }),
      response: { 200: z.object({ accessToken: z.string(), tokenType: z.literal('Bearer'), user: UserOut }) },
    },
  }, async (req) => {
    const { rows } = await pool.query<{ id: string; email: string; name: string; password_hash: string }>(
      'SELECT id, email, name, password_hash FROM users WHERE lower(email) = $1',
      [req.body.email],
    );
    const user = rows[0];
    const ok = await verify(user?.password_hash ?? (await getDummyHash()), req.body.password);
    if (!user || !ok) throw unauthorized('Invalid email or password');
    const accessToken = await app.jwt.sign({ sub: user.id });
    return { accessToken, tokenType: 'Bearer' as const, user: { id: user.id, email: user.email, name: user.name } };
  });

  app.get('/me', {
    onRequest: [app.authenticate],
    schema: {
      tags: ['auth'],
      summary: 'Current user and their organizations',
      security: [{ bearerAuth: [] }],
      response: {
        200: UserOut.extend({
          organizations: z.array(z.object({ id: z.uuid(), name: z.string(), slug: z.string(), role: z.enum(['admin', 'staff', 'client']) })),
        }),
      },
    },
  }, async (req) => {
    const userRes = await pool.query<{ id: string; email: string; name: string }>(
      'SELECT id, email, name FROM users WHERE id = $1', [req.user.sub]);
    const user = userRes.rows[0];
    if (!user) throw unauthorized('User no longer exists');
    const orgs = await pool.query<{ id: string; name: string; slug: string; role: 'admin' | 'staff' | 'client' }>(
      `SELECT o.id, o.name, o.slug, m.role FROM memberships m JOIN organizations o ON o.id = m.organization_id
       WHERE m.user_id = $1 ORDER BY o.name`, [user.id]);
    return { ...user, organizations: orgs.rows };
  });
};
