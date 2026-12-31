import * as S from './store.js';

// AbortSignal.timeout() is missing on iOS Safari < 16; fall back to a controller
// so add/refresh keep working on older iPhones instead of throwing.
export function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => {
    const err = new Error('timeout');
    err.name = 'TimeoutError';
    controller.abort(err);
  }, ms);
  return controller.signal;
}

export function relTime(iso, nowMs = Date.now()) {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  // მომავალი თარიღი (დაგეგმილი პრემიერა) „ახლახანს“ არ ჩაიწერება — თარიღად ჩანს.
  if (ts > nowMs) return new Date(ts).toLocaleDateString('ka-GE');
  const diff = (nowMs - ts) / 1000;
  if (diff < 60) return 'ახლახანს';
  if (diff < 3600) return `${Math.floor(diff / 60)} წთ`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} სთ`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)} დღე`;
  return new Date(ts).toLocaleDateString('ka-GE');
}

// iPhone/iPad Safari (including the home-screen PWA) only starts a YouTube
// embed from a tap when the player document was already loaded before the tap.
// CriOS/FxiOS/EdgiOS on iOS are WebKit too but keep their own embeds; desktop
// Safari (MacIntel, no touch) is excluded on purpose.
export function isIosSafari(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  const vendor = String(nav.vendor || '');
  const ua = String(nav.userAgent || '');
  const platform = String(nav.platform || '');
  if (!/Apple/i.test(vendor)) return false;
  if (/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua)) return false;
  return /^iP/.test(platform) || (platform === 'MacIntel' && Number(nav.maxTouchPoints) > 1);
}

export function formatDuration(raw) {
  const total = Math.floor(Number(raw));
  if (!Number.isFinite(total) || total <= 0) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

export const PAGE_SIZE = 40;

export function chunk(items, size) {
  const list = Array.isArray(items) ? items : [];
  const n = Math.max(1, Math.floor(Number(size) || 1));
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

export function createDebouncer(fn, ms) {
  let timer = null;
  const cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    soon() {
      cancel();
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, ms);
    },
    now() {
      cancel();
      fn();
    },
    cancel
  };
}

export function pageRows(rows, limit = PAGE_SIZE) {
  const list = Array.isArray(rows) ? rows : [];
  const take = Math.min(Math.max(0, Number(limit) || 0), list.length);
  return { rows: list.slice(0, take), total: list.length, hasMore: take < list.length };
}

function matchesVideoFilters(video, settings) {
  const kind = settings.kind || 'all';
  if (kind === 'short' && !video.short) return false;
  if (kind === 'video' && video.short) return false;
  const dur = settings.dur || 'any';
  if (dur !== 'any') {
    const d = Number(video.duration) || 0;
    // უცნობი ხანგრძლივობა (მაგ. შორტები) კონკრეტულ დიაპაზონს არ ეკუთვნის.
    if (!d) return false;
    if (dur === 'lt5' && d >= 300) return false;
    if (dur === 'mid' && (d < 300 || d > 1200)) return false;
    if (dur === 'gt20' && d <= 1200) return false;
  }
  return true;
}

const newestPublished = (a, b) => (a.video.published < b.video.published ? 1 : a.video.published > b.video.published ? -1 : 0);
const mostViewed = (a, b) => (Number(b.video.views) || 0) - (Number(a.video.views) || 0);
const longest = (a, b) => (Number(b.video.duration) || 0) - (Number(a.video.duration) || 0);

function sortRowsByMetric(rows, sort) {
  if (sort === 'views') return rows.sort((a, b) => mostViewed(a, b) || newestPublished(a, b));
  if (sort === 'long') return rows.sort((a, b) => longest(a, b) || newestPublished(a, b));
  return rows;
}

function sortFilteredRows(rows, sort) {
  if (sort === 'views' || sort === 'long') return sortRowsByMetric(rows, sort);
  return rows.sort(newestPublished);
}

export function filterRows(state) {
  const query = state.settings.q.trim().toLowerCase();
  const matchChannel = state.settings.channel === 'all';
  const channelMap = new Map(state.channels.map((c) => [c.id, c]));
  const rows = [];

  if (state.settings.view === 'saved') {
    for (const saved of state.saved || []) {
      const channel = channelMap.get(saved.channelId) || {
        id: saved.channelId,
        title: saved.channelTitle || 'არხი'
      };
      if (!matchChannel && channel.id !== state.settings.channel) continue;
      const video = {
        id: saved.videoId,
        title: saved.title,
        published: saved.published,
        views: saved.views,
        thumb: saved.thumb,
        duration: saved.duration || 0,
        short: !!saved.short
      };
      if (!matchesVideoFilters(video, state.settings)) continue;
      const chMatch = matchChannel && query && channel.title.toLowerCase().includes(query);
      if (query && !chMatch && !video.title.toLowerCase().includes(query)) continue;
      rows.push({ channel, video });
    }
    // შენახულში ნაგულისხმევი რიგი დარჩენილი რჩება (ახლახან შენახული ზემოთ);
    // მხოლოდ არჩეული „ნახვებით“/„ხანგრძლივობა“ ცვლის მას.
    return sortRowsByMetric(rows, state.settings.sort);
  }

  for (const id of S.channelIds(state)) {
    const channel = channelMap.get(id);
    if (!channel) continue;
    const chMatch = matchChannel && query && channel.title.toLowerCase().includes(query);
    for (const video of state.videos[id] || []) {
      if (state.settings.onlyNew && !S.isNew(channel, video)) continue;
      if (!matchesVideoFilters(video, state.settings)) continue;
      if (query && !chMatch && !video.title.toLowerCase().includes(query)) continue;
      rows.push({ channel, video });
    }
  }
  return sortFilteredRows(rows, state.settings.sort || 'new');
}

export function newestUnreadPublished(state, channel) {
  let newest = '';
  for (const v of (state.videos && state.videos[channel.id]) || []) {
    if (!S.isNew(channel, v)) continue;
    if (v.published && v.published > newest) newest = v.published;
  }
  return newest;
}

function unreadMetrics(state, channels) {
  const counts = new Map();
  const newest = new Map();
  for (const c of channels) {
    counts.set(c.id, S.unread(state, c.id));
    newest.set(c.id, newestUnreadPublished(state, c));
  }
  return { counts, newest };
}

export function sortChannelsByUnreadCount(state, channels) {
  const list = Array.isArray(channels) ? [...channels] : [];
  const { counts, newest } = unreadMetrics(state, list);
  return list.sort((a, b) => {
    const diff = counts.get(b.id) - counts.get(a.id);
    if (diff) return diff;
    const pa = newest.get(a.id);
    const pb = newest.get(b.id);
    if (pa !== pb) return pa < pb ? 1 : -1;
    return 0;
  });
}

export function sortChannelsUnreadFirst(state, channels) {
  const list = Array.isArray(channels) ? [...channels] : [];
  const { counts, newest } = unreadMetrics(state, list);
  return list.sort((a, b) => {
    const ua = counts.get(a.id) > 0 ? 1 : 0;
    const ub = counts.get(b.id) > 0 ? 1 : 0;
    if (ua !== ub) return ub - ua;
    if (ua) {
      const pa = newest.get(a.id);
      const pb = newest.get(b.id);
      if (pa !== pb) return pa < pb ? 1 : -1;
    }
    return 0;
  });
}

export function snapshotSeenState(state, ids) {
  const set = new Set(ids);
  return state.channels
    .filter((c) => set.has(c.id))
    .map((c) => ({
      id: c.id,
      lastSeenAt: c.lastSeenAt,
      seenIds: [...(c.seenIds || [])],
      unseenIds: [...(c.unseenIds || [])],
      overrideAt: { ...(c.overrideAt && typeof c.overrideAt === 'object' ? c.overrideAt : {}) }
    }));
}

export function restoreSeenState(state, snapshot) {
  const map = new Map((snapshot || []).map((s) => [s.id, s]));
  for (const c of state.channels) {
    const prev = map.get(c.id);
    if (!prev) continue;
    c.lastSeenAt = prev.lastSeenAt;
    c.seenIds = [...prev.seenIds];
    c.unseenIds = [...prev.unseenIds];
    c.overrideAt = { ...(prev.overrideAt && typeof prev.overrideAt === 'object' ? prev.overrideAt : {}) };
  }
}

// ობიექტების შედარებისთვის მდგრადი სტრინგი: გასაღებების თანმიმდევრობას მნიშვნელობა არ აქვს
// (jsonb-დან წამოსული ობიექტის გასაღებების რიგი განსხვავებულია).
export function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
  }
  const out = JSON.stringify(value);
  return out === undefined ? 'null' : out;
}
