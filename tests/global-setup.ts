import EmbeddedPostgres from 'embedded-postgres';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { createPool } from '../src/lib/db.js';
import { runMigrations } from '../src/lib/migrate.js';

declare module 'vitest' {
  export interface ProvidedContext { databaseUrl: string }
}

/**
 * Uses TEST_DATABASE_URL when given (CI: postgres service container). Otherwise starts a throwaway
 * PostgreSQL 18 from the `embedded-postgres` binaries, so tests always run against a real server.
 */
export default async function setup(project: TestProject) {
  let url = process.env.TEST_DATABASE_URL;
  let stop: (() => Promise<void>) | undefined;

  if (!url) {
    const dir = mkdtempSync(path.join(tmpdir(), 'booking-pg-'));
    const port = 55_000 + Math.floor(Math.random() * 5_000);
    const pg = new EmbeddedPostgres({
      databaseDir: dir, port, user: 'postgres', password: 'postgres', persistent: false,
      initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => undefined, onError: () => undefined,
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase('booking_test');
    url = `postgres://postgres:postgres@127.0.0.1:${port}/booking_test`;
    stop = async () => { await pg.stop(); rmSync(dir, { recursive: true, force: true }); };
  }

  const pool = createPool(url, 1);
  await runMigrations(pool, path.resolve(import.meta.dirname, '../migrations'));
  await pool.end();
  project.provide('databaseUrl', url);

  return async () => { await stop?.(); };
}
