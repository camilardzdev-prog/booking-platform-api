# ADR 0001 — Fastify with plain SQL migrations

- Status: accepted (2026-12-18)

## Context
The core business rule is "no overlapping bookings for the same professional", under concurrency. The options
considered were NestJS + Prisma (the guide's first suggestion) and Fastify + SQL migrations (the guide's alternative).

## Decision
Fastify 5 + Zod (validation and OpenAPI) + `pg` with hand-written SQL migrations.

## Consequences
- The overlap rule lives in the database as an exclusion constraint over `tstzrange`, which Prisma's schema language
  cannot express without raw SQL migrations anyway.
- Fewer layers between the HTTP route and the SQL that enforces the rule; easier to review.
- No ORM type generation: row types are declared next to each query. Acceptable at this size; revisit if the
  schema grows past ~20 tables.
- A small migration runner (`src/lib/migrate.ts`, ~40 lines, advisory-locked) replaces an external tool.
