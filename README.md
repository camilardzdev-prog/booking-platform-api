# Booking Platform API

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/aurora-dark.webp">
  <img src="docs/images/aurora-light.webp" alt="Aurora interface: weekly agenda on a laptop and appointment booking on a phone">
</picture>

A REST API for scheduling appointments across independent businesses. Each organization manages its members,
services, professionals and weekly hours. Clients can book for themselves. Staff and admins can also book for other members.

The image shows Aurora, the reference interface for this API. The frontend is not part of this repository.

PostgreSQL rejects overlapping confirmed appointments for the same professional. A booking that ends at 11:00
leaves 11:00 available for the next client. The API checks membership and filters queries by organization.
Composite foreign keys keep the professional and service on a booking in the same organization.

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

## Problems fixed

| Problem | Solution |
|---------|----------|
| The API stopped when PostgreSQL closed an idle connection | The pool handles the error and opens a new connection |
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

No license has been chosen yet; all rights reserved by the author until one is added.

Made by Aemi Code.
