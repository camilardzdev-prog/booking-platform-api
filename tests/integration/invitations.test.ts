import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
  bearer,
  closeTestApp,
  codeFor,
  createTestApp,
  invite,
  registerAndLogin,
  seedOrg,
  unique,
  type SeededOrg,
  type TestContext,
} from '../helpers.js';

let ctx: TestContext;
let org: SeededOrg;
beforeAll(async () => {
  ctx = await createTestApp();
  org = await seedOrg(ctx.app);
});
afterAll(async () => {
  await closeTestApp(ctx);
});

const accept = (userToken: string, token: string) =>
  ctx.app.inject({
    method: 'POST',
    url: '/v1/invitations/accept',
    headers: bearer(userToken),
    payload: { token },
  });
const remove = (userToken: string, userId: string) =>
  ctx.app.inject({
    method: 'DELETE',
    url: `/v1/organizations/${org.orgId}/members/${userId}`,
    headers: bearer(userToken),
  });

describe('invitations', () => {
  it('answers the same way for registered and unknown emails', async () => {
    const user = await registerAndLogin(ctx.app, 'Private Name');
    const known = await invite(ctx.app, org, user.email, 'client');
    const unknown = await invite(ctx.app, org, `${unique('ghost')}@example.test`, 'client');
    expect([known.statusCode, unknown.statusCode]).toEqual([201, 201]);
    expect(Object.keys(known.json())).toEqual(Object.keys(unknown.json()));
    expect(known.body).not.toContain('Private Name');
    expect(known.body).not.toContain(codeFor(user.email));
    const members = await ctx.app.inject({
      url: `/v1/organizations/${org.orgId}/members`,
      headers: bearer(org.admin.token),
    });
    expect(members.body).not.toContain(user.email);
  });

  it('grants the role once and only to the invited email', async () => {
    const user = await registerAndLogin(ctx.app);
    const other = await registerAndLogin(ctx.app);
    await invite(ctx.app, org, user.email, 'staff');
    const token = codeFor(user.email);
    expect((await accept(other.token, token)).statusCode).toBe(404);
    const first = await accept(user.token, token);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ organizationId: org.orgId, role: 'staff' });
    expect((await accept(user.token, token)).statusCode).toBe(404);
    expect((await invite(ctx.app, org, user.email, 'admin')).statusCode).toBe(409);
  });

  it('replaces the previous token and rejects expired or revoked ones', async () => {
    const user = await registerAndLogin(ctx.app);
    await invite(ctx.app, org, user.email, 'client');
    const replaced = codeFor(user.email);
    const second = (await invite(ctx.app, org, user.email, 'client')).json();
    expect((await accept(user.token, replaced)).statusCode).toBe(404);
    await ctx.pool.query(
      "UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = $1",
      [second.id],
    );
    expect((await accept(user.token, codeFor(user.email))).statusCode).toBe(404);
    const third = (await invite(ctx.app, org, user.email, 'client')).json();
    const revoked = await ctx.app.inject({
      method: 'DELETE',
      url: `/v1/organizations/${org.orgId}/invitations/${third.id}`,
      headers: bearer(org.admin.token),
    });
    expect(revoked.statusCode).toBe(204);
    expect((await accept(user.token, codeFor(user.email))).statusCode).toBe(404);
  });

  it('lists pending invitations without tokens and only for admins', async () => {
    const email = `${unique('pending')}@example.test`;
    await invite(ctx.app, org, email, 'client');
    const staff = await addMember(ctx.app, org, 'staff');
    const url = `/v1/organizations/${org.orgId}/invitations`;
    const list = await ctx.app.inject({ url, headers: bearer(org.admin.token) });
    expect(list.body).toContain(email);
    expect(list.body).not.toContain('token');
    expect((await ctx.app.inject({ url, headers: bearer(staff.token) })).statusCode).toBe(403);
  });
});

describe('removing members', () => {
  it('revokes access and the invitations the member created', async () => {
    const admin = await addMember(ctx.app, org, 'admin');
    const guest = await registerAndLogin(ctx.app);
    await invite(ctx.app, { ...org, admin }, guest.email, 'admin');
    const token = codeFor(guest.email);
    expect((await remove(org.admin.token, admin.id)).statusCode).toBe(204);
    const access = await ctx.app.inject({
      url: `/v1/organizations/${org.orgId}`,
      headers: bearer(admin.token),
    });
    expect(access.statusCode).toBe(404);
    expect((await accept(guest.token, token)).statusCode).toBe(404);
  });

  it('is limited to admins, who cannot remove themselves', async () => {
    const staff = await addMember(ctx.app, org, 'staff');
    expect((await remove(staff.token, org.admin.id)).statusCode).toBe(403);
    expect((await remove(org.admin.token, org.admin.id)).statusCode).toBe(422);
  });
});
