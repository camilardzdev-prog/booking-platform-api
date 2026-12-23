import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/lib/db.js';

// Rendering the spec never opens a connection.
const config = loadConfig({
  DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/unused',
  JWT_SECRET: 'x'.repeat(32),
  LOG_LEVEL: 'silent',
  NODE_ENV: 'test',
});
const pool = createPool(config.DATABASE_URL, { max: 1 });
const app = await buildApp({ config, pool, mailer: { send: async () => undefined } });
await app.ready();
const out = path.resolve(import.meta.dirname, '../openapi.json');
await writeFile(out, `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
await pool.end();
console.log(`Wrote ${out}`);
