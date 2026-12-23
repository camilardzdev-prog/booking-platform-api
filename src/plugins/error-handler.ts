import type { FastifyError, FastifyInstance } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';
import { AppError, INVALID_VALUE_CODES, pgErrorCode } from '../lib/errors.js';

interface ErrorBody {
  error: { code: string; message: string; details?: unknown; requestId: string };
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((req, reply) => {
    const body: ErrorBody = {
      error: {
        code: 'NOT_FOUND',
        message: `Route ${req.method} ${req.url} not found`,
        requestId: req.id,
      },
    };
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
        issues: err.validation.map((v: { instancePath: string; message?: string }) => ({
          path: v.instancePath,
          message: v.message,
        })),
      });
    }
    if (err.statusCode === 429) {
      return send(429, 'RATE_LIMITED', 'Too many requests, slow down');
    }
    if (INVALID_VALUE_CODES.has(pgErrorCode(err) ?? '')) {
      return send(400, 'VALIDATION_ERROR', 'The request contains an invalid value');
    }
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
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
