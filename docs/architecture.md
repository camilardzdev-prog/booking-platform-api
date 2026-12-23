# Architecture

## Request path

```mermaid
flowchart LR
  C[Client / Swagger UI] -->|HTTPS + Bearer JWT| F[Fastify]
  subgraph API process
    F --> H[helmet · rate limit · request id]
    H --> V[Zod validation]
    V --> A[authenticate JWT]
    A --> R[route handler]
    R --> Z[requireRole: membership lookup in DB]
    Z --> S[domain service]
    S --> E[central error handler]
  end
  S -->|pg pool, parameterised SQL| P[(PostgreSQL 18)]
```

## Data model

```mermaid
erDiagram
  users ||--o{ memberships : has
  users ||--o| password_resets : requests
  organizations ||--o{ memberships : has
  organizations ||--o{ invitations : issues
  organizations ||--o{ professionals : employs
  organizations ||--o{ services : offers
  professionals ||--o{ working_hours : "weekly, local time"
  professionals ||--o{ bookings : "EXCLUDE overlap"
  services ||--o{ bookings : for
  users ||--o{ bookings : client
  users ||--o{ idempotency_keys : sends
```

## Invariants and where they are enforced

| Invariant | Enforced by | Test |
|-----------|-------------|------|
| A professional never has two overlapping confirmed bookings | `EXCLUDE USING gist (professional_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&) WHERE status = 'confirmed'` | `bookings.test.ts` — 10 concurrent requests, exactly one 201 |
| Booking, professional and service belong to the same organization | Composite foreign keys `(organization_id, professional_id)` and `(organization_id, service_id)` | `tenancy.test.ts` — raw SQL insert rejected with 23503 |
| Users only see organizations they belong to | `requireRole()` on every org-scoped route; non-members get 404 | `tenancy.test.ts` |
| Accounts belong to the owner of the email address | Hashed single-use registration code sent by email | `auth.test.ts` |
| A password reset ends earlier sessions | `users.session_version` is compared with the token on every request | `password-reset.test.ts` |
| Nobody joins an organization without consent | Hashed single-use invitation token, accepted by the invited email | `invitations.test.ts` |
| A retried POST creates at most one booking | `idempotency_keys` row inserted in the same transaction as the booking | `bookings.test.ts` — sequential and concurrent retries |
| Booking falls inside working hours in the org's timezone | SQL using `AT TIME ZONE organizations.timezone` (PostgreSQL tz database handles DST) | `timezone.test.ts` — US DST change 2030-03-10 |
| End times are computed server-side | `ends_at = starts_at + service.duration_minutes` in the INSERT | `bookings.test.ts` |
| Working-hour blocks do not overlap | `EXCLUDE` on `(professional_id, weekday, time range)` | covered via 422 mapping |

## Idempotency flow

```mermaid
sequenceDiagram
  participant C as Client
  participant API
  participant DB as PostgreSQL
  C->>API: POST /bookings (Idempotency-Key: K)
  API->>DB: BEGIN, check membership and permission to book for client
  API->>DB: INSERT idempotency_keys(K, hash) ON CONFLICT DO NOTHING
  alt key is new
    API->>DB: validate hours, INSERT booking
    API->>DB: UPDATE idempotency_keys SET response
    API->>DB: COMMIT
    API-->>C: 201 booking
  else key exists (a concurrent insert waits for the first COMMIT)
    API->>DB: SELECT stored hash + response
    API-->>C: 201 same booking + Idempotent-Replayed: true<br/>or 422 if the body differs
  end
```

If the booking fails (e.g. 409), the transaction rolls back, the key row disappears with it, and a later retry with the
same key is processed normally.
