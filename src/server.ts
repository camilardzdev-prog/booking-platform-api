import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { resetDemo } from './demo.js';
import { purgeExpired } from './lib/cleanup.js';
import { createPool } from './lib/db.js';
import { createMailer } from './lib/mailer.js';

const PURGE_INTERVAL_MS = 60 * 60 * 1000;
const DEMO_RESET_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

const config = loadConfig();
const pool = createPool(config.DATABASE_URL, { statement_timeout: 15_000 });
const app = await buildApp({ config, pool, mailer: createMailer(config) });

const purge = setInterval(() => {
  purgeExpired(pool).catch((err: unknown) => app.log.error({ err }, 'expired data purge failed'));
}, PURGE_INTERVAL_MS);
purge.unref();

if (config.DEMO_MODE) {
  await resetDemo(pool);
  setInterval(() => {
    resetDemo(pool).catch((err: unknown) => app.log.error({ err }, 'demo reset failed'));
  }, DEMO_RESET_INTERVAL_MS).unref();
}

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  clearInterval(purge);
  setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
  try {
    await app.close();
    await pool.end();
  } catch (err) {
    app.log.error({ err }, 'shutdown failed');
    process.exitCode = 1;
  }
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.PORT, host: config.HOST });
