import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import { DEMO_EMAILS, DEMO_PASSWORD } from './demo.js';
import type { Pool } from './lib/db.js';
import type { Mailer } from './lib/mailer.js';
import { authRoutes } from './modules/auth/routes.js';
import { bookingRoutes } from './modules/bookings/routes.js';
import { catalogRoutes } from './modules/catalog/routes.js';
import { invitationRoutes } from './modules/invitations/routes.js';
import { organizationRoutes } from './modules/organizations/routes.js';
import { authPlugin } from './plugins/auth.js';
import { metricsPlugin } from './plugins/metrics.js';
import { registerErrorHandler } from './plugins/error-handler.js';

const DESCRIPTION =
  "Multi-tenant appointment booking API. All times are UTC on the wire; working hours are defined in each organization's timezone.";
const DEMO_DESCRIPTION = `${DESCRIPTION}\n\n**Public demo.** Sign in with ${DEMO_EMAILS.join(', ')} and the password \`${DEMO_PASSWORD}\`, then paste the token in Authorize. The data is fictitious and is restored regularly. Do not enter personal information. The demo does not send email.`;

export interface BuildOptions {
  config: Config;
  pool: Pool;
  mailer: Mailer;
}

export async function buildApp({ config, pool, mailer }: BuildOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      redact: {
        paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.password_hash'],
        censor: '[REDACTED]',
      },
    },
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(incoming)
        ? incoming
        : randomUUID();
    },
    bodyLimit: 64 * 1024,
    trustProxy: config.TRUSTED_PROXIES.length ? config.TRUSTED_PROXIES : false,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandler(app);

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  await app.register(helmet, {
    // Swagger UI needs inline styles.
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
      },
    },
    hsts: config.NODE_ENV === 'production',
  });
  await app.register(rateLimit, {
    global: true,
    max: config.RATE_LIMIT_MAX,
    timeWindow: '1 minute',
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Booking Platform API',
        version: '1.0.0',
        description: config.DEMO_MODE ? DEMO_DESCRIPTION : DESCRIPTION,
      },
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
      tags: [
        { name: 'auth' },
        { name: 'organizations' },
        { name: 'invitations' },
        { name: 'catalog' },
        { name: 'bookings' },
        { name: 'health' },
      ],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  await app.register(authPlugin, {
    pool,
    secret: config.JWT_SECRET,
    expiresIn: config.JWT_EXPIRES_IN,
  });
  await app.register(metricsPlugin, {
    pool,
    token: config.METRICS_TOKEN,
    allowLocal: config.NODE_ENV !== 'production',
  });

  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));
  app.get(
    '/health/live',
    { schema: { tags: ['health'], summary: 'Liveness probe' } },
    async () => ({ status: 'ok' }),
  );
  app.get(
    '/health/ready',
    { schema: { tags: ['health'], summary: 'Readiness probe (checks the database)' } },
    async (_req, reply) => {
      try {
        await pool.query('SELECT 1');
        return { status: 'ok' };
      } catch {
        return reply.status(503).send({ status: 'unavailable' });
      }
    },
  );

  await app.register(authRoutes, {
    prefix: '/v1/auth',
    pool,
    mailer,
    rateLimitMax: config.AUTH_RATE_LIMIT_MAX,
  });
  await app.register(organizationRoutes, { prefix: '/v1/organizations', pool });
  await app.register(invitationRoutes, {
    prefix: '/v1',
    pool,
    mailer,
    rateLimitMax: config.AUTH_RATE_LIMIT_MAX,
  });
  await app.register(catalogRoutes, { prefix: '/v1/organizations', pool });
  await app.register(bookingRoutes, { prefix: '/v1/organizations', pool });

  return app;
}
