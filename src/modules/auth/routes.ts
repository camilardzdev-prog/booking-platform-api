import { Algorithm, hash, verify } from '@node-rs/argon2';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { withTransaction, type Pool } from '../../lib/db.js';
import { notFound, unauthorized } from '../../lib/errors.js';
import type { Mailer } from '../../lib/mailer.js';
import { createToken, hashToken } from '../../lib/tokens.js';
import { DEMO_PASSWORD } from '../../demo.js';
import { Email, RoleEnum, bearerSecurity, errorResponses, text } from '../../lib/schemas.js';

const REGISTRATION_MINUTES = 30;
const RESET_MINUTES = 30;
const RESEND_SECONDS = 60;
const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};
const Password = z.string().min(10).max(128);
const UserOut = z.object({ id: z.uuid(), email: z.string(), name: z.string() });
const OrganizationOut = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  role: RoleEnum,
});
type User = z.infer<typeof UserOut>;

interface AuthRouteOptions {
  pool: Pool;
  mailer: Mailer;
  rateLimitMax: number;
}

export const authRoutes: FastifyPluginAsyncZod<AuthRouteOptions> = async (
  app,
  { pool, mailer, rateLimitMax },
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
        summary: 'Request an account. The answer never reveals whether the email is in use.',
        body: z.object({ email: Email }),
        response: { 202: z.object({ message: z.string() }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { email } = req.body;
      const token = createToken();
      const requested = await pool.query(
        `INSERT INTO registrations (email, token_hash, expires_at)
         VALUES ($1, $2, now() + make_interval(mins => $3))
         ON CONFLICT (email) DO UPDATE
         SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, sent_at = now()
         WHERE registrations.sent_at < now() - make_interval(secs => $4)`,
        [email, hashToken(token), REGISTRATION_MINUTES, RESEND_SECONDS],
      );
      if (requested.rowCount) {
        const account = await pool.query('SELECT 1 FROM users WHERE lower(email) = $1', [email]);
        try {
          await mailer.send(
            account.rowCount
              ? {
                  to: email,
                  subject: 'You already have an account',
                  text: 'Someone tried to register with this email address. You can sign in as usual.',
                }
              : {
                  to: email,
                  subject: 'Confirm your email address',
                  text: `Use this code within ${REGISTRATION_MINUTES} minutes to create your account.\n\nRegistration code: ${token}`,
                },
          );
        } catch (err) {
          // Allows an immediate retry.
          await pool.query('DELETE FROM registrations WHERE token_hash = $1', [hashToken(token)]);
          throw err;
        }
      }
      return reply.status(202).send({ message: 'Check your email to continue' });
    },
  );

  app.post(
    '/register/complete',
    {
      config: { rateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Create the account with the code received by email',
        body: z.object({
          token: z.string().min(1).max(100),
          name: text(1, 100),
          password: Password,
        }),
        response: { 201: UserOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { token, name, password } = req.body;
      const user = await withTransaction(pool, async (db) => {
        const confirmed = await db.query<{ email: string }>(
          'DELETE FROM registrations WHERE token_hash = $1 AND expires_at > now() RETURNING email',
          [hashToken(token)],
        );
        const email = confirmed.rows[0]?.email;
        if (!email) throw notFound('Registration');
        const { rows } = await db.query<User>(
          `INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3)
           RETURNING id, email, name`,
          [email, name, await hash(password, ARGON2_OPTIONS)],
        );
        return rows[0]!;
      });
      return reply.status(201).send(user);
    },
  );

  app.post(
    '/login',
    {
      config: { rateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Exchange credentials for a bearer token',
        body: z.object({
          email: Email,
          password: z
            .string()
            .min(1)
            .max(128)
            .meta({ examples: [DEMO_PASSWORD] }),
        }),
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
      const { rows } = await pool.query<User & { passwordHash: string; version: number }>(
        `SELECT id, email, name, password_hash AS "passwordHash", session_version AS version
         FROM users WHERE lower(email) = $1`,
        [req.body.email],
      );
      const user = rows[0];
      const valid = await verify(user?.passwordHash ?? dummyHash, req.body.password);
      if (!user || !valid) throw unauthorized('Invalid email or password');
      return {
        accessToken: app.jwt.sign({ sub: user.id, version: user.version }),
        tokenType: 'Bearer' as const,
        user: { id: user.id, email: user.email, name: user.name },
      };
    },
  );

  app.post(
    '/password/forgot',
    {
      config: { rateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Request a password reset. The answer never reveals whether the email is in use.',
        body: z.object({ email: Email }),
        response: { 202: z.object({ message: z.string() }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { email } = req.body;
      const token = createToken();
      const requested = await pool.query(
        `INSERT INTO password_resets (user_id, token_hash, expires_at)
         SELECT id, $2, now() + make_interval(mins => $3) FROM users WHERE lower(email) = $1
         ON CONFLICT (user_id) DO UPDATE
         SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, sent_at = now()
         WHERE password_resets.sent_at < now() - make_interval(secs => $4)`,
        [email, hashToken(token), RESET_MINUTES, RESEND_SECONDS],
      );
      if (requested.rowCount) {
        // Not awaited: the response time would reveal that the account exists.
        mailer
          .send({
            to: email,
            subject: 'Reset your password',
            text: `Use this code within ${RESET_MINUTES} minutes to choose a new password. Ignore this message if you did not ask for it.\n\nReset code: ${token}`,
          })
          .catch(async (err: unknown) => {
            req.log.error({ err }, 'password reset email failed');
            await pool.query('DELETE FROM password_resets WHERE token_hash = $1', [
              hashToken(token),
            ]);
          })
          .catch((err: unknown) => req.log.error({ err }, 'password reset cleanup failed'));
      }
      return reply
        .status(202)
        .send({ message: 'If the account exists, you will receive an email' });
    },
  );

  app.post(
    '/password/reset',
    {
      config: { rateLimit },
      schema: {
        tags: ['auth'],
        summary: 'Set a new password with the emailed code and end every session',
        body: z.object({ token: z.string().min(1).max(100), password: Password }),
        response: { 204: z.null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { token, password } = req.body;
      await withTransaction(pool, async (db) => {
        const confirmed = await db.query<{ userId: string }>(
          `DELETE FROM password_resets WHERE token_hash = $1 AND expires_at > now()
           RETURNING user_id AS "userId"`,
          [hashToken(token)],
        );
        const userId = confirmed.rows[0]?.userId;
        if (!userId) throw notFound('Password reset');
        await db.query(
          `UPDATE users SET password_hash = $2, session_version = session_version + 1
           WHERE id = $1`,
          [userId, await hash(password, ARGON2_OPTIONS)],
        );
      });
      return reply.status(204).send(null);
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
