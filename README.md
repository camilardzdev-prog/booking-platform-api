# Booking Platform API

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/aurora-dark.webp">
  <img src="docs/images/aurora-light.webp" alt="Aurora interface: weekly agenda on a laptop and appointment booking on a phone">
</picture>

[![CI](https://github.com/camilardzdev-prog/booking-platform-api/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/camilardzdev-prog/booking-platform-api/actions/workflows/ci.yml)
[![Security](https://github.com/camilardzdev-prog/booking-platform-api/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/camilardzdev-prog/booking-platform-api/actions/workflows/security.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A REST API for businesses that take appointments, such as salons, barbershops and clinics. Each business manages its own
team, services, opening hours and clients.

**Built with** TypeScript, Node.js, Fastify, PostgreSQL, Zod, Vitest, Docker and GitHub Actions.

## Highlights

- **No double bookings.** A PostgreSQL constraint rejects overlapping appointments, even when requests arrive together.
- **Separate data per business.** Every request checks membership, and foreign keys stop records from mixing.
- **Safe retries.** Repeating a request with the same `Idempotency-Key` returns the first booking instead of a new one.
- **Correct local times.** Opening hours follow each business's timezone, including daylight saving changes.
- **Accounts confirmed by email.** Argon2id passwords, invitations, password reset and roles for admins, staff and clients.
- **Tested on real PostgreSQL.** The tests cover concurrency, permissions and timezones, and run on every push.

The image shows Aurora, the reference interface for this API. The frontend is not part of this repository.

## Local development

Use Node.js 24 and run `npm ci`. Start PostgreSQL 18 with `npm run db:local` in a separate terminal.
The data directory is `.pgdata`. Stop the server with Ctrl+C.

From PowerShell, run the following in the project directory. The generated secret lasts for this session.

```powershell
$env:DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:54329/booking'
$env:JWT_SECRET = node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
npm run migrate
npm run seed
npm run dev
```

Without `SMTP_URL`, registration, password reset and invitation emails are printed in the API console.

Open [Swagger UI](http://127.0.0.1:3000/docs). Use the seed command only with a local demo database.

### Docker Compose

Copy `.env.example` to `.env`, set a random `JWT_SECRET` and run `docker compose up --build`.
Compose runs migrations before the API starts. It uses a separate database on port 5432 and binds both
published ports to localhost. Emails arrive in [Mailpit](http://127.0.0.1:8025). The npm scripts above read the process environment directly.

## Demo accounts (fictitious)

After `npm run seed`:

| Email | Role |
|-------|------|
| `admin@aurora.test` | admin of *Estudio Aurora* |
| `staff@aurora.test` | staff of *Estudio Aurora* |
| `client@aurora.test` | client of *Estudio Aurora* and *Barbería Norte* |
| `admin@norte.test` | admin of *Barbería Norte* |

Password: `demo-password-2027` (or the value of `SEED_DEMO_PASSWORD` when seeding). These accounts exist only in your local database.

### Example using Bash, curl and jq

```bash
B=http://127.0.0.1:3000
TOKEN=$(curl -s -X POST $B/v1/auth/login -H 'content-type: application/json' \
  -d '{"email":"client@aurora.test","password":"demo-password-2027"}' | jq -r .accessToken)
curl -s $B/v1/auth/me -H "authorization: Bearer $TOKEN" | jq
# then: GET  /v1/organizations/{orgId}/availability?professionalId=...&serviceId=...&date=YYYY-MM-DD
#       POST /v1/organizations/{orgId}/bookings  (header Idempotency-Key: any-unique-string)
```

Or open `/docs`, click **Authorize** and paste the token.

## API overview

The business endpoints below use the prefix `/v1`. Full contract: [`openapi.json`](openapi.json) (regenerate with `npm run openapi`; CI fails if it is stale).

| Method | Path | Who |
|--------|------|-----|
| POST | `/auth/register`, `/auth/register/complete`, `/auth/login` | anyone (rate-limited) |
| POST | `/auth/password/forgot`, `/auth/password/reset` | anyone (rate-limited) |
| GET | `/auth/me` | authenticated |
| POST | `/organizations` | authenticated (becomes admin) |
| GET | `/organizations/{orgId}` | member |
| GET | `/organizations/{orgId}/members` | admin, staff (clients only) |
| PATCH / DELETE | `/organizations/{orgId}/members/{userId}` | admin |
| POST / GET | `/organizations/{orgId}/invitations` | admin |
| DELETE | `/organizations/{orgId}/invitations/{id}` | admin |
| POST | `/invitations/accept` | invited user |
| POST / GET | `/organizations/{orgId}/professionals` | admin / member |
| PATCH | `/organizations/{orgId}/professionals/{id}` | admin |
| PUT / GET | `/organizations/{orgId}/professionals/{id}/working-hours` | admin / member |
| POST / GET | `/organizations/{orgId}/services` | admin / member |
| PATCH | `/organizations/{orgId}/services/{id}` | admin |
| GET | `/organizations/{orgId}/availability` | member |
| POST / GET | `/organizations/{orgId}/bookings` | member (clients see only their own) |
| POST | `/organizations/{orgId}/bookings/{id}/cancel` | owner client, staff, admin |

Example error response

```json
{ "error": { "code": "SLOT_UNAVAILABLE", "message": "...", "requestId": "...", "details": {} } }
```

## Implementation

- [Bookings](src/modules/bookings/service.ts) calculates end times from service duration. A retry checks
  current permissions before reading the saved response. Reusing a key for another payload returns 422.
- [Memberships](src/modules/organizations/routes.ts) serializes role changes and removals per organization.
- [Registration](src/modules/auth/routes.ts) emails a single-use code valid for 30 minutes. The account is created only
  when that code comes back with a name and a password.
- Password reset emails a single-use code valid for 30 minutes. Changing the password ends every open session.
- [Invitations](src/modules/invitations/routes.ts) email a single-use code valid for seven days. It only works from an
  account with the invited address.
- [Database schema](migrations/001_init.sql) defines the range constraints and foreign keys.
- [Architecture](docs/architecture.md) covers the data model and retry sequence. See also the [decision records](docs/adr/).

## Booking across daylight saving transitions

Availability advances in elapsed minutes between opening and closing instants. A New York shift from midnight to 04:00 offers three one-hour appointments on March 10, 2030 and five on November 3. Each has a distinct UTC start. The response preserves fractional seconds when present.

Run `npm test -- tests/integration/timezone.test.ts` with TEST_DATABASE_URL unset to use disposable PostgreSQL. The regression test books every returned slot and compares the saved timestamps with availability.

## Online demo

[render.yaml](render.yaml) deploys the API on Render's free plan with a PostgreSQL database from Neon.

1. Create a Neon project with PostgreSQL 18 and copy its direct connection string, with connection pooling turned off.
2. Open [Deploy to Render](https://render.com/deploy?repo=https://github.com/camilardzdev-prog/booking-platform-api) and paste it as `DATABASE_URL`.

`DEMO_MODE` opens the demo accounts to visitors, disables email and restores the fictitious data on every start and every
24 hours. Never enable it with real data. A free service sleeps after 15 minutes, so the first visit takes about a minute.

## Deployment settings

- Leave `TRUSTED_PROXIES` empty for direct connections. Behind a reverse proxy, list only its IP addresses,
  separated by commas. Configure the proxy to replace incoming forwarding headers.
- In production, set `METRICS_TOKEN` to a separate random secret and use bearer authentication for
  `/metrics`. Without it the endpoint returns 404. In development and tests, local access is enabled by default.
- Use `/health/live` for liveness and `/health/ready` to check connectivity to PostgreSQL.
- Request limits apply per process. Multiple replicas need a shared counter for a deployment-wide limit.
- Idempotency keys and their stored responses are deleted after 24 hours.
- `JWT_EXPIRES_IN` needs a number and a unit, such as `15m` or `1h`.
- `SMTP_URL` is required in production. Set `MAIL_FROM` to a sender your provider accepts.

## Problems and solutions

### Main challenges

**Two clients could book the same time.** Checking availability and then saving leaves a gap in which another request can
take the slot. PostgreSQL now makes the decision: an exclusion constraint accepts one booking and the API answers 409 to
the other. See the [decision record](docs/adr/0002-database-enforced-concurrency.md).

**Some simultaneous bookings answered 500.** Requests for the same slot could block each other while PostgreSQL checked
the constraint. The slot was never booked twice, but the other clients received the wrong error. Bookings for the same
professional now take turns before reaching the constraint.

**Clock changes produced confusing schedules.** When daylight saving starts or ends, a local hour disappears or happens
twice. Availability advances in real elapsed time and every slot has its own UTC start, so none is lost or duplicated.

**A lost response could create a second booking.** A client that retries cannot know whether the first attempt worked. The
`Idempotency-Key` header links both attempts, and the retry receives the original booking.

**A dropped database connection stopped the API.** Closing an idle connection raised an error that nothing handled, and
Node.js ended the process. The pool now handles it and opens a new connection.

**Tests passed but the command failed on Windows.** The system still held the temporary database files for a moment after
PostgreSQL stopped, so deleting them failed. The cleanup now retries.

**Automatic dependency updates failed.** `typescript-eslint` does not support TypeScript 7 yet. Dependabot now skips that
version, and its updates complete again.

### Fixed during the security and code review

| Problem | Solution |
|---------|----------|
| Registration revealed which emails had an account | The same answer for every email, with the details sent by email |
| Anyone could register an address they did not own | The account needs a code sent to that address |
| A forgotten password could not be recovered | Emailed reset code that also ends earlier sessions |
| An admin could add people without consent and read their names | Emailed invitations that the person accepts |
| Members could not be removed, nor catalog entries deactivated | New endpoints that keep existing bookings |
| Staff could not find the client they were booking for | Staff can list clients, but not other staff |
| A forged `X-Forwarded-For` header exposed `/metrics` and avoided the login limit | Only configured proxies are trusted |
| Two admins could demote each other at the same time | Role changes are serialized per organization |
| Out-of-range dates and NUL characters returned 500 | They are rejected with 400 |
| `JWT_EXPIRES_IN=3600` created tokens that lasted four seconds | The value needs a unit |
| Idempotency keys kept client notes forever | They are deleted after 24 hours |
| Releases were published without running the tests | The release waits for the full CI job |

Each fix in the API has a regression test. Refresh tokens are not implemented yet.

## Verification

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm run openapi
```

Tests use a disposable PostgreSQL instance by default. Only set `TEST_DATABASE_URL` for a dedicated test
database. The suite applies migrations and writes fixtures.

## License

Released under the [MIT license](LICENSE).

Made by Aemi Code.
