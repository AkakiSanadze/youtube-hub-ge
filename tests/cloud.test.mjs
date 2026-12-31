import test from 'node:test';
import assert from 'node:assert';
import * as C from '../js/cloud.js';

const CFG = { url: 'https://abcdefghijklmnopqrst.supabase.co', anonKey: 'anon-key' };
const USER = { id: 'u-1', email: 'a@b.c', user_metadata: { full_name: 'Akaki' } };
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function mockFetch(handler) {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url, opts });
    return handler(url, opts);
  };
  f.calls = calls;
  return f;
}

test('signInWithPassword posts credentials with the apikey header', async () => {
  const f = mockFetch(() => res(200, { access_token: 'a', refresh_token: 'r', expires_in: 3600, user: USER }));
  const data = await C.signInWithPassword(CFG, 'a@b.c', 'secret', f);
  assert.equal(data.access_token, 'a');
  const { url, opts } = f.calls[0];
  assert.equal(url, CFG.url + '/auth/v1/token?grant_type=password');
  assert.equal(opts.method, 'POST');
  assert.equal(opts.headers.apikey, 'anon-key');
  assert.equal(opts.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(opts.body), { email: 'a@b.c', password: 'secret' });
});

test('default cloud requests carry an abort timeout signal', async () => {
  const original = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, opts = {}) => {
    seen = opts;
    return res(200, { access_token: 'a', refresh_token: 'r', expires_in: 3600, user: USER });
  };
  try {
    await C.signInWithPassword(CFG, 'a@b.c', 'secret');
    assert.ok(seen.signal instanceof AbortSignal);
  } finally {
    globalThis.fetch = original;
  }
});

test('auth errors surface the provider message', async () => {
  const f = mockFetch(() => res(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' }));
  await assert.rejects(() => C.signInWithPassword(CFG, 'a@b.c', 'bad', f), /Invalid login credentials/);
});

test('signUpWithPassword posts to /auth/v1/signup', async () => {
  const f = mockFetch(() => res(200, { user: USER }));
  const data = await C.signUpWithPassword(CFG, 'a@b.c', 'secret', f);
  assert.equal(data.user.email, 'a@b.c');
  assert.equal(f.calls[0].url, CFG.url + '/auth/v1/signup');
});

test('refreshSession posts the refresh token', async () => {
  const f = mockFetch(() => res(200, { access_token: 'b', refresh_token: 'r2', expires_in: 3600, user: USER }));
  await C.refreshSession(CFG, 'ref-1', f);
  assert.equal(f.calls[0].url, CFG.url + '/auth/v1/token?grant_type=refresh_token');
  assert.deepEqual(JSON.parse(f.calls[0].opts.body), { refresh_token: 'ref-1' });
});

test('signOut calls logout with the bearer token', async () => {
  const f = mockFetch(() => res(204, null));
  await C.signOut(CFG, 'tok', f);
  assert.equal(f.calls[0].url, CFG.url + '/auth/v1/logout');
  assert.equal(f.calls[0].opts.headers.Authorization, 'Bearer tok');
});

test('toSession keeps the user summary and computes expires_at from expires_in', () => {
  const s = C.toSession({ access_token: 'a', refresh_token: 'r', expires_in: 120, user: USER });
  assert.equal(s.user.id, 'u-1');
  assert.equal(s.user.email, 'a@b.c');
  assert.equal(s.user.name, 'Akaki');
  assert.ok(Math.abs(s.expires_at - (Math.floor(Date.now() / 1000) + 120)) < 5);
});

test('sessionExpired is true within 60s of expiry and false for fresh sessions', () => {
  const now = Date.now();
  assert.equal(C.sessionExpired({ expires_at: Math.floor(now / 1000) + 30 }, now), true);
  assert.equal(C.sessionExpired({ expires_at: Math.floor(now / 1000) + 300 }, now), false);
  assert.equal(C.sessionExpired(null, now), true);
});

const SESSION = { access_token: 'tok', refresh_token: 'ref', expires_at: 4102444800, user: { id: 'u-1', email: 'a@b.c' } };
const STATE = { channels: [{ id: 'UC1' }], saved: [] };

test('fetchState returns the row, null for empty, and throws UNAUTHORIZED on 401', async () => {
  const f1 = mockFetch(() => res(200, []));
  assert.equal(await C.fetchState(CFG, SESSION, f1), null);
  assert.equal(f1.calls[0].url, CFG.url + '/rest/v1/user_state?select=rev,state&user_id=eq.u-1');
  assert.equal(f1.calls[0].opts.headers.Authorization, 'Bearer tok');

  const f2 = mockFetch(() => res(200, [{ rev: 2, state: STATE }]));
  assert.deepEqual(await C.fetchState(CFG, SESSION, f2), { rev: 2, state: STATE });

  const f3 = mockFetch(() => res(401, { message: 'JWT expired' }));
  await assert.rejects(() => C.fetchState(CFG, SESSION, f3), /UNAUTHORIZED/);
});

test('insertState returns null on 409 and the row on success', async () => {
  const f1 = mockFetch(() => res(409, { code: '23505' }));
  assert.equal(await C.insertState(CFG, SESSION, STATE, f1), null);
  assert.equal(f1.calls[0].opts.headers.Prefer, 'return=representation');
  assert.deepEqual(JSON.parse(f1.calls[0].opts.body), { state: STATE, rev: 1 });

  const f2 = mockFetch(() => res(201, [{ user_id: 'u-1', rev: 1, state: STATE }]));
  assert.equal((await C.insertState(CFG, SESSION, STATE, f2)).rev, 1);
});

test('updateState filters on the previous rev and returns null when nothing matched', async () => {
  const f1 = mockFetch(() => res(200, []));
  assert.equal(await C.updateState(CFG, SESSION, 4, STATE, f1), null);
  assert.equal(f1.calls[0].url, CFG.url + '/rest/v1/user_state?user_id=eq.u-1&rev=eq.4');
  assert.equal(f1.calls[0].opts.method, 'PATCH');
  const body = JSON.parse(f1.calls[0].opts.body);
  assert.equal(body.rev, 5);
  assert.deepEqual(body.state, STATE);

  const f2 = mockFetch(() => res(200, [{ rev: 5 }]));
  assert.equal((await C.updateState(CFG, SESSION, 4, STATE, f2)).rev, 5);
});

test('recoverPassword posts the email and redirect_to to /auth/v1/recover', async () => {
  const f = mockFetch(() => res(200, {}));
  await C.recoverPassword(CFG, 'a@b.c', 'https://app.test/', f);
  assert.equal(f.calls[0].url, CFG.url + '/auth/v1/recover');
  assert.equal(f.calls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(f.calls[0].opts.body), { email: 'a@b.c', redirect_to: 'https://app.test/' });
});

test('getUser reads the profile with the bearer token', async () => {
  const f = mockFetch(() => res(200, USER));
  const u = await C.getUser(CFG, 'tok', f);
  assert.equal(u.email, 'a@b.c');
  assert.equal(f.calls[0].url, CFG.url + '/auth/v1/user');
  assert.equal(f.calls[0].opts.headers.Authorization, 'Bearer tok');
});

test('updatePassword puts the new password with the bearer token', async () => {
  const f = mockFetch(() => res(200, USER));
  await C.updatePassword(CFG, 'tok', 'newpass123', f);
  assert.equal(f.calls[0].url, CFG.url + '/auth/v1/user');
  assert.equal(f.calls[0].opts.method, 'PUT');
  assert.equal(f.calls[0].opts.headers.Authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(f.calls[0].opts.body), { password: 'newpass123' });
});

test('recoveryTokens reads an implicit recovery hash and ignores others', () => {
  assert.deepEqual(
    C.recoveryTokens('#access_token=at&refresh_token=rt&expires_in=3600&type=recovery'),
    { access_token: 'at', refresh_token: 'rt' }
  );
  assert.equal(C.recoveryTokens('#access_token=at&type=signup'), null);
  assert.equal(C.recoveryTokens(''), null);
  assert.equal(C.recoveryTokens('#type=recovery'), null);
});
