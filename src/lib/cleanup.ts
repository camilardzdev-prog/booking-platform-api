import type { Pool } from './db.js';

const IDEMPOTENCY_RETENTION_HOURS = 24;

export async function purgeExpired(pool: Pool): Promise<void> {
  await pool.query(
    'DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1)',
    [IDEMPOTENCY_RETENTION_HOURS],
  );
  await pool.query('DELETE FROM registrations WHERE expires_at < now()');
  await pool.query('DELETE FROM password_resets WHERE expires_at < now()');
  await pool.query('DELETE FROM invitations WHERE expires_at < now()');
}
