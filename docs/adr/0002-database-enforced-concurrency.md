# ADR 0002 — Prevent double booking in the database, not in application code

- Status: accepted (2026-12-18)

## Context
"Check availability, then insert" in application code is a race: two requests can both see the slot as free.
Fixes at the application level (row locks on the professional, SERIALIZABLE isolation with retries, Redis locks)
all add moving parts.

## Decision
A PostgreSQL `EXCLUDE USING gist` constraint on `(professional_id, tstzrange(starts_at, ends_at, '[)'))`, partial on
`status = 'confirmed'`. The API maps SQLSTATE `23P01` to `409 SLOT_UNAVAILABLE`.

## Consequences
- Correct under any number of API instances, with no Redis.
- Half-open ranges `[)` allow back-to-back bookings (10:00–11:00 then 11:00–12:00).
- Cancelling a booking frees the slot automatically because the constraint is partial.
- Requires the `btree_gist` extension (bundled with PostgreSQL contrib; available on managed providers).
