# Booking Platform API

A multi-tenant REST API for appointment booking (hair salons, barbershops, clinics). Each business is an
**organization** with its own professionals, services, opening hours and clients. The API guarantees that
**a professional can never be double-booked**, even under concurrent requests, and that **one organization can
never see or change another's data**.

> Portfolio project. All businesses, people and emails in the demo data are fictitious.

## The problem

Booking systems fail in two expensive ways:

1. **Double bookings.** Two customers click "book 10:00" at the same moment. Code that checks availability and then
   inserts has a race window, and both bookings succeed.
2. **Tenant leaks.** One business can read another's customers by guessing an id.

This API closes both at the database layer and proves it with tests that run against real PostgreSQL.

## Features

- Registration and login (Argon2id password hashing, JWT bearer tokens)
- Organizations with role-based membership: `admin`, `staff`, `client`
- Professionals, services and weekly working hours (defined in the organization's local time)
- Availability search: free slots for a professional + service on a local date
- Bookings: create (idempotent), list (paginated, filterable), cancel
- Overlap prevention with a PostgreSQL exclusion constraint
- `Idempotency-Key` support with request fingerprinting
- UTC on the wire; working hours evaluated in the organization's IANA timezone (DST-safe)
- Uniform error format, Zod validation, rate limiting, security headers, structured JSON logs with request ids
- OpenAPI 3.1 document and Swagger UI at `/docs`
- Health probes: `/health/live`, `/health/ready`
- Prometheus metrics at `/metrics` (route-pattern labels, booking counters, DB pool; token-protected) and optional OpenTelemetry tracing
- Security pipeline: CodeQL, Trivy, `npm audit`; signed release to GHCR with SBOM and provenance (see [booking-devsecops](../booking-devsecops))

## Architecture

```mermaid
flowchart LR
  C[Client] -->|Bearer JWT| F[Fastify 5]
  F --> V[Zod validation] --> A[Auth + role check] --> S[Domain service]
  S -->|parameterised SQL| P[(PostgreSQL 18)]
  P -. "EXCLUDE overlap<br/>composite FKs" .-> P
```

More detail, including the data model, the invariant table and the idempotency sequence diagram:
[docs/architecture.md](docs/architecture.md). Decisions: [docs/adr/](docs/adr/).

## Tech stack and why

| Choice | Why |
|--------|-----|
| **Node.js 24 LTS + TypeScript (strict, `noUncheckedIndexedAccess`)** | Current LTS line; strict types catch null and index mistakes at compile time. |
| **Fastify 5** | Small, fast, schema-first. Less abstraction than NestJS keeps the path from HTTP to SQL easy to review ([ADR 0001](docs/adr/0001-fastify-and-sql-migrations.md)). |
| **Zod 4 + fastify-type-provider-zod** | One schema gives runtime validation, TypeScript types and the OpenAPI document. |
| **PostgreSQL 18 + plain SQL migrations** | Exclusion constraints over `tstzrange` and timezone math are native SQL ([ADR 0002](docs/adr/0002-database-enforced-concurrency.md)). |
| **`pg`** | Direct, parameterised queries; no ORM layer to fight for range types. |
| **@node-rs/argon2** | Argon2id with OWASP baseline parameters (m=19 MiB, t=2, p=1). |
| **Vitest** | Fast TypeScript test runner; integration tests use Fastify's `inject` (no open port needed). |
| **embedded-postgres** (dev only) | Real PostgreSQL in tests without Docker ([ADR 0003](docs/adr/0003-local-postgres-without-docker.md)). |

## Getting started

Requirements: **Node.js 22 or newer**. Docker is optional.

```bash
npm ci
cp .env.example .env          # then set JWT_SECRET to a long random string
```

### Option A — without Docker

```bash
npm run db:local              # terminal 1: PostgreSQL 18 on port 54329, data in ./.pgdata
npm run migrate               # terminal 2
npm run seed
npm run dev                   # http://127.0.0.1:3000/docs
```

`npm run migrate`, `seed` and `dev` read `DATABASE_URL` from the environment. On Linux/macOS: `export $(grep -v '^#' .env | xargs)`;
in PowerShell set `$env:DATABASE_URL` and `$env:JWT_SECRET`.

### Option B — Docker Compose

```bash
JWT_SECRET=$(openssl rand -base64 48) docker compose up --build
docker compose run --rm api node dist/migrate-cli.js   # migrations also run automatically on `up`
```

> The Compose file and Dockerfile were written for this project but **have not been run** on the development machine,
> which has no Docker. CI builds and tests without Docker; see Known limitations.

## Demo accounts (fictitious)

After `npm run seed`:

| Email | Role |
|-------|------|
| `admin@aurora.test` | admin of *Estudio Aurora* |
| `staff@aurora.test` | staff of *Estudio Aurora* |
| `client@aurora.test` | client of *Estudio Aurora* and *Barbería Norte* |
| `admin@norte.test` | admin of *Barbería Norte* |

Password: `demo-password-2027` (or the value of `SEED_DEMO_PASSWORD` when seeding). These accounts exist only in your local database.

### Try it

```bash
B=http://127.0.0.1:3000
TOKEN=$(curl -s -X POST $B/v1/auth/login -H 'content-type: application/json' \
  -d '{"email":"client@aurora.test","password":"demo-password-2027"}' | jq -r .accessToken)
curl -s $B/v1/auth/me -H "authorization: Bearer $TOKEN" | jq
# then: GET  /v1/organizations/{orgId}/availability?professionalId=…&serviceId=…&date=YYYY-MM-DD
#       POST /v1/organizations/{orgId}/bookings  (header Idempotency-Key: any-unique-string)
```

Or open `/docs`, click **Authorize** and paste the token.

## API overview

All routes are under `/v1`. Full contract: [`openapi.json`](openapi.json) (regenerate with `npm run openapi`; CI fails if it is stale).

| Method | Path | Who |
|--------|------|-----|
| POST | `/auth/register`, `/auth/login` | anyone (rate-limited) |
| GET | `/auth/me` | authenticated |
| POST | `/organizations` | authenticated (becomes admin) |
| GET | `/organizations/{orgId}` | member |
| GET / PUT | `/organizations/{orgId}/members` | admin |
| POST / GET | `/organizations/{orgId}/professionals` | admin / member |
| PUT / GET | `/organizations/{orgId}/professionals/{id}/working-hours` | admin / member |
| POST / GET | `/organizations/{orgId}/services` | admin / member |
| GET | `/organizations/{orgId}/availability` | member |
| POST / GET | `/organizations/{orgId}/bookings` | member (clients see only their own) |
| POST | `/organizations/{orgId}/bookings/{id}/cancel` | owner client, staff, admin |

Error format, for every error:

```json
{ "error": { "code": "SLOT_UNAVAILABLE", "message": "…", "requestId": "…", "details": {} } }
```

## Tests

```bash
npm test          # unit + integration; starts a throwaway PostgreSQL 18 automatically
npm run typecheck
```

Set `TEST_DATABASE_URL` to use an existing server instead (CI does this with a `postgres:18` service).

What the integration tests prove (all against real PostgreSQL):

- 10 concurrent requests for the same slot → exactly one `201`, nine `409`, one row in the table
- Overlap rejected; back-to-back bookings allowed
- Working hours enforced at exact boundaries and in the organization's timezone, across a US DST change
- Idempotency: sequential replay, 5 concurrent retries with one key, key reuse with a different body (`422`), failed first attempt does not burn the key
- Cross-tenant reads/writes return `404`; foreign services rejected; schema-level composite FKs reject mismatched org data
- Role checks read from the DB, so a demotion takes effect immediately
- Uniform error shape, validation errors, timing-safe login failure messages

**Latest local run (2026-12-18, Windows 11, Node 24.19, PostgreSQL 18.7 embedded):** 7 files, 40 tests, all passing.
As a sanity check, the overlap constraint was temporarily removed: 3 booking tests failed as expected, then it was restored.
CI has not run yet because the repository has not been pushed.

## Engineering decisions

- **The database is the source of truth for invariants.** Overlap, cross-tenant consistency and working-hour overlap
  are constraints, not `if` statements. Application checks exist only to return friendlier errors.
- **404, not 403, for other tenants.** Answering 403 would confirm that an organization id exists.
- **Roles from the database on every request**, not from JWT claims, so revoking access does not wait for token expiry.
- **Server-computed end times and prices.** Clients send a start time and a service id; the server derives the rest.
- **Idempotency in the same transaction as the write**, so a crash can never leave a stored "success" without a booking.
- **Times:** `timestamptz` in UTC; opening hours are local `time` values interpreted with `AT TIME ZONE` using the
  organization's IANA zone. PostgreSQL's tz database handles DST.

## Known limitations

- No refresh tokens, email verification or password reset.
- Rate limiting is in-memory per instance. With several replicas, move it to Redis (the guide suggests Redis only when state must be shared).
- Offset pagination; keyset pagination would scale better on large booking tables.
- Idempotency keys are never purged; a scheduled `DELETE … WHERE created_at < now() - interval '24 hours'` is needed in production.
- No load test yet (k6 is listed as optional in the plan).
- Dockerfile and Compose not executed locally (no Docker on the dev machine).

## Possible improvements

- k6 load test with documented p95 and error rate
- Booking reschedule endpoint (cancel + create in one transaction)
- Per-organization cancellation policy (e.g. not within 24 h)
- Canary releases driven by per-version error ratio (see the deploy drill in `booking-devsecops`)

## Interview questions this project can answer

1. Why does "check availability, then insert" fail under concurrency, and what are three ways to fix it? Why did you pick an exclusion constraint?
2. What does `'[)'` mean in `tstzrange`, and what would break with `'[]'`?
3. How does your idempotency implementation behave if two requests with the same key arrive at the same time? If the first one fails?
4. Why return 404 instead of 403 for another tenant's organization?
5. A salon in New York opens at 09:00. What UTC time is that in January and in July, and where in your code is that decided?
6. Why are roles read from the database instead of the JWT? What is the cost?
7. Why Argon2id, and what do `m`, `t` and `p` control?
8. How would you add Row-Level Security in PostgreSQL as a second line of defence?
9. What changes if you run three API replicas behind a load balancer?

## License

No license has been chosen yet; all rights reserved by the author until one is added.
