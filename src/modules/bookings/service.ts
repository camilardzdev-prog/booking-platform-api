import type pg from 'pg';
import { withTransaction, type Pool } from '../../lib/db.js';
import { AppError, PgCodes, conflict, notFound, pgConstraint, pgErrorCode, unprocessable } from '../../lib/errors.js';
import { requestHash } from '../../lib/request-hash.js';
import { STAFF_OR_ADMIN, requireRole, type Role } from '../../plugins/auth.js';

export interface BookingRow {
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

const BOOKING_COLUMNS = `id, organization_id AS "organizationId", professional_id AS "professionalId",
  service_id AS "serviceId", client_id AS "clientId",
  to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "startsAt",
  to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "endsAt",
  status, notes`;

export interface CreateBookingInput {
  professionalId: string;
  serviceId: string;
  startsAt: string; // ISO-8601 with offset
  clientId?: string | undefined;
  notes?: string | undefined;
}

export interface StoredResponse {
  status: number;
  body: BookingRow;
  replayed: boolean;
}

/**
 * Creates a booking exactly once per (user, Idempotency-Key).
 *
 * The idempotency row is inserted inside the same transaction as the booking. A concurrent request with the
 * same key blocks on the primary-key insert until the first transaction finishes, then reads the stored
 * response. If the first transaction failed, its key row was rolled back and the retry runs normally.
 */
export async function createBooking(
  pool: Pool, userId: string, orgId: string, idempotencyKey: string, input: CreateBookingInput,
): Promise<StoredResponse> {
  const fingerprint = requestHash(`POST /v1/organizations/${orgId}/bookings`, input);

  return withTransaction(pool, async (c) => {
    const inserted = await c.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO NOTHING`,
      [userId, idempotencyKey, fingerprint]);

    if (inserted.rowCount === 0) {
      const prev = await c.query<{ request_hash: string; response_status: number | null; response_body: BookingRow | null }>(
        'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE user_id = $1 AND key = $2',
        [userId, idempotencyKey]);
      const row = prev.rows[0]!;
      if (row.request_hash !== fingerprint) {
        throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request');
      }
      if (row.response_status === null || row.response_body === null) {
        throw conflict('A request with this Idempotency-Key is still being processed');
      }
      return { status: row.response_status, body: row.response_body, replayed: true };
    }

    const role = await requireRole(c, userId, orgId, ['admin', 'staff', 'client']);
    const clientId = await resolveClient(c, role, userId, orgId, input.clientId);
    const booking = await insertBooking(c, orgId, clientId, input);

    await c.query(
      'UPDATE idempotency_keys SET response_status = 201, response_body = $3 WHERE user_id = $1 AND key = $2',
      [userId, idempotencyKey, JSON.stringify(booking)]);
    return { status: 201, body: booking, replayed: false };
  });
}

async function resolveClient(c: pg.PoolClient, role: Role, userId: string, orgId: string, requested?: string): Promise<string> {
  if (!requested || requested === userId) return userId;
  if (!STAFF_OR_ADMIN.includes(role)) {
    throw new AppError(403, 'FORBIDDEN', 'Clients can only book for themselves');
  }
  const member = await c.query('SELECT 1 FROM memberships WHERE organization_id = $1 AND user_id = $2', [orgId, requested]);
  if (member.rowCount === 0) throw unprocessable('VALIDATION_ERROR', 'clientId is not a member of this organization');
  return requested;
}

async function insertBooking(c: pg.PoolClient, orgId: string, clientId: string, input: CreateBookingInput): Promise<BookingRow> {
  // Load service and professional scoped to the organization: ids from another tenant simply "do not exist".
  const svc = await c.query<{ duration_minutes: number }>(
    'SELECT duration_minutes FROM services WHERE id = $1 AND organization_id = $2 AND active', [input.serviceId, orgId]);
  if (svc.rowCount === 0) throw notFound('Service');
  const pro = await c.query('SELECT 1 FROM professionals WHERE id = $1 AND organization_id = $2 AND active', [input.professionalId, orgId]);
  if (pro.rowCount === 0) throw notFound('Professional');

  // Times: the server computes ends_at from the service duration; working hours are compared in the
  // organization's own timezone so DST changes are handled by PostgreSQL's tz database.
  const check = await c.query<{ in_past: boolean; within_hours: boolean }>(
    `WITH t AS (
       SELECT $1::timestamptz AS starts_at, $1::timestamptz + make_interval(mins => $2) AS ends_at, o.timezone
       FROM organizations o WHERE o.id = $3
     )
     SELECT t.starts_at <= now() AS in_past,
            EXISTS (
              SELECT 1 FROM working_hours wh
              WHERE wh.professional_id = $4
                AND wh.weekday = extract(isodow FROM t.starts_at AT TIME ZONE t.timezone)
                AND (t.starts_at AT TIME ZONE t.timezone)::time >= wh.start_time
                AND (t.ends_at AT TIME ZONE t.timezone) <= (t.starts_at AT TIME ZONE t.timezone)::date + wh.end_time
            ) AS within_hours
     FROM t`,
    [input.startsAt, svc.rows[0]!.duration_minutes, orgId, input.professionalId]);
  const { in_past, within_hours } = check.rows[0]!;
  if (in_past) throw unprocessable('VALIDATION_ERROR', 'startsAt must be in the future');
  if (!within_hours) throw unprocessable('OUTSIDE_WORKING_HOURS', 'The requested time is outside the professional\'s working hours');

  try {
    const { rows } = await c.query<BookingRow>(
      `INSERT INTO bookings (organization_id, professional_id, service_id, client_id, starts_at, ends_at, notes)
       VALUES ($1, $2, $3, $4, $5::timestamptz, $5::timestamptz + make_interval(mins => $6), $7)
       RETURNING ${BOOKING_COLUMNS}`,
      [orgId, input.professionalId, input.serviceId, clientId, input.startsAt, svc.rows[0]!.duration_minutes, input.notes ?? null]);
    return rows[0]!;
  } catch (err) {
    if (pgErrorCode(err) === PgCodes.exclusionViolation && pgConstraint(err) === 'bookings_no_overlap') {
      throw conflict('The professional already has a booking that overlaps this time', 'SLOT_UNAVAILABLE');
    }
    throw err;
  }
}

export interface ListFilters {
  page: number;
  pageSize: number;
  from?: string | undefined;
  to?: string | undefined;
  professionalId?: string | undefined;
  status?: 'confirmed' | 'cancelled' | undefined;
}

/** Clients only see their own bookings; staff and admins see the whole organization. */
export async function listBookings(pool: Pool, userId: string, orgId: string, f: ListFilters) {
  const role = await requireRole(pool, userId, orgId, ['admin', 'staff', 'client']);
  const where = ['organization_id = $1'];
  const params: unknown[] = [orgId];
  const add = (sql: string, value: unknown) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  if (role === 'client') add('client_id = ?', userId);
  if (f.from) add('starts_at >= ?', f.from);
  if (f.to) add('starts_at < ?', f.to);
  if (f.professionalId) add('professional_id = ?', f.professionalId);
  if (f.status) add('status = ?', f.status);

  const whereSql = where.join(' AND ');
  const total = await pool.query<{ count: string }>(`SELECT count(*) FROM bookings WHERE ${whereSql}`, params);
  const { rows } = await pool.query<BookingRow>(
    `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE ${whereSql} ORDER BY starts_at, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, f.pageSize, (f.page - 1) * f.pageSize]);
  return { data: rows, meta: { page: f.page, pageSize: f.pageSize, total: Number(total.rows[0]!.count) } };
}

export async function cancelBooking(pool: Pool, userId: string, orgId: string, bookingId: string): Promise<BookingRow> {
  return withTransaction(pool, async (c) => {
    const role = await requireRole(c, userId, orgId, ['admin', 'staff', 'client']);
    const found = await c.query<{ client_id: string; status: string; started: boolean }>(
      'SELECT client_id, status, starts_at <= now() AS started FROM bookings WHERE id = $1 AND organization_id = $2 FOR UPDATE',
      [bookingId, orgId]);
    const b = found.rows[0];
    // A client asking about someone else's booking gets 404, same as a non-existent one.
    if (!b || (role === 'client' && b.client_id !== userId)) throw notFound('Booking');
    if (b.status === 'cancelled') throw conflict('Booking is already cancelled');
    if (b.started) throw unprocessable('VALIDATION_ERROR', 'Bookings that already started cannot be cancelled');
    const { rows } = await c.query<BookingRow>(
      `UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = $1 RETURNING ${BOOKING_COLUMNS}`, [bookingId]);
    return rows[0]!;
  });
}

/** Free slots for one professional + service on a local calendar date of the organization. */
export async function availability(pool: Pool, userId: string, orgId: string, q: { professionalId: string; serviceId: string; date: string; stepMinutes: number }) {
  await requireRole(pool, userId, orgId, ['admin', 'staff', 'client']);
  const svc = await pool.query<{ duration_minutes: number }>(
    'SELECT duration_minutes FROM services WHERE id = $1 AND organization_id = $2 AND active', [q.serviceId, orgId]);
  if (svc.rowCount === 0) throw notFound('Service');
  const pro = await pool.query('SELECT 1 FROM professionals WHERE id = $1 AND organization_id = $2 AND active', [q.professionalId, orgId]);
  if (pro.rowCount === 0) throw notFound('Professional');

  const { rows } = await pool.query<{ startsAt: string; endsAt: string }>(
    `WITH o AS (SELECT timezone FROM organizations WHERE id = $1),
     candidates AS (
       SELECT (gs AT TIME ZONE o.timezone) AS starts_at,
              ((gs + make_interval(mins => $4)) AT TIME ZONE o.timezone) AS ends_at
       FROM o, working_hours wh,
            generate_series($3::date + wh.start_time,
                            $3::date + wh.end_time - make_interval(mins => $4),
                            make_interval(mins => $5)) AS gs
       WHERE wh.professional_id = $2 AND wh.weekday = extract(isodow FROM $3::date)
     )
     SELECT to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "startsAt",
            to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "endsAt"
     FROM candidates c
     WHERE c.starts_at > now()
       AND NOT EXISTS (
         SELECT 1 FROM bookings b
         WHERE b.professional_id = $2 AND b.status = 'confirmed'
           AND tstzrange(b.starts_at, b.ends_at, '[)') && tstzrange(c.starts_at, c.ends_at, '[)'))
     ORDER BY c.starts_at`,
    [orgId, q.professionalId, q.date, svc.rows[0]!.duration_minutes, q.stepMinutes]);
  const tz = await pool.query<{ timezone: string }>('SELECT timezone FROM organizations WHERE id = $1', [orgId]);
  return { date: q.date, timezone: tz.rows[0]!.timezone, slots: rows };
}
