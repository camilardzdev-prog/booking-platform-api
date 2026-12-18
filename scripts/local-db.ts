/**
 * Starts a persistent local PostgreSQL (official binaries via `embedded-postgres`) for development
 * on machines without Docker. Data lives in ./.pgdata. Stop with Ctrl+C.
 */
import EmbeddedPostgres from 'embedded-postgres';
import path from 'node:path';
import { existsSync } from 'node:fs';

const dataDir = path.resolve(import.meta.dirname, '../.pgdata');
const port = Number(process.env.LOCAL_PG_PORT ?? 54329);
const pg = new EmbeddedPostgres({
  databaseDir: dataDir, port, user: 'postgres', password: 'postgres', persistent: true,
  initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => undefined,
});

if (!existsSync(dataDir)) await pg.initialise();
await pg.start();
try { await pg.createDatabase('booking'); } catch { /* already exists */ }
console.log(`PostgreSQL ready: postgres://postgres:postgres@127.0.0.1:${port}/booking  (Ctrl+C to stop)`);

const stop = async () => { await pg.stop(); process.exit(0); };
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
setInterval(() => undefined, 1 << 30);
