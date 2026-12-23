# ADR 0003 — Real PostgreSQL in tests, without requiring Docker

- Status: accepted (2026-12-18)

## Context
The booking rules need integration tests against real PostgreSQL, and Docker is not always available. Mocking the
database or using SQLite would not exercise exclusion constraints, `tstzrange` or timezone conversion.

## Decision
Tests start a disposable PostgreSQL 18 from the `embedded-postgres` npm package (official binaries, runs as the
current user) unless `TEST_DATABASE_URL` is set. CI sets it to a `postgres:18` service container.

## Consequences
- `npm test` works on a clean machine with only Node.js installed.
- The first run downloads ~30 MB of binaries via npm.
- CI and local runs exercise the same SQL on the same major version.
