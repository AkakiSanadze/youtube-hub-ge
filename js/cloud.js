// js/cloud.js — Supabase Auth-ისა და PostgREST-ის მინიმალური კლიენტი.
// დამოკიდებულებების გარეშე (fetch). ტესტები: tests/cloud.test.mjs.
import { timeoutSignal } from './helpers.js';

const CLOUD_TIMEOUT = 15000;
function timedFetch(url, opts = {}) {
  return fetch(url, { ...opts, signal: timeoutSignal(CLOUD_TIMEOUT) });
}

function headers(cfg, token) {
  const h = { apikey: cfg.anonKey, 'Content-Type': 'application/json' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function call(f, url, opts) {
  const res = await f(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error_description || data.msg || data.error || `HTTP_${res.status}`);
  }
  return data;
}

export function signInWithPassword(cfg, email, password, f = timedFetch) {
  return call(f, `${cfg.url}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: headers(cfg), body: JSON.stringify({ email, password })
  });
}

export function signUpWithPassword(cfg, email, password, f = timedFetch) {
  return call(f, `${cfg.url}/auth/v1/signup`, {
    method: 'POST', headers: headers(cfg), body: JSON.stringify({ email, password })
  });
}

export function refreshSession(cfg, refreshToken, f = timedFetch) {
  return call(f, `${cfg.url}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST', headers: headers(cfg), body: JSON.stringify({ refresh_token: refreshToken })
  });
}

export async function signOut(cfg, accessToken, f = timedFetch) {
  await f(`${cfg.url}/auth/v1/logout`, { method: 'POST', headers: headers(cfg, accessToken) });
}

export function toSession(data, prev = null) {
  const u = data.user || {};
  const meta = u.user_metadata || {};
  const p = (prev && prev.user) || {};
  return {
    access_token: data.access_token || (prev && prev.access_token) || '',
    refresh_token: data.refresh_token || (prev && prev.refresh_token) || '',
    expires_at: data.expires_at || Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
    user: {
      id: u.id || p.id || '',
      email: u.email || p.email || '',
      name: meta.full_name || meta.name || p.name || '',
      avatar: meta.avatar_url || p.avatar || ''
    }
  };
}

export function sessionExpired(session, nowMs = Date.now()) {
  return !session || !session.expires_at || session.expires_at * 1000 < nowMs + 60000;
}

export async function fetchState(cfg, session, f = timedFetch) {
  const res = await f(`${cfg.url}/rest/v1/user_state?select=rev,state&user_id=eq.${session.user.id}`, {
    headers: headers(cfg, session.access_token)
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const rows = await res.json();
  return rows.length ? rows[0] : null;
}

export async function insertState(cfg, session, state, f = timedFetch) {
  const res = await f(`${cfg.url}/rest/v1/user_state`, {
    method: 'POST',
    headers: { ...headers(cfg, session.access_token), Prefer: 'return=representation' },
    body: JSON.stringify({ state, rev: 1 })
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (res.status === 409) return null;
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const rows = await res.json();
  return rows[0] || null;
}

export async function updateState(cfg, session, rev, state, f = timedFetch) {
  const res = await f(`${cfg.url}/rest/v1/user_state?user_id=eq.${session.user.id}&rev=eq.${rev}`, {
    method: 'PATCH',
    headers: { ...headers(cfg, session.access_token), Prefer: 'return=representation' },
    body: JSON.stringify({ state, rev: rev + 1, updated_at: new Date().toISOString() })
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const rows = await res.json();
  return rows.length ? rows[0] : null;
}

export function getUser(cfg, accessToken, f = timedFetch) {
  return call(f, `${cfg.url}/auth/v1/user`, { headers: headers(cfg, accessToken) });
}

export function recoverPassword(cfg, email, redirectTo, f = timedFetch) {
  return call(f, `${cfg.url}/auth/v1/recover`, {
    method: 'POST', headers: headers(cfg), body: JSON.stringify({ email, redirect_to: redirectTo })
  });
}

export function updatePassword(cfg, accessToken, password, f = timedFetch) {
  return call(f, `${cfg.url}/auth/v1/user`, {
    method: 'PUT', headers: headers(cfg, accessToken), body: JSON.stringify({ password })
  });
}

export function recoveryTokens(hash) {
  const q = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  if (q.get('type') !== 'recovery') return null;
  const access_token = q.get('access_token');
  if (!access_token) return null;
  return { access_token, refresh_token: q.get('refresh_token') || '' };
}
