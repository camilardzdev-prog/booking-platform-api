import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  bearer,
  closeTestApp,
  codeFor,
  createTestApp,
  mailer,
  mailsTo,
  registerAndLogin,
  unique,
  type TestContext,
} from '../helpers.js';

const NEW_PASSWORD = 'a-brand-new-password';
let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => {
  await closeTestApp(ctx);
});

const post = (path: string, payload: object) =>
  ctx.app.inject({ method: 'POST', url: `/v1/auth/${path}`, payload });
const forgot = (email: string) => post('password/forgot', { email });
const reset = (token: string, password = NEW_PASSWORD) =>
  post('password/reset', { token, password });
const me = (token: string) => ctx.app.inject({ url: '/v1/auth/me', headers: bearer(token) });
const resetMails = (email: string) =>
  mailsTo(email).filter((mail) => mail.subject === 'Reset your password');

it('changes the password once and ends earlier sessions', async () => {
  const user = await registerAndLogin(ctx.app);
  const other = await registerAndLogin(ctx.app);
  expect((await forgot(user.email.toUpperCase())).statusCode).toBe(202);
  const code = codeFor(user.email);
  expect((await reset(code)).statusCode).toBe(204);
  expect((await reset(code)).statusCode).toBe(404);
  expect((await me(user.token)).statusCode).toBe(401);
  expect((await me(other.token)).statusCode).toBe(200);
  const old = await post('login', { email: user.email, password: 'correct-horse-battery' });
  expect(old.statusCode).toBe(401);
  const login = await post('login', { email: user.email, password: NEW_PASSWORD });
  expect((await me(login.json().accessToken)).statusCode).toBe(200);
});

it('answers the same for unknown emails and sends them nothing', async () => {
  const user = await registerAndLogin(ctx.app);
  const ghost = `${unique('ghost')}@example.test`;
  const [known, unknown] = [await forgot(user.email), await forgot(ghost)];
  expect(unknown.statusCode).toBe(known.statusCode);
  expect(unknown.json()).toEqual(known.json());
  expect(mailsTo(ghost)).toEqual([]);
});

it('rejects expired codes and weak passwords without using the code', async () => {
  const user = await registerAndLogin(ctx.app);
  await forgot(user.email);
  const code = codeFor(user.email);
  expect((await reset(code, 'short')).statusCode).toBe(400);
  await ctx.pool.query("UPDATE password_resets SET expires_at = now() - interval '1 second'");
  expect((await reset(code)).statusCode).toBe(404);
  expect((await me(user.token)).statusCode).toBe(200);
});

it('sends one email per minute and replaces the previous code', async () => {
  const user = await registerAndLogin(ctx.app);
  await forgot(user.email);
  const first = codeFor(user.email);
  await forgot(user.email);
  expect(resetMails(user.email)).toHaveLength(1);
  await ctx.pool.query("UPDATE password_resets SET sent_at = now() - interval '2 minutes'");
  await forgot(user.email);
  expect(resetMails(user.email)).toHaveLength(2);
  expect((await reset(first)).statusCode).toBe(404);
  expect((await reset(codeFor(user.email))).statusCode).toBe(204);
});

it('hides delivery failures and allows an immediate retry', async () => {
  const user = await registerAndLogin(ctx.app);
  vi.spyOn(mailer, 'send').mockRejectedValueOnce(new Error('offline'));
  expect((await forgot(user.email)).statusCode).toBe(202);
  await vi.waitFor(async () => {
    const pending = await ctx.pool.query('SELECT 1 FROM password_resets WHERE user_id = $1', [
      user.id,
    ]);
    expect(pending.rowCount).toBe(0);
  });
  await forgot(user.email);
  expect(resetMails(user.email)).toHaveLength(1);
});
