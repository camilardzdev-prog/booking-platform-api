import { afterAll, beforeAll, expect, inject, it, vi } from 'vitest';
import { createPool, withTransaction, type Pool } from '../../src/lib/db.js';
import { purgeIdempotencyKeys } from '../../src/modules/bookings/service.js';
import { closeTestApp, createTestApp, registerAndLogin, type TestContext } from '../helpers.js';

let ctx: TestContext;
let pool: Pool;
beforeAll(async () => {
  ctx = await createTestApp();
  pool = createPool(inject('databaseUrl'), { max: 1, application_name: 'disconnect-test' });
});
afterAll(async () => {
  await pool.end();
  await closeTestApp(ctx);
});

const disconnect = () =>
  ctx.pool.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'disconnect-test'",
  );

it('survives losing an idle connection', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await pool.query('SELECT 1');
  await disconnect();
  await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce());
  logged.mockRestore();
  expect((await pool.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
});

it('survives losing the connection inside a transaction', async () => {
  const transaction = withTransaction(pool, async (client) => {
    const closed = new Promise((resolve) => client.once('end', resolve));
    await disconnect();
    await closed;
    await client.query('SELECT 1');
  });
  await expect(transaction).rejects.toThrow();
  expect((await pool.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
});

it('purges only idempotency keys older than the retention period', async () => {
  const user = await registerAndLogin(ctx.app);
  await ctx.pool.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash, created_at)
     VALUES ($1, 'old', 'x', now() - interval '25 hours'), ($1, 'recent', 'x', now())`,
    [user.id],
  );
  expect(await purgeIdempotencyKeys(ctx.pool)).toBe(1);
  const { rows } = await ctx.pool.query('SELECT key FROM idempotency_keys WHERE user_id = $1', [
    user.id,
  ]);
  expect(rows).toEqual([{ key: 'recent' }]);
});
