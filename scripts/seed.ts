import { DEMO_EMAILS, DEMO_PASSWORD, resetDemo } from '../src/demo.js';
import { createPool } from '../src/lib/db.js';

if (process.env.NODE_ENV === 'production') {
  throw new Error('Demo accounts are disabled in production');
}
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

const pool = createPool(url, { max: 2 });
try {
  const existing = await pool.query('SELECT 1 FROM users WHERE lower(email) = ANY($1)', [
    DEMO_EMAILS,
  ]);
  if (existing.rowCount) {
    console.log('Demo data already present; nothing to do.');
  } else {
    await resetDemo(pool, process.env.SEED_DEMO_PASSWORD ?? DEMO_PASSWORD);
    console.log(`Demo accounts created: ${DEMO_EMAILS.join(', ')}`);
  }
} finally {
  await pool.end();
}
