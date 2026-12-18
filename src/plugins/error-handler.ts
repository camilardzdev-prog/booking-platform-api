import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { AppError, PgCodes, pgErrorCode } from '../lib/errors.js';

interface ErrorBody {
  error: { code: string; message: string; details?: unknown; requestId: string };
}

/** Every error leaves the API with the same shape: { error: { code, message, details?, requestId } }. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((req, reply) => {
    const body: ErrorBody = { error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url} not found`, requestId: req.id } };
    return reply.status(404).send(body);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) => {
      const body: ErrorBody = { error: { code, message, requestId: req.id } };
      if (details !== undefined) body.error.details = details;
      return reply.status(status).send(body);
    };

    if (err instanceof AppError) {
      return send(err.statusCode, err.code, err.message, err.details);
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return send(400, 'VALIDATION_ERROR', 'Request validation failed', {
        location: err.validationContext,
        issues: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      });
    }
    if (err.statusCode === 429) {
      return send(429, 'RATE_LIMITED', 'Too many requests, slow down');
    }
    // Malformed UUIDs etc. that slipped past validation.
    if (pgErrorCode(err) === PgCodes.invalidTextRepresentation) {
      return send(400, 'VALIDATION_ERROR', 'Malformed identifier');
    }
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      // Fastify's own client errors (bad JSON, payload too large, unsupported media type).
      return send(err.statusCode, err.code ?? 'BAD_REQUEST', err.message);
    }
    if (isResponseSerializationError(err)) {
      req.log.error({ err, method: err.method, url: err.url }, 'response serialization failed');
    } else {
      req.log.error({ err }, 'unhandled error');
    }
    return send(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  });
}
