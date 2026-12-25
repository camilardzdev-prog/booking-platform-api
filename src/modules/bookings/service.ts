import type { PoolClient } from 'pg';
import { withTransaction, type Pool, type Queryable } from '../../lib/db.js';
import {
  PgCodes,
  conflict,
  forbidden,
  notFound,
  pgConstraint,
  errorCode,
  unprocessable,
} from '../../lib/errors.js';
import { requestHash } from '../../lib/request-hash.js';
import type { Role } from '../../lib/schemas.js';
import { ANY_MEMBER, STAFF_OR_ADMIN, requireRole } from '../../plugins/auth.js';

export interface Booking {
  id: string;
  organizationId: string;
  professionalId: string;
  serviceId: string;
  clientId: string;
  startsAt: string;
  endsAt: string;
  status: 'confirmed' | 'cancelled';
  notes: string | null;
}

export interface CreateBookingInput {
  professionalId: string;
  serviceId: string;
  startsAt: string;
  clientId?: string | undefined;
  notes?: string | undefined;
}

export interface BookingFilters {
  page: number;
  pageSize: number;
  from?: string | undefined;
  to?: string | undefined;
  professionalId?: string | undefined;
  status?: Booking['status'] | undefined;
}

export interface AvailabilityQuery {
  professionalId: string;
  serviceId: string;
  date: string;
  stepMinutes: number;
}

const utcIso = (column: string) =>
  `(rtrim(rtrim(to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), '0'), '.') || 'Z')`;
const BOOKING_COLUMNS = `id, organization_id AS "organizationId",
  professional_id AS "professionalId", service_id AS "serviceId", client_id AS "clientId",
  ${utcIso('starts_at')} AS "startsAt", ${utcIso('ends_at')} AS "endsAt", status, notes`;

/** The key and the booking share a transaction, so a failed attempt leaves the key unused. */
export async function createBooking(
  pool: Pool,
  userId: string,
  orgId: string,
  idempotencyKey: string,
  input: CreateBookingInput,
): Promise<{ booking: Booking; replayed: boolean }> {
  const fingerprint = requestHash(`POST /v1/organizations/${orgId}/bookings`, input);
  return withTransaction(pool, async (db) => {
    const role = await requireRole(db, userId, orgId, ANY_MEMBER);
    const clientId = await resolveClient(db, role, userId, orgId, input.clientId);
    const inserted = await db.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO NOTHING`,
      [userId, idempotencyKey, fingerprint],
    );
    if (!inserted.rowCount) {
      const booking = await findReplay(db, userId, idempotencyKey, fingerprint);
      return { booking, replayed: true };
    }
    const booking = await insertBooking(db, orgId, clientId, input);
    await db.query(
      `UPDATE idempotency_keys SET response_status = 201, response_body = $3
       WHERE user_id = $1 AND key = $2`,
      [userId, idempotencyKey, JSON.stringify(booking)],
    );
    return { booking, replayed: false };
  });
}

export async function listBookings(
  pool: Pool,
  userId: string,
  orgId: string,
  filters: BookingFilters,
) {
  const role = await requireRole(pool, userId, orgId, ANY_MEMBER);
  const { page, pageSize } = filters;
  const params: unknown[] = [orgId];
  const conditions = ['organization_id = $1'];
  const addCondition = (expression: string, value: unknown) => {
    if (value === undefined) return;
    params.push(value);
    conditions.push(`${expression} $${params.length}`);
  };
  addCondition('client_id =', role === 'client' ? userId : undefined);
  addCondition('starts_at >=', filters.from);
  addCondition('starts_at <', filters.to);
  addCondition('professional_id =', filters.professionalId);
  addCondition('status =', filters.status);
  const where = conditions.join(' AND ');
  const [count, bookings] = await Promise.all([
    pool.query<{ total: string }>(`SELECT count(*) AS total FROM bookings WHERE ${where}`, params),
    pool.query<Booking>(
      `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE ${where} ORDER BY starts_at, id
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize],
    ),
  ]);
  return { data: bookings.rows, meta: { page, pageSize, total: Number(count.rows[0]!.total) } };
}

export async function cancelBooking(
  pool: Pool,
  userId: string,
  orgId: string,
  bookingId: string,
): Promise<Booking> {
  return withTransaction(pool, async (db) => {
    const role = await requireRole(db, userId, orgId, ANY_MEMBER);
    const { rows } = await db.query<{ clientId: string; status: string; started: boolean }>(
      `SELECT client_id AS "clientId", status, starts_at <= now() AS started
       FROM bookings WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [bookingId, orgId],
    );
    const current = rows[0];
    if (!current || (role === 'client' && current.clientId !== userId)) throw notFound('Booking');
    if (current.status === 'cancelled') throw conflict('Booking is already cancelled');
    if (current.started) {
      throw unprocessable('VALIDATION_ERROR', 'Bookings that already started cannot be cancelled');
    }
    const cancelled = await db.query<Booking>(
      `UPDATE bookings SET status = 'cancelled', cancelled_at = now()
       WHERE id = $1 RETURNING ${BOOKING_COLUMNS}`,
      [bookingId],
    );
    return cancelled.rows[0]!;
  });
}

export async function getAvailability(
  pool: Pool,
  userId: string,
  orgId: string,
  query: AvailabilityQuery,
) {
  const { professionalId, serviceId, date, stepMinutes } = query;
  await requireRole(pool, userId, orgId, ANY_MEMBER);
  const duration = await findServiceDuration(pool, orgId, serviceId);
  await requireProfessional(pool, orgId, professionalId);
  const organization = await pool.query<{ timezone: string }>(
    'SELECT timezone FROM organizations WHERE id = $1',
    [orgId],
  );
  const timezone = organization.rows[0]!.timezone;
  // Stepping through instants keeps both occurrences of a repeated local hour.
  const { rows: slots } = await pool.query<{ startsAt: string; endsAt: string }>(
    `WITH candidates AS (
       SELECT slot AS starts_at, slot + make_interval(mins => $4) AS ends_at
       FROM working_hours wh,
            generate_series(($3::date + wh.start_time) AT TIME ZONE $1,
                            (($3::date + wh.end_time) AT TIME ZONE $1) - make_interval(mins => $4),
                            make_interval(mins => $5)) AS slot
       WHERE wh.professional_id = $2 AND wh.weekday = extract(isodow FROM $3::date)
         AND (slot AT TIME ZONE $1) >= $3::date + wh.start_time
         AND ((slot + make_interval(mins => $4)) AT TIME ZONE $1) <= $3::date + wh.end_time
     )
     SELECT ${utcIso('c.starts_at')} AS "startsAt", ${utcIso('c.ends_at')} AS "endsAt"
     FROM candidates c
     WHERE c.starts_at > now() AND NOT EXISTS (
       SELECT 1 FROM bookings b
       WHERE b.professional_id = $2 AND b.status = 'confirmed'
         AND tstzrange(b.starts_at, b.ends_at, '[)') && tstzrange(c.starts_at, c.ends_at, '[)')
     )
     ORDER BY c.starts_at`,
    [timezone, professionalId, date, duration, stepMinutes],
  );
  return { date, timezone, slots };
}

async function findReplay(
  db: PoolClient,
  userId: string,
  key: string,
  fingerprint: string,
): Promise<Booking> {
  const { rows } = await db.query<{ requestHash: string; booking: Booking | null }>(
    `SELECT request_hash AS "requestHash", response_body AS booking
     FROM idempotency_keys WHERE user_id = $1 AND key = $2`,
    [userId, key],
  );
  const stored = rows[0];
  if (stored && stored.requestHash !== fingerprint) {
    throw unprocessable(
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used with a different request',
    );
  }
  if (!stored?.booking) throw conflict('This Idempotency-Key is being processed, try again');
  return stored.booking;
}

async function resolveClient(
  db: PoolClient,
  role: Role,
  userId: string,
  orgId: string,
  requested = userId,
): Promise<string> {
  if (requested === userId) return userId;
  if (!STAFF_OR_ADMIN.includes(role)) throw forbidden('Clients can only book for themselves');
  const member = await db.query(
    'SELECT 1 FROM memberships WHERE organization_id = $1 AND user_id = $2',
    [orgId, requested],
  );
  if (!member.rowCount) {
    throw unprocessable('VALIDATION_ERROR', 'clientId is not a member of this organization');
  }
  return requested;
}

async function findServiceDuration(
  db: Queryable,
  orgId: string,
  serviceId: string,
): Promise<number> {
  const { rows } = await db.query<{ duration: number }>(
    `SELECT duration_minutes AS duration FROM services
     WHERE id = $1 AND organization_id = $2 AND active`,
    [serviceId, orgId],
  );
  if (!rows[0]) throw notFound('Service');
  return rows[0].duration;
}

async function requireProfessional(
  db: Queryable,
  orgId: string,
  professionalId: string,
): Promise<void> {
  const professional = await db.query(
    'SELECT 1 FROM professionals WHERE id = $1 AND organization_id = $2 AND active',
    [professionalId, orgId],
  );
  if (!professional.rowCount) throw notFound('Professional');
}

/**
 * Bookings of one professional take turns: simultaneous inserts for the same slot can deadlock
 * while PostgreSQL checks the exclusion constraint.
 */
async function lockProfessional(
  db: PoolClient,
  orgId: string,
  professionalId: string,
): Promise<void> {
  const professional = await db.query(
    `SELECT 1 FROM professionals WHERE id = $1 AND organization_id = $2 AND active
     FOR NO KEY UPDATE`,
    [professionalId, orgId],
  );
  if (!professional.rowCount) throw notFound('Professional');
}

async function insertBooking(
  db: PoolClient,
  orgId: string,
  clientId: string,
  input: CreateBookingInput,
): Promise<Booking> {
  const { professionalId, serviceId, startsAt, notes } = input;
  const duration = await findServiceDuration(db, orgId, serviceId);
  await lockProfessional(db, orgId, professionalId);
  const schedule = await db.query<{ inPast: boolean; withinHours: boolean }>(
    `WITH slot AS (
       SELECT $1::timestamptz AS starts_at,
              $1::timestamptz AT TIME ZONE o.timezone AS local_start,
              ($1::timestamptz + make_interval(mins => $2)) AT TIME ZONE o.timezone AS local_end
       FROM organizations o WHERE o.id = $3
     )
     SELECT slot.starts_at <= now() AS "inPast",
            EXISTS (
              SELECT 1 FROM working_hours wh
              WHERE wh.professional_id = $4
                AND wh.weekday = extract(isodow FROM slot.local_start)
                AND slot.local_start::time >= wh.start_time
                AND slot.local_end <= slot.local_start::date + wh.end_time
            ) AS "withinHours"
     FROM slot`,
    [startsAt, duration, orgId, professionalId],
  );
  const { inPast, withinHours } = schedule.rows[0]!;
  if (inPast) throw unprocessable('VALIDATION_ERROR', 'startsAt must be in the future');
  if (!withinHours) {
    throw unprocessable(
      'OUTSIDE_WORKING_HOURS',
      "The requested time is outside the professional's working hours",
    );
  }
  try {
    const { rows } = await db.query<Booking>(
      `INSERT INTO bookings
         (organization_id, professional_id, service_id, client_id, starts_at, ends_at, notes)
       VALUES ($1, $2, $3, $4, $5::timestamptz,
               $5::timestamptz + make_interval(mins => $6), $7)
       RETURNING ${BOOKING_COLUMNS}`,
      [orgId, professionalId, serviceId, clientId, startsAt, duration, notes ?? null],
    );
    return rows[0]!;
  } catch (err) {
    if (
      errorCode(err) === PgCodes.exclusionViolation &&
      pgConstraint(err) === 'bookings_no_overlap'
    ) {
      throw conflict(
        'The professional already has a booking that overlaps this time',
        'SLOT_UNAVAILABLE',
      );
    }
    throw err;
  }
}
