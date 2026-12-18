/** `node dist/migrate-cli.js` (container) or `npm run migrate` (dev): applies pending SQL migrations. */
import path from 'node:path';
import { createPool } from './lib/db.js';
import { runMigrations } from './lib/migrate.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const pool = createPool(url, 1);
try {
  const applied = await runMigrations(pool, path.resolve(import.meta.dirname, '../migrations'));
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
} finally {
  await pool.end();
}
