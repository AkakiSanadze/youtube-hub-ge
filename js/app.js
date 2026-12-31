import * as S from './store.js';
import * as H from './helpers.js';
import * as C from './cloud.js';
import { CLOUD } from './cloud-config.js';

const $ = (sel) => document.querySelector(sel);
const TTL = 10 * 60 * 1000;
const addDialog = $('#add-dialog');
const channelDialog = $('#channel-dialog');
const groupDialog = $('#group-dialog');
const playerDialog = $('#player-dialog');
const filterDialog = $('#filter-dialog');

const SYNC_STORE = 'ytk.sync';
const SYNC_MIN_GAP = 5000;

let state = S.load();
let syncCfg = loadSync();
let syncEpoch = 0;
let syncing = false;
let lastAutoSync = 0;
let syncTimer = null;
let pendingSync = false;

const CLOUD_STORE = 'ytk.cloud';
let cloud = loadCloud();
let cloudSyncing = false;
let cloudTimer = null;
let cloudPending = false;
let cloudLastSync = 0;
let cloudEpoch = 0;
let authBusy = false;
let recoveryOpen = false;

function loadCloud() {
  try {
    const raw = JSON.parse(localStorage.getItem(CLOUD_STORE) || 'null');
    if (!raw || !raw.access_token || !raw.user || !raw.user.id) return null;
    return raw;
  } catch (_) {
    return null;
  }
}

function saveCloud() {
  try { localStorage.setItem(CLOUD_STORE, JSON.stringify(cloud)); } catch (_) {}
}

function clearCloud() {
  cloudEpoch++;
  cloud = null;
  try { localStorage.removeItem(CLOUD_STORE); } catch (_) {}
  clearTimeout(cloudTimer);
  cloudTimer = null;
  cloudPending = false;
}

function applyAuthResult(data) {
  cloudEpoch++;
  cloud = C.toSession(data);
  cloud.lastSyncAt = null;
  saveCloud();
  const st = $('#auth-status');
  if (st) st.textContent = '';
  updateAccountUi();
}

function loadSync() {
  try {
    const raw = JSON.parse(localStorage.getItem(SYNC_STORE) || 'null');
    if (!raw || typeof raw.key !== 'string' || !raw.key) return { key: '', lastSyncAt: null };
    return { key: raw.key, lastSyncAt: raw.lastSyncAt || null };
  } catch (_) {
    return { key: '', lastSyncAt: null };
  }
}

function saveSyncCfg() {
  try { localStorage.setItem(SYNC_STORE, JSON.stringify(syncCfg)); } catch (_) {}
}
let busy = false;
let refreshPending = null;
let checkState = { active: false, done: 0, total: 0, failed: 0 };
// Current paged render window. Filter changes reset it to PAGE_SIZE so even a
// 100+ channel library never builds thousands of cards at once.
let shownCount = H.PAGE_SIZE;
let lastRows = [];
let moreObserver = null;
// Incremented on import/reset so an in-flight refresh() never writes results
// into a state object that has been replaced underneath it.
let stateEpoch = 0;
// Entrance animation (.enter on the grid) plays only on the first paint and
// again after import/reset — not on every re-render (mark/search clicks).
let enterNext = true;
function replayEnter() { enterNext = true; }

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function iconEl(id, cls = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

const persistDebounced = H.createDebouncer(() => {
  if (!S.save(state)) toast('მეხსიერება აივსო — წაშალე ძველი არხი ან გააკეთე ექსპორტი');
  autoSync();
}, 300);
function cancelPersist() { persistDebounced.cancel(); }
function persistNow() { persistDebounced.now(); }
function persistSoon() { persistDebounced.soon(); }

function toast(msg, action) {
  const box = $('#toast');
  box.textContent = '';
  box.append(el('span', null, msg));
  if (action && action.label && action.onClick) {
    const btn = el('button', 'btn tiny', action.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      clearTimeout(toast.timer);
      box.hidden = true;
      action.onClick();
    });
    box.append(btn);
  }
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { box.hidden = true; }, action ? 5000 : 2800);
}

function setStatus(msg, kind, actions = []) {
  const box = $('#status');
  box.textContent = '';
  if (msg) box.append(el('span', null, msg));
  if (actions.length) {
    const row = el('div', 'status-actions');
    for (const act of actions) {
      const btn = el('button', 'btn tiny', act.label);
      btn.type = 'button';
      btn.addEventListener('click', act.onClick);
      row.append(btn);
    }
    box.append(row);
  }
  box.hidden = !msg && !actions.length;
  box.classList.toggle('empty', kind === 'empty');
}

// Always-visible checking strip under the topbar: animated progress while a
// refresh runs, calm summary (last check, failures) when idle.
function syncCheckbar() {
  const bar = $('#checkbar');
  if (!bar) return;
  const use = $('#checkbar-ico-use');
  const main = $('#checkbar-main');
  const when = $('#checkbar-when');
  const count = $('#checkbar-count');
  const fill = $('#checkbar-fill');
  const setIcon = (id) => { if (use) use.setAttribute('href', `#${id}`); };
  const setText = (head, tail = '') => {
    main.textContent = head;
    when.textContent = tail;
  };
  if (checkState.active) {
    bar.dataset.state = 'checking';
    bar.setAttribute('aria-busy', 'true');
    setText('მოწმდება ვიდეოები…');
    count.hidden = !checkState.total;
    count.textContent = `${checkState.done}/${checkState.total}`;
    const pct = checkState.total ? Math.round((checkState.done / checkState.total) * 100) : 0;
    fill.style.width = `${Math.max(4, pct)}%`;
    setIcon('i-refresh');
    return;
  }
  bar.removeAttribute('aria-busy');
  bar.dataset.state = checkState.failed ? 'error' : 'idle';
  count.hidden = true;
  fill.style.width = '100%';
  if (!state.channels.length) {
    setText('არხები ჯერ არ არის — დაამატე პირველი');
    setIcon('i-plus');
    return;
  }
  const refreshed = state.settings.lastRefreshAt ? H.relTime(state.settings.lastRefreshAt) : '';
  const whenText = refreshed ? ` · განახლდა ${refreshed}` : '';
  if (checkState.failed) {
    setText(`${checkState.failed} არხი ვერ ჩაიტვირთა`, whenText);
    setIcon('i-x');
  } else if (refreshed) {
    setText('ყველა არხი შემოწმებულია', whenText);
    setIcon('i-check');
  } else {
    setText('ჯერ არ განახლებულა');
    setIcon('i-refresh');
  }
}

function setAddError(msg) {
  const box = $('#add-error');
  box.textContent = msg || '';
  box.hidden = !msg;
  $('#add-input').setAttribute('aria-invalid', msg ? 'true' : 'false');
}

async function api(input) {
  const res = await fetch(`/api/feed?url=${encodeURIComponent(input)}`, { signal: H.timeoutSignal(20000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'REQUEST_FAILED');
  return data;
}

async function apiBatch(ids) {
  const res = await fetch(`/api/feeds?ids=${encodeURIComponent(ids.join(','))}`, { signal: H.timeoutSignal(30000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'REQUEST_FAILED');
  return data.results || {};
}

let channelQuery = '';
let managingChannels = false;
let channelGroupFilter = 'all';
let channelOnlyNew = false;
let channelSort = 'recent';
let groupTargetId = null;

function syncManageMode() {
  for (const list of document.querySelectorAll('.channel-list')) {
    list.classList.toggle('is-managing', managingChannels);
  }
  for (const id of ['#manage-channels', '#manage-channels-sheet']) {
    const btn = $(id);
    if (!btn) continue;
    btn.setAttribute('aria-pressed', String(managingChannels));
    btn.textContent = managingChannels ? 'მზადაა' : 'მართვა';
  }
  for (const btn of document.querySelectorAll('.chan-seg-btn, .chan-sort-btn')) {
    btn.disabled = managingChannels;
  }
}

function unreadBadge(count) {
  const badge = el('span', 'n', String(count));
  badge.setAttribute('aria-label', `${count} ახალი`);
  return badge;
}

function buildAllRow() {
  const row = el('div', 'channel-row');
  if (state.settings.channel === 'all') row.classList.add('is-active');
  const select = el('button', 'channel-select');
  select.type = 'button';
  select.dataset.channelId = 'all';
  select.setAttribute('aria-pressed', String(state.settings.channel === 'all'));
  select.append(el('span', 'channel-name', 'ყველა'));
  const unread = S.unread(state);
  if (unread) select.append(unreadBadge(unread));
  select.addEventListener('click', () => {
    state.settings.channel = 'all';
    persistSoon();
    closeDialog(channelDialog);
    render(true);
  });
  row.append(select);
  return row;
}

function buildChannelRow(channel) {
  const row = el('div', 'channel-row');
  if (state.settings.channel === channel.id) row.classList.add('is-active');
  const select = el('button', 'channel-select');
  select.type = 'button';
  select.dataset.channelId = channel.id;
  select.setAttribute('aria-pressed', String(state.settings.channel === channel.id));
  select.title = channel.title;
  const monogram = el('span', 'channel-monogram', Array.from(channel.title.trim() || '#')[0].toUpperCase());
  monogram.setAttribute('aria-hidden', 'true');
  select.append(monogram, el('span', 'channel-name', channel.title));
  const unread = S.unread(state, channel.id);
  if (unread) select.append(unreadBadge(unread));
  select.addEventListener('click', () => {
    state.settings.channel = state.settings.channel === channel.id ? 'all' : channel.id;
    persistSoon();
    closeDialog(channelDialog);
    render(true);
  });

  const groupBtn = el('button', 'channel-group-btn');
  groupBtn.type = 'button';
  groupBtn.dataset.groupChannelId = channel.id;
  groupBtn.title = `ჯგუფი: ${channel.group || 'უჯგუფო'}`;
  groupBtn.setAttribute('aria-label', `ჯგუფის შეცვლა: ${channel.title}`);
  groupBtn.append(iconEl('i-tag', 'icon icon-sm'));
  groupBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    openGroupDialog(channel);
  });

  const remove = el('button', 'channel-remove');
  remove.type = 'button';
  remove.dataset.removeChannelId = channel.id;
  remove.title = `არხის წაშლა: ${channel.title}`;
  remove.setAttribute('aria-label', `არხის წაშლა: ${channel.title}`);
  remove.append(iconEl('i-trash', 'icon icon-sm'));
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    const snapshot = S.detachChannel(state, channel.id);
    if (!snapshot) return;
    persistNow();
    closeDialog(channelDialog);
    render(true);
    if (window.matchMedia('(min-width: 981px)').matches) {
      $('#manage-channels').focus({ preventScroll: true });
    } else {
      $('#channel-picker-btn').focus({ preventScroll: true });
    }
    toast('არხი წაშლილია', {
      label: 'გაუქმება',
      onClick: () => {
        if (!S.restoreChannel(state, snapshot)) return;
        persistNow();
        render(true);
        toast('არხი დაბრუნებულია');
      }
    });
  });
  row.append(select, groupBtn, remove);
  return row;
}

function appendGroupHeading(container, label, count, unreadCount = 0) {
  const head = el('div', 'channel-group-head');
  const meta = el('span', 'channel-group-meta');
  if (unreadCount > 0) meta.append(unreadBadge(unreadCount));
  meta.append(el('span', 'k', String(count)));
  head.append(el('span', null, label), meta);
  container.append(head);
}

function renderChannelList(container, query) {
  container.textContent = '';
  container.append(buildAllRow());
  const q = query.trim().toLowerCase();
  let channels = q ? state.channels.filter((c) => c.title.toLowerCase().includes(q)) : state.channels;
  if (channelGroupFilter === '__ungrouped__') channels = channels.filter((c) => !c.group);
  else if (channelGroupFilter !== 'all') channels = channels.filter((c) => c.group === channelGroupFilter);
  if (channelOnlyNew && !managingChannels) {
    channels = channels.filter((c) => S.unread(state, c.id) > 0 || c.id === state.settings.channel);
  }
  if (!state.channels.length) {
    container.append(el('p', 'channel-empty', 'ჯერ არხი არ გაქვს — დაამატე პირველი ზედა ღილაკით.'));
    return;
  }
  if (!channels.length) {
    const emptyMsg = channelOnlyNew && !q && channelGroupFilter === 'all'
      ? 'ახალი ვიდეო არცერთ არხზე არ არის.'
      : 'ამ ფილტრით არხი ვერ მოიძებნა.';
    container.append(el('p', 'channel-empty', emptyMsg));
    return;
  }
  const order = (list) => (managingChannels ? list
    : channelSort === 'count' ? H.sortChannelsByUnreadCount(state, list)
    : H.sortChannelsUnreadFirst(state, list));
  const groupUnread = (list) => list.reduce((sum, c) => sum + S.unread(state, c.id), 0);
  const groups = S.channelGroups(state);
  if (!q && channelGroupFilter === 'all' && groups.length) {
    const sections = groups
      .map((group) => ({ group, items: channels.filter((c) => c.group === group) }))
      .filter((section) => section.items.length);
    if (channelSort === 'count') {
      sections.sort((a, b) => groupUnread(b.items) - groupUnread(a.items));
    }
    for (const { group, items } of sections) {
      appendGroupHeading(container, group, items.length, groupUnread(items));
      for (const channel of order(items)) container.append(buildChannelRow(channel));
    }
    const ungrouped = channels.filter((c) => !c.group);
    if (ungrouped.length) {
      appendGroupHeading(container, 'უჯგუფო', ungrouped.length, groupUnread(ungrouped));
      for (const channel of order(ungrouped)) container.append(buildChannelRow(channel));
    }
    return;
  }
  for (const channel of order(channels)) container.append(buildChannelRow(channel));
}

function syncChannelFades() {
  for (const list of document.querySelectorAll('.channel-list')) {
    const wrap = list.closest('.channel-scroll');
    if (!wrap) continue;
    wrap.classList.toggle('has-top', list.scrollTop > 2);
    wrap.classList.toggle('has-bottom', list.scrollTop + list.clientHeight < list.scrollHeight - 2);
  }
}

function renderGroupControls(groups) {
  const ungroupedCount = state.channels.filter((c) => !c.group).length;
  for (const id of ['#channel-group-filter', '#channel-group-filter-sheet']) {
    const sel = $(id);
    if (!sel) continue;
    sel.textContent = '';
    sel.append(new Option('ყველა ჯგუფი', 'all'));
    for (const group of groups) sel.append(new Option(group, group));
    if (ungroupedCount) sel.append(new Option(`უჯგუფო (${ungroupedCount})`, '__ungrouped__'));
    sel.value = channelGroupFilter;
  }
  const dl = $('#group-options');
  dl.textContent = '';
  for (const group of groups) {
    const option = document.createElement('option');
    option.value = group;
    dl.append(option);
  }
}

function renderChannels() {
  const groups = S.channelGroups(state);
  if (channelGroupFilter !== 'all' && channelGroupFilter !== '__ungrouped__' && !groups.includes(channelGroupFilter)) {
    channelGroupFilter = 'all';
  }
  if (channelGroupFilter === '__ungrouped__' && !state.channels.some((c) => !c.group)) {
    channelGroupFilter = 'all';
  }
  renderChannelList($('#channels'), channelQuery);
  renderChannelList($('#channels-mobile'), channelQuery);
  $('#chan-count').textContent = state.channels.length;
  const many = state.channels.length > 7;
  $('#channel-filter-wrap').hidden = !many;
  $('#channel-search-wrap').hidden = !many;
  const showGroups = groups.length > 0;
  $('#channel-group-filter-wrap').hidden = !showGroups;
  $('#channel-group-filter-sheet-wrap').hidden = !showGroups;
  const showUnreadSeg = state.channels.length > 0;
  $('#channel-unread-filter-wrap').hidden = !showUnreadSeg;
  $('#channel-unread-filter-sheet-wrap').hidden = !showUnreadSeg;
  $('#channel-sort-wrap').hidden = !showUnreadSeg;
  $('#channel-sort-sheet-wrap').hidden = !showUnreadSeg;
  const unreadChannels = state.channels.filter((c) => S.unread(state, c.id) > 0).length;
  for (const badgeId of ['#chan-new-count', '#chan-new-count-sheet']) {
    const b = $(badgeId);
    if (!b) continue;
    b.hidden = unreadChannels === 0;
    b.textContent = String(unreadChannels);
  }
  for (const btn of document.querySelectorAll('.chan-seg-btn')) {
    btn.setAttribute('aria-pressed', String((btn.dataset.chanFilter === 'new') === channelOnlyNew));
  }
  for (const btn of document.querySelectorAll('.chan-sort-btn')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.chanSort === channelSort));
  }
  renderGroupControls(groups);
  const current = state.settings.channel === 'all'
    ? null
    : state.channels.find((c) => c.id === state.settings.channel);
  $('#channel-picker-label').textContent = current ? current.title : 'ყველა არხი';
  syncManageMode();
  requestAnimationFrame(syncChannelFades);
}

function setChannelQuery(value) {
  channelQuery = value;
  for (const id of ['#channel-filter', '#channel-search']) {
    const input = $(id);
    if (input && input.value !== value) input.value = value;
  }
  renderChannels();
}

function openDialog(dialog) {
  if (dialog && !dialog.open) dialog.showModal();
}
function stopPlayerFrame() {
  activePlayerUrl = '';
  activePlayer = null;
  const frame = $('#player-frame');
  const current = frame && frame.getAttribute('src');
  if (!current || current === 'about:blank') return;
  if (PREPARED_PLAYER && preparedReady && !preparedFailed) {
    // Keep the already-loaded player document alive: the next tap must be able
    // to start playback from the gesture without reloading the iframe.
    ytCommand('stopVideo');
    schedulePrime();
    return;
  }
  frame.src = 'about:blank';
  preparedDocId = '';
  preparedVideoId = '';
  preparedReady = false;
  stopYtHandshake();
  schedulePrime();
}
const railQuery = window.matchMedia('(min-width: 981px)');
function syncRailUi() {
  const desktop = railQuery.matches;
  const collapsed = !!state.settings.railCollapsed;
  $('.layout').classList.toggle('is-rail-closed', desktop && collapsed);
  const btn = $('#rail-toggle');
  if (!btn) return;
  const expanded = desktop ? !collapsed : channelDialog.open;
  const label = desktop
    ? (collapsed ? 'არხების ჩვენება' : 'არხების დამალვა')
    : (channelDialog.open ? 'არხების დახურვა' : 'არხების გახსნა');
  btn.setAttribute('aria-expanded', String(expanded));
  btn.setAttribute('aria-label', label);
  btn.setAttribute('aria-controls', desktop ? 'channel-rail' : 'channel-dialog');
  if (desktop) btn.removeAttribute('aria-haspopup');
  else btn.setAttribute('aria-haspopup', 'dialog');
  btn.title = label;
}
function setRailCollapsed(value) {
  state.settings.railCollapsed = !!value;
  persistSoon();
  syncRailUi();
}
$('#rail-toggle').addEventListener('click', () => {
  if (railQuery.matches) setRailCollapsed(!state.settings.railCollapsed);
  else if (channelDialog.open) closeDialog(channelDialog);
  else openChannelDialog();
});
$('#rail-close').addEventListener('click', () => {
  setRailCollapsed(true);
  $('#rail-toggle').focus({ preventScroll: true });
});
let activePlayerUrl = '';
let activePlayer = null;
// iPhone/iPad Safari refuses a YouTube embed started in the same tick as the tap
// unless the player document was ALREADY loaded before the tap. So on iOS Safari
// the dialog's iframe is primed (hidden in the closed dialog) with the top
// visible video and driven over the embed's postMessage wire (enablejsapi=1);
// a tap then just posts playVideo/loadVideoById inside the gesture. Everywhere
// else the iframe is still created on tap with autoplay=1.
const PREPARED_PLAYER = H.isIosSafari();
const YT_EMBED = 'https://www.youtube-nocookie.com/embed/';
const playerFrame = $('#player-frame');
let ytBridge = null;
let preparedDocId = '';
let preparedVideoId = '';
let preparedReady = false;
let preparedFailed = false;
let primeTimer = null;

function embedUrl(id, { autoplay = false, jsapi = false } = {}) {
  const params = new URLSearchParams();
  params.set('autoplay', autoplay ? '1' : '0');
  params.set('rel', '0');
  params.set('playsinline', '1');
  if (jsapi) params.set('enablejsapi', '1');
  return `${YT_EMBED}${encodeURIComponent(id)}?${params}`;
}

function ytPost(message) {
  if (!playerFrame || !playerFrame.contentWindow) return;
  try { playerFrame.contentWindow.postMessage(JSON.stringify(message), '*'); } catch (_) {}
}

function ytCommand(func, args = []) {
  if (!PREPARED_PLAYER || !ytBridge || !ytBridge.ready) return false;
  ytPost({ event: 'command', func, args, id: ytBridge.id });
  return true;
}

function stopYtHandshake() {
  if (!ytBridge) return;
  clearInterval(ytBridge.askTimer);
  clearTimeout(ytBridge.giveUp);
  ytBridge = null;
}

// The embed ignores anything sent before its own script ran, and only reports
// readiness after the parent says it is listening — retry until it answers.
function startYtHandshake() {
  stopYtHandshake();
  const bridge = { id: 1, ready: false, askTimer: 0, giveUp: 0 };
  ytBridge = bridge;
  preparedReady = false;
  preparedFailed = false;
  const ask = () => {
    if (ytBridge !== bridge || bridge.ready) return;
    ytPost({ event: 'listening', id: bridge.id, channel: 'widget' });
  };
  ask();
  bridge.askTimer = setInterval(ask, 500);
  bridge.giveUp = setTimeout(() => {
    if (ytBridge !== bridge || bridge.ready) return;
    stopYtHandshake();
    preparedFailed = true;
  }, 15000);
}

function onYtMessage(event) {
  if (!PREPARED_PLAYER || !ytBridge || !playerFrame) return;
  if (event.source !== playerFrame.contentWindow) return;
  let host = '';
  try { host = new URL(event.origin).hostname; } catch (_) { return; }
  if (!/(^|\.)youtube(-nocookie)?\.com$/.test(host)) return;
  let data = event.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (_) { return; }
  }
  if (!data || typeof data !== 'object') return;
  if (data.id !== undefined && data.id !== null && String(data.id) !== String(ytBridge.id)) return;
  const bridge = ytBridge;
  if (bridge.ready) return;
  bridge.ready = true;
  clearInterval(bridge.askTimer);
  clearTimeout(bridge.giveUp);
  preparedReady = true;
  preparedDocId = preparedVideoId;
  // A tap that happened while the document was still loading: start it now.
  if (playerDialog.open && activePlayer) {
    if (preparedVideoId !== activePlayer.video.id) {
      ytCommand('loadVideoById', [activePlayer.video.id]);
      preparedVideoId = activePlayer.video.id;
    } else {
      ytCommand('playVideo');
    }
  }
}
window.addEventListener('message', onYtMessage);

function onPlayerFrameLoad() {
  if (!PREPARED_PLAYER || !playerFrame) return;
  const src = playerFrame.getAttribute('src');
  if (!src || src === 'about:blank') return;
  startYtHandshake();
}
if (playerFrame) playerFrame.addEventListener('load', onPlayerFrameLoad);

function firstVisibleVideoId() {
  const shots = document.querySelectorAll('#videos .shot[data-video-id]');
  if (!shots.length) return '';
  const bar = document.querySelector('.toolbar');
  const floor = bar ? bar.getBoundingClientRect().bottom : 0;
  for (const shot of shots) {
    const rect = shot.getBoundingClientRect();
    if (rect.bottom > floor + 24 && rect.top < innerHeight) return shot.dataset.videoId || '';
  }
  return shots[0].dataset.videoId || '';
}

function primePlayer() {
  if (!PREPARED_PLAYER || !playerFrame || playerDialog.open) return;
  if (!state.channels.length || !navigator.onLine || preparedFailed) return;
  if (!preparedDocId) {
    const first = firstVisibleVideoId();
    if (!first) return;
    preparedDocId = first;
    preparedVideoId = first;
    preparedReady = false;
    playerFrame.src = embedUrl(first, { jsapi: true });
    return;
  }
  if (!preparedReady) return;
  const next = firstVisibleVideoId();
  if (next && next !== preparedVideoId) {
    preparedVideoId = next;
    ytCommand('cueVideoById', [next]);
  }
}

function schedulePrime() {
  if (!PREPARED_PLAYER) return;
  clearTimeout(primeTimer);
  primeTimer = setTimeout(() => { primeTimer = null; primePlayer(); }, 320);
}
addEventListener('scroll', schedulePrime, { passive: true });

function openPlayerFrame(video) {
  if (!playerFrame) return;
  if (PREPARED_PLAYER) {
    if (preparedReady && !preparedFailed) {
      if (preparedVideoId === video.id) ytCommand('playVideo');
      else {
        ytCommand('loadVideoById', [video.id]);
        preparedVideoId = video.id;
      }
      return;
    }
    const src = playerFrame.getAttribute('src');
    if (!preparedFailed && preparedDocId === video.id && src && src !== 'about:blank') return;
    preparedDocId = video.id;
    preparedVideoId = video.id;
    preparedReady = false;
    playerFrame.src = embedUrl(video.id, { autoplay: true, jsapi: true });
    return;
  }
  playerFrame.src = embedUrl(video.id, { autoplay: true });
}

function openPlayer(channel, video) {
  const safeId = encodeURIComponent(video.id);
  activePlayerUrl = `https://www.youtube.com/watch?v=${safeId}`;
  activePlayer = { channel, video };
  playerDialog.classList.toggle('is-short', !!video.short);
  $('#player-title').textContent = video.title;
  $('#player-channel').textContent = channel.title;
  $('#player-open').href = activePlayerUrl;
  openDialog(playerDialog);
  openPlayerFrame(video);
  syncPlayerSeen();
  requestAnimationFrame(() => $('#player-close').focus());
}
function syncPlayerSeen() {
  const btn = $('#player-seen');
  if (!btn) return;
  if (!activePlayer) { btn.hidden = true; return; }
  const tracked = state.channels.find((c) => c.id === activePlayer.channel.id);
  const savedEntry = (state.saved || []).find((s) => s.videoId === activePlayer.video.id && s.channelId === activePlayer.channel.id);
  const live = !!tracked && ((state.videos[tracked.id] || []).some((v) => v.id === activePlayer.video.id) || !!savedEntry);
  const isNew = tracked ? S.isNew(tracked, activePlayer.video) : false;
  btn.hidden = false;
  btn.disabled = !live;
  btn.textContent = isNew ? 'ვნახე' : '✓ ნანახია';
  btn.setAttribute('aria-pressed', String(!isNew));
  btn.title = !live ? 'ვიდეო არხის მიმდინარე სიაში აღარ არის' : isNew ? 'ნანახად მონიშვნა' : 'ნანახიდან მოხსნა';
  btn.setAttribute('aria-label', `${isNew ? 'ნანახად მონიშნე' : 'ნანახიდან მოხსენი'}: ${activePlayer.video.title}`);
}
function closeDialog(dialog) {
  if (!dialog || !dialog.open) return;
  dialog.close();
  if (dialog === addDialog) $('#add-open').setAttribute('aria-expanded', 'false');
  if (dialog === channelDialog) {
    $('#channel-picker-btn').setAttribute('aria-expanded', 'false');
    if (managingChannels) {
      managingChannels = false;
      syncManageMode();
    }
    syncRailUi();
  }
  if (dialog === groupDialog) groupTargetId = null;
  if (dialog === playerDialog) stopPlayerFrame();
  if (dialog === filterDialog) syncFilterUi();
}
function openAddDialog() {
  setAddError('');
  openDialog(addDialog);
  $('#add-open').setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => $('#add-input').focus());
}
function openChannelDialog() {
  managingChannels = false;
  syncManageMode();
  setChannelQuery('');
  openDialog(channelDialog);
  $('#channel-picker-btn').setAttribute('aria-expanded', 'true');
  syncRailUi();
  requestAnimationFrame(syncChannelFades);
}

function setGroupError(msg) {
  const box = $('#group-error');
  box.textContent = msg || '';
  box.hidden = !msg;
  $('#group-input').setAttribute('aria-invalid', msg ? 'true' : 'false');
}

function openGroupDialog(channel) {
  groupTargetId = channel.id;
  setGroupError('');
  $('#group-input').value = channel.group || '';
  openDialog(groupDialog);
  requestAnimationFrame(() => {
    const input = $('#group-input');
    input.focus();
    input.select();
  });
}

function resetChannelFilters() {
  channelQuery = '';
  channelGroupFilter = 'all';
  channelOnlyNew = false;
  channelSort = 'recent';
  for (const id of ['#channel-filter', '#channel-search']) {
    const input = $(id);
    if (input) input.value = '';
  }
}

function resetFilters() {
  resetChannelFilters();
  state.settings.onlyNew = false;
  state.settings.q = '';
  state.settings.channel = 'all';
  state.settings.kind = 'all';
  state.settings.dur = 'any';
  state.settings.sort = 'new';
  persistSoon();
  render(true);
}

function videoFiltersActive() {
  return activeFilterCount() > 0;
}

function showAllVideos() {
  const changed = state.settings.channel !== 'all'
    || state.settings.view !== 'feed'
    || state.settings.q
    || state.settings.onlyNew
    || videoFiltersActive()
    || channelQuery
    || channelGroupFilter !== 'all'
    || channelOnlyNew
    || channelSort !== 'recent';
  if (!changed) return;
  state.settings.view = 'feed';
  resetFilters();
}

function setView(view) {
  const next = view === 'saved' ? 'saved' : 'feed';
  if ((state.settings.view || 'feed') === next) return;
  state.settings.view = next;
  persistSoon();
  render(true);
}

function makeMoreRow(remaining) {
  const li = el('li', 'more-row');
  const btn = el('button', 'btn', `მეტის ჩვენება (${remaining})`);
  btn.type = 'button';
  btn.addEventListener('click', loadMore);
  li.append(btn);
  return li;
}

function setupMoreObserver(active) {
  if (moreObserver) {
    moreObserver.disconnect();
    moreObserver = null;
  }
  if (!active || !('IntersectionObserver' in window)) return;
  const row = $('#videos .more-row');
  if (!row) return;
  moreObserver = new IntersectionObserver((entries) => {
    if (!row.isConnected) return;
    if (entries.some((entry) => entry.isIntersecting)) loadMore();
  }, { rootMargin: '800px 0px' });
  moreObserver.observe(row);
}

function loadMore() {
  if (shownCount >= lastRows.length) return;
  const next = H.pageRows(lastRows.slice(shownCount), H.PAGE_SIZE).rows;
  if (!next.length) return;
  const list = $('#videos');
  const more = list.querySelector('.more-row');
  const keepFocus = !!(more && more.contains(document.activeElement));
  if (more) more.remove();
  const start = shownCount;
  const frag = document.createDocumentFragment();
  next.forEach(({ channel, video }, i) => frag.append(buildCard(channel, video, start + i)));
  shownCount += next.length;
  list.append(frag);
  if (shownCount < lastRows.length) list.append(makeMoreRow(lastRows.length - shownCount));
  setupMoreObserver(shownCount < lastRows.length);
  if (keepFocus) {
    const btn = list.querySelector('.more-row button');
    if (btn) btn.focus({ preventScroll: true });
  }
}

function hasHeroCard() {
  return (state.settings.view || 'feed') === 'feed'
    && (state.settings.layout || 'grid') === 'grid'
    && state.settings.channel === 'all'
    && !state.settings.q.trim()
    && !videoFiltersActive();
}

function buildCard(channel, video, index) {
  const isNew = S.isNew(channel, video);
  const savedView = state.settings.view === 'saved';
  const savedEntry = (state.saved || []).find((s) => s.videoId === video.id && s.channelId === channel.id);
  const trackedChannel = state.channels.some((c) => c.id === channel.id)
    && ((state.videos[channel.id] || []).some((v) => v.id === video.id) || !!savedEntry);
  const saved = !!savedEntry;
  const card = el('li', `card ${isNew ? 'is-new' : 'is-seen'}`);
  const safeId = encodeURIComponent(video.id);
  const watch = `https://www.youtube.com/watch?v=${safeId}`;

  const shot = el('a', 'shot');
  shot.dataset.videoId = video.id;
  shot.href = watch;
  shot.target = '_blank';
  shot.rel = 'noopener noreferrer';
  shot.setAttribute('aria-label', `დაკვრა: ${video.title}`);
  shot.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    openPlayer(channel, video);
  });
  const img = new Image();
  // Featured hero card on wide screens: try the hi-res thumbnail for a sharp hero
  // (skip for non-hero views and Shorts, which rarely have 16:9 maxresdefault thumbnails).
  img.src = (index === 0 && hasHeroCard() && !video.short && matchMedia('(min-width:981px)').matches)
    ? `https://i.ytimg.com/vi/${safeId}/maxresdefault.jpg`
    : (video.thumb || S.THUMB(video.id));
  img.alt = '';
  img.loading = index < 6 ? 'eager' : 'lazy';
  img.decoding = 'async';
  img.width = 320;
  img.height = 180;
  img.addEventListener('error', () => {
    const fb = S.THUMB(video.id);
    if (img.src !== fb) img.src = fb;
  }, { once: true });
  shot.append(img);
  if (isNew) shot.append(el('span', 'badge-new', 'ახალი'));
  else if (savedView) shot.append(el('span', 'badge-seen', 'ნანახი'));
  const play = el('span', 'play');
  play.setAttribute('aria-hidden', 'true');
  play.append(iconEl('i-play', 'icon'));
  shot.append(play);
  const durationText = H.formatDuration(video.duration);
  if (durationText) shot.append(el('span', 'badge-dur', durationText));
  if (video.short) shot.append(el('span', 'badge-short', 'შორტი'));

  const body = el('div', 'card-body');
  const chLine = el('p', 'ch');
  const chBtn = el('button', 'ch-btn', channel.title);
  chBtn.type = 'button';
  chBtn.disabled = !state.channels.some((c) => c.id === channel.id);
  chBtn.title = chBtn.disabled
    ? 'არხი წაშლილია'
    : state.settings.channel === channel.id ? 'ყველა არხის ჩვენება' : `გაფილტვრა: ${channel.title}`;
  chBtn.addEventListener('click', () => {
    state.settings.channel = state.settings.channel === channel.id ? 'all' : channel.id;
    persistSoon();
    render(true);
  });
  chLine.append(chBtn);
  body.append(chLine);
  const heading = el('h2');
  const link = el('a', null, video.title);
  link.href = watch;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    openPlayer(channel, video);
  });
  heading.append(link);
  body.append(heading);

  const meta = el('p', 'meta');
  const rel = H.relTime(video.published);
  if (rel) {
    meta.append(el('span', 'meta-date', rel));
    meta.append(el('span', 'sep', '·'));
  }
  meta.append(el('span', 'meta-views', `${(Number(video.views) || 0).toLocaleString('ka-GE')} ნახვა`));
  const mark = el('button', 'mark', isNew ? 'ვნახე' : '✓ ნანახია');
  mark.type = 'button';
  mark.disabled = !trackedChannel;
  mark.dataset.seen = isNew ? '0' : '1';
  mark.dataset.channelId = channel.id;
  mark.dataset.videoId = video.id;
  mark.setAttribute('aria-pressed', String(!isNew));
  mark.title = !trackedChannel ? 'ვიდეო არხის მიმდინარე სიაში აღარ არის' : isNew ? 'ნანახად მონიშვნა' : 'ნანახიდან მოხსნა';
  mark.setAttribute('aria-label', `${isNew ? 'ნანახად მონიშნე' : 'ნანახიდან მოხსენი'}: ${video.title}`);
  mark.addEventListener('click', () => {
    const changed = S.toggleSeen(state, channel.id, video.id);
    if (!changed) {
      toast('ვიდეო ვეღარ მოინიშნა — არხის მიმდინარე სიაში აღარ არის');
      return;
    }
    persistSoon();
    render();
  });
  const save = el('button', 'save');
  save.type = 'button';
  save.dataset.channelId = channel.id;
  save.dataset.videoId = video.id;
  save.setAttribute('aria-pressed', String(saved));
  save.title = saved ? 'შენახულიდან წაშლა' : 'შენახვა Watch Later-ში';
  save.setAttribute('aria-label', `${saved ? 'შენახულიდან წაშალე' : 'შეინახე Watch Later-ში'}: ${video.title}`);
  save.append(iconEl('i-bookmark', 'icon icon-sm'));
  save.addEventListener('click', () => {
    const nowSaved = S.toggleSaved(state, channel, video);
    persistSoon();
    toast(nowSaved ? 'შენახულია Watch Later-ში' : 'ამოღებულია შენახულიდან');
    render();
  });
  const copy = el('button', 'copy');
  copy.type = 'button';
  copy.title = 'YouTube-ლინკის კოპირება';
  copy.setAttribute('aria-label', `YouTube-ლინკის კოპირება: ${video.title}`);
  copy.append(iconEl('i-copy', 'icon icon-sm'));
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(watch);
      toast('ლინკი დაკოპირებულია');
    } catch (_) {
      toast('კოპირება ვერ მოხდა — გახსენი ვიდეო და დააკოპირე იქიდან');
    }
  });

  // ღილაკები ცალკე ზოლში — ყოველთვის ერთ ხაზზე, meta-ს ტექსტს აღარ უზიარებს ადგილს
  const acts = el('div', 'card-acts');
  acts.append(mark, save, copy);

  body.append(meta, acts);
  card.append(shot, body);
  return card;
}

function renderVideos(resetPaging = false) {
  const list = $('#videos');
  const rows = H.filterRows(state);
  lastRows = rows;
  if (resetPaging) shownCount = 0;
  $('#count').textContent = `${rows.length} ვიდეო`;

  const isList = (state.settings.layout || 'grid') === 'list';
  list.classList.toggle('is-list', isList);
  list.classList.toggle('has-hero', hasHeroCard() && rows.length > 0);
  list.textContent = '';
  list.classList.toggle('enter', enterNext);
  if (enterNext) enterNext = false;

  // Skeleton tiles while the first batch of data is in flight (fresh add / import).
  if (!rows.length && (busy || adding)) {
    setupMoreObserver(false);
    for (let i = 0; i < 6; i++) {
      const sk = el('li', 'card skeleton');
      sk.setAttribute('aria-hidden', 'true');
      const shot = el('div', 'shot');
      const body = el('div', 'card-body');
      body.append(el('div', 'bar bar-ch'), el('div', 'bar bar-t1'), el('div', 'bar bar-t2'), el('div', 'bar bar-meta'));
      sk.append(shot, body);
      list.append(sk);
    }
    return;
  }

  const page = H.pageRows(rows, Math.max(shownCount, H.PAGE_SIZE));
  const frag = document.createDocumentFragment();
  page.rows.forEach(({ channel, video }, index) => frag.append(buildCard(channel, video, index)));
  shownCount = page.rows.length;
  list.append(frag);
  if (page.hasMore) list.append(makeMoreRow(page.total - shownCount));
  setupMoreObserver(page.hasMore);
  schedulePrime();

  if (!rows.length) {
    if (state.settings.view === 'saved') {
      const hasFilters = state.settings.q.trim() || state.settings.channel !== 'all' || videoFiltersActive();
      const msg = hasFilters
        ? 'შენახულ ვიდეოებში ამ ფილტრით ვერაფერი მოიძებნა.'
        : 'ჯერ არაფერი გაქვს შენახული — ნაკადში ბარათზე სანიშნეს დააჭირე.';
      const actions = [];
      if (hasFilters) actions.push({ label: 'ფილტრების გასუფთავება', onClick: resetFilters });
      actions.push({ label: 'ნაკადზე დაბრუნება', onClick: () => setView('feed') });
      setStatus(msg, 'empty', actions);
    } else if (!state.channels.length) setStatus('ჯერ არხი არ გაქვს — დაამატე პირველი და აქ მხოლოდ მისი ახალი ვიდეოები გამოჩნდება.', 'empty', [{ label: 'არხის დამატება', onClick: openAddDialog }]);
    else {
      const msg = state.settings.onlyNew
        ? 'ახალი ვიდეო ჯერ არ არის. გამორთე „მხოლოდ ახალი“ ძველის სანახავად.'
        : 'ამ ფილტრით ვიდეო არ მოიძებნა.';
      setStatus(msg, 'empty', [{ label: 'ფილტრების გასუფთავება', onClick: resetFilters }]);
    }
  } else {
    setStatus('');
  }
}

function captureFocus() {
  const active = document.activeElement;
  if (!active || !active.dataset) return null;
  if ((active.classList.contains('mark') || active.classList.contains('save')) && active.dataset.videoId && active.dataset.channelId) {
    const kind = active.classList.contains('save') ? 'save' : 'mark';
    return { sel: `.${kind}[data-channel-id="${CSS.escape(active.dataset.channelId)}"][data-video-id="${CSS.escape(active.dataset.videoId)}"]` };
  }
  if (active.dataset.channelId) {
    return { sel: `[data-channel-id="${CSS.escape(active.dataset.channelId)}"]` };
  }
  if (active.dataset.removeChannelId) {
    return { sel: `[data-remove-channel-id="${CSS.escape(active.dataset.removeChannelId)}"]` };
  }
  return null;
}

function render(resetPaging = false) {
  const focusTarget = captureFocus();
  renderChannels();
  syncRailUi();
  renderVideos(resetPaging);
  const totalUnread = S.unread(state);
  const scopeUnread = S.unread(state, state.settings.channel);
  const badge = $('#unread');
  badge.hidden = !scopeUnread;
  badge.textContent = String(scopeUnread);
  const savedView = state.settings.view === 'saved';
  const savedCount = Array.isArray(state.saved) ? state.saved.length : 0;
  document.title = savedView
    ? `${savedCount ? `(${savedCount}) ` : ''}შენახული — YouTube Hub`
    : `${totalUnread ? `(${totalUnread}) ` : ''}YouTube Hub`;
  for (const tab of document.querySelectorAll('.feed-tab')) {
    tab.setAttribute('aria-pressed', String((tab.dataset.view === 'saved') === savedView));
  }
  const savedBadge = $('#saved-count');
  savedBadge.hidden = !savedCount;
  savedBadge.textContent = String(savedCount);
  const onlyNewInput = $('#only-new');
  onlyNewInput.disabled = savedView;
  onlyNewInput.checked = !savedView && state.settings.onlyNew;
  const onlyNewSwitch = onlyNewInput.closest('.switch');
  if (onlyNewSwitch) {
    onlyNewSwitch.classList.toggle('is-disabled', savedView);
    onlyNewSwitch.title = savedView ? 'შენახულ ვიდეოებზე „მხოლოდ ახალი“ არ მოქმედებს' : '';
  }
  const searchInput = $('#search');
  if (document.activeElement !== searchInput) searchInput.value = state.settings.q;
  const current = state.settings.channel === 'all'
    ? null
    : state.channels.find((c) => c.id === state.settings.channel);
  $('#feed-scope').textContent = savedView
    ? (current ? `შენახული: ${current.title}` : 'შენახული ვიდეოები')
    : (current ? current.title : 'ყველა არხი');
  const refreshed = state.settings.lastRefreshAt ? H.relTime(state.settings.lastRefreshAt) : '';
  $('#last-refresh').textContent = refreshed ? `განახლდა ${refreshed}` : 'ჯერ არ განახლებულა';
  syncCheckbar();
  syncFilterUi();
  syncPlayerSeen();
  const isList = (state.settings.layout || 'grid') === 'list';
  const layoutLabel = isList ? 'ბადის ხედი' : 'სიის ხედი';
  const layoutIcon = isList ? '#i-grid' : '#i-list';
  for (const [btnId, labelId] of [['#layout-toggle', null], ['#layout-toggle-mobile', '#layout-toggle-mobile-label']]) {
    const btn = $(btnId);
    if (!btn) continue;
    btn.setAttribute('aria-pressed', String(isList));
    btn.setAttribute('aria-label', layoutLabel);
    if (!labelId) btn.title = layoutLabel;
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', layoutIcon);
    if (labelId && $(labelId)) $(labelId).textContent = layoutLabel;
  }
  const markLabel = state.settings.channel === 'all' ? 'ყველა ნანახად' : 'არხი ნანახად';
  const markAria = savedView
    ? 'შენახულ ხედში მიუწვდომელია'
    : state.settings.channel === 'all'
      ? 'ყველა ვიდეო ნანახად მონიშნე'
      : 'ამ არხის ყველა ვიდეო ნანახად მონიშნე';
  for (const [btnId, labelId] of [['#mark-all', '#mark-all-label'], ['#mark-all-mobile', '#mark-all-mobile-label']]) {
    const btn = $(btnId);
    if (!btn) continue;
    btn.disabled = savedView || scopeUnread === 0;
    btn.setAttribute('aria-label', markAria);
    const label = $(labelId);
    if (label) label.textContent = markLabel;
  }
  if (focusTarget) {
    const elToFocus = [...document.querySelectorAll(focusTarget.sel)].find((n) => n.getClientRects().length);
    if (elToFocus) elToFocus.focus({ preventScroll: true });
  }
}

function syncPayload(src = state) {
  return S.syncPayloadState(src);
}

function updateSyncUi(override) {
  const status = $('#sync-status');
  if (!status) return;
  if (override) {
    status.textContent = override;
  } else if (!syncCfg.key) {
    status.textContent = 'სინქრონიზაცია გამორთულია';
  } else if (syncCfg.lastSyncAt) {
    status.textContent = `სინქრონიზებულია · ${H.relTime(syncCfg.lastSyncAt)}`;
  } else {
    status.textContent = 'ჯერ არ სინქრონიზებულა';
  }
  $('#sync-off').hidden = !syncCfg.key;
  const input = $('#sync-key');
  if (input && document.activeElement !== input) input.value = syncCfg.key;
}

function httpErrorCode(res) {
  const code = (res.data && res.data.error) || 'SYNC_FAILED';
  const detail = res.data && res.data.detail ? ` ${res.data.detail}` : '';
  return `${code}${detail} HTTP_${res.status}`;
}

function syncErrorText(error) {
  const code = String((error && error.message) || '');
  const name = String((error && error.name) || '');
  if (code === 'UNAUTHORIZED') return 'კოდი არასწორია';
  if (code === 'SYNC_NOT_CONFIGURED') return 'სერვერზე სინქრონიზაცია გამორთულია';
  if (code === 'SYNC_CONFLICT') return 'კონფლიქტი — სცადე ხელახლა';
  if (code.startsWith('TOO_LARGE') || code.endsWith('HTTP_413')) return 'მონაცემები ძალიან დიდია სინქრონიზაციისთვის';
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'Failed to fetch') return 'ინტერნეტმა დააგვიანა — სცადე ხელახლა';
  return code ? `სინქრონიზაცია ვერ მოხდა (${code})` : 'სინქრონიზაცია ვერ მოხდა';
}

async function syncRequest(method, body) {
  const res = await fetch('/api/sync', {
    method,
    headers: { 'x-sync-key': syncCfg.key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: H.timeoutSignal(15000)
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function applyMerged(merged) {
  state.channels = merged.channels;
  state.videos = merged.videos;
  state.saved = merged.saved;
  state.deletedChannels = merged.deletedChannels || {};
  state.deletedSaved = merged.deletedSaved || {};
  if (merged.settings) state.settings = merged.settings;
}

function refreshMissingVideos() {
  const missing = new Set(
    state.channels
      .filter((c) => !(state.videos[c.id] && state.videos[c.id].length))
      .map((c) => c.id)
  );
  if (missing.size) refresh(true, missing);
}

function updateAccountUi(override) {
  const signedIn = !!cloud;
  const out = $('#account-signed-out');
  const inn = $('#account-signed-in');
  const legacy = $('#legacy-sync');
  const rec = $('#account-recovery');
  if (rec) rec.hidden = !recoveryOpen;
  if (out) out.hidden = signedIn || recoveryOpen;
  if (inn) inn.hidden = !signedIn || recoveryOpen;
  if (legacy) legacy.hidden = signedIn || recoveryOpen;
  if (recoveryOpen) {
    const st = $('#recovery-status');
    if (st) st.textContent = override || '';
    return;
  }
  if (signedIn) {
    const email = $('#account-email');
    if (email) email.textContent = cloud.user.email || cloud.user.name || '';
    const st = $('#cloud-status');
    if (st) {
      st.textContent = override || (cloud.lastSyncAt ? `სინქრონიზებულია · ${H.relTime(cloud.lastSyncAt)}` : 'ჯერ არ სინქრონიზულა');
    }
  } else if (override) {
    const st = $('#auth-status');
    if (st) st.textContent = override;
  }
}

function isTransientNetworkError(error) {
  const name = String((error && error.name) || '');
  const code = String((error && error.message) || '');
  return name === 'TimeoutError' || name === 'AbortError' || name === 'TypeError'
    || /Failed to fetch|fetch failed|NetworkError/i.test(code);
}

function cloudErrorText(error) {
  const code = String((error && error.message) || '');
  if (code === 'UNAUTHORIZED') return 'სესია ამოიწურა — ხელახლა შედი';
  if (code === 'SYNC_CONFLICT') return 'კონფლიქტი — სცადე ხელახლა';
  if (isTransientNetworkError(error)) return 'ინტერნეტმა დააგვიანა — სცადე ხელახლა';
  return code ? `სინქრონიზაცია ვერ მოხდა (${code})` : 'სინქრონიზაცია ვერ მოხდა';
}

function authErrorText(error) {
  const msg = String((error && error.message) || '');
  if (/Invalid login credentials/i.test(msg)) return 'ელფოსტა ან პაროლი არასწორია';
  if (/Email not confirmed/i.test(msg)) return 'ელფოსტა ჯერ არ დაგიმტკიცებია — გახსენი წერილის ლინკი';
  if (/already registered|already been registered/i.test(msg)) return 'ეს ელფოსტა უკვე დარეგისტრირებულია — შედი';
  if (/Password should be at least/i.test(msg)) return 'პაროლი ძალიან მოკლეა';
  if (/rate limit|too many/i.test(msg)) return 'ძალიან ბევრი ცდა — ცოტა ხანში სცადე';
  if (/only request this after|For security purposes/i.test(msg)) return 'ცოტა ხანში სცადე — ერთწუთიანი ლიმიტია';
  if (/Failed to fetch/i.test(msg)) return 'ინტერნეტმა დააგვიანა — სცადე ხელახლა';
  return msg ? `შესვლა ვერ მოხდა (${msg})` : 'შესვლა ვერ მოხდა';
}

async function ensureCloudSession() {
  if (!cloud) return null;
  if (!C.sessionExpired(cloud)) return cloud;
  const session = cloud;
  const epoch = cloudEpoch;
  const last = cloud.lastSyncAt || null;
  try {
    const data = await C.refreshSession(CLOUD, cloud.refresh_token);
    if (epoch !== cloudEpoch || cloud !== session) return cloud;
    cloud = C.toSession(data, cloud);
    cloud.lastSyncAt = last;
    saveCloud();
    return cloud;
  } catch (error) {
    if (epoch !== cloudEpoch || cloud !== session) return cloud;
    // ქსელის დროებითი გათიშვა სესიას არ უნდა შლიდეს — refresh token კვლავ ვარგისია.
    if (isTransientNetworkError(error)) throw error;
    clearCloud();
    updateAccountUi('სესია ამოიწურა — ხელახლა შედი');
    return null;
  }
}

async function cloudRequest(fn) {
  try {
    return await fn(cloud);
  } catch (error) {
    if (String(error && error.message) !== 'UNAUTHORIZED' || !cloud) throw error;
    cloud = { ...cloud, expires_at: 0 };
    const session = await ensureCloudSession();
    if (!session) throw new Error('UNAUTHORIZED');
    return fn(cloud);
  }
}

async function cloudSyncNow({ silent = false } = {}) {
  if (cloudSyncing) { cloudPending = true; return; }
  if (!cloud) {
    if (!silent) toast('ჯერ ანგარიშში არ ხარ შესული');
    return;
  }
  const epoch = cloudEpoch;
  cloudSyncing = true;
  let dirty = false;
  updateAccountUi('სინქრონდება…');
  try {
    const session = await ensureCloudSession();
    if (!session || epoch !== cloudEpoch) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const remote = await cloudRequest((s) => C.fetchState(CLOUD, s));
      if (epoch !== cloudEpoch) return;
      const merged = S.mergeStates(state, remote ? remote.state : null);
      applyMerged(merged);
      dirty = true;
      const mergedJson = H.stableJson(syncPayload(merged));
      if (!remote) {
        const row = await cloudRequest((s) => C.insertState(CLOUD, s, syncPayload()));
        if (!row) continue;
      } else if (H.stableJson(remote.state) !== mergedJson) {
        const row = await cloudRequest((s) => C.updateState(CLOUD, s, remote.rev, syncPayload()));
        if (!row) continue;
      }
      if (epoch !== cloudEpoch) return;
      cloud.lastSyncAt = new Date().toISOString();
      saveCloud();
      if (!S.save(state)) toast('მეხსიერება აივსო — წაშალე ძველი არხი ან გააკეთე ექსპორტი');
      dirty = false;
      render();
      updateAccountUi();
      if (!silent) toast('სინქრონიზებულია');
      cloudLastSync = Date.now();
      refreshMissingVideos();
      return;
    }
    throw new Error('SYNC_CONFLICT');
  } catch (error) {
    if (epoch !== cloudEpoch) return;
    if (dirty) {
      S.save(state);
      render();
    }
    updateAccountUi(cloudErrorText(error));
    if (!silent) toast(cloudErrorText(error));
  } finally {
    cloudSyncing = false;
    if (cloudPending) {
      cloudPending = false;
      autoCloudSync();
    }
  }
}

function autoCloudSync() {
  if (!cloud) return;
  if (cloudSyncing) {
    cloudPending = true;
    return;
  }
  const wait = SYNC_MIN_GAP - (Date.now() - cloudLastSync);
  if (wait > 0) {
    if (!cloudTimer) {
      cloudTimer = setTimeout(() => {
        cloudTimer = null;
        autoCloudSync();
      }, wait);
    }
    return;
  }
  if (cloudTimer) {
    clearTimeout(cloudTimer);
    cloudTimer = null;
  }
  cloudLastSync = Date.now();
  cloudSyncNow({ silent: true });
}

function flushCloudSync() {
  if (!cloud) return;
  if (cloudTimer) {
    clearTimeout(cloudTimer);
    cloudTimer = null;
  }
  if (cloudSyncing) {
    cloudPending = true;
    return;
  }
  cloudLastSync = 0;
  autoCloudSync();
}

async function syncNow({ silent = false } = {}) {
  if (syncing) { pendingSync = true; return; }
  if (!syncCfg.key) {
    if (!silent) toast('ჩაწერე სინქრონიზაციის კოდი');
    return;
  }
  const epoch = syncEpoch;
  const key = syncCfg.key;
  syncing = true;
  let dirty = false;
  updateSyncUi('სინქრონდება…');
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const got = await syncRequest('GET');
      if (got.status === 401) throw new Error('UNAUTHORIZED');
      if (got.status !== 200) throw new Error(httpErrorCode(got));
      if (epoch !== syncEpoch || key !== syncCfg.key) return;
      const merged = S.mergeStates(state, got.data.state);
      const mergedJson = H.stableJson(syncPayload(merged));
      const remoteJson = got.data.state === null ? null : H.stableJson(got.data.state);
      applyMerged(merged);
      dirty = true;
      if (remoteJson !== mergedJson) {
        const put = await syncRequest('PUT', { rev: got.data.rev, state: syncPayload() });
        if (put.status === 409) {
          applyMerged(S.mergeStates(state, put.data.state));
          continue;
        }
        if (put.status !== 200) throw new Error(httpErrorCode(put));
      }
      if (epoch !== syncEpoch || key !== syncCfg.key) return;
      syncCfg.lastSyncAt = new Date().toISOString();
      saveSyncCfg();
      if (!S.save(state)) toast('მეხსიერება აივსო — წაშალე ძველი არხი ან გააკეთე ექსპორტი');
      dirty = false;
      render();
      updateSyncUi();
      if (!silent) toast('სინქრონიზებულია');
      lastAutoSync = Date.now();
      refreshMissingVideos();
      return;
    }
    throw new Error('SYNC_CONFLICT');
  } catch (error) {
    if (epoch !== syncEpoch || key !== syncCfg.key) return;
    if (dirty) {
      S.save(state);
      render();
    }
    updateSyncUi(syncErrorText(error));
    if (!silent) toast(syncErrorText(error));
  } finally {
    syncing = false;
    if (pendingSync) {
      pendingSync = false;
      autoSync();
    }
  }
}

function autoSync() {
  if (cloud) { autoCloudSync(); return; }
  if (!syncCfg.key) return;
  if (syncing) {
    pendingSync = true;
    return;
  }
  const wait = SYNC_MIN_GAP - (Date.now() - lastAutoSync);
  if (wait > 0) {
    if (!syncTimer) {
      syncTimer = setTimeout(() => {
        syncTimer = null;
        autoSync();
      }, wait);
    }
    return;
  }
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  lastAutoSync = Date.now();
  syncNow({ silent: true });
}

function flushSync() {
  if (cloud) { flushCloudSync(); return; }
  if (!syncCfg.key) return;
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  if (syncing) {
    pendingSync = true;
    return;
  }
  lastAutoSync = 0;
  autoSync();
}

let adding = false;
async function addChannel(raw) {
  if (adding) return;
  const epoch = stateEpoch;
  adding = true;
  const input = $('#add-input');
  const submitBtn = $('#add-form button[type="submit"]');
  const submitLabel = submitBtn.textContent;
  input.disabled = true;
  submitBtn.disabled = true;
  submitBtn.setAttribute('aria-busy', 'true');
  submitBtn.textContent = 'მოწმდება…';
  setAddError('');
  try {
    const data = await api(raw);
    if (epoch !== stateEpoch) return;
    if (!S.addChannel(state, data.channel)) {
      input.value = '';
      setAddError('ეს არხი უკვე დამატებულია.');
      return;
    }
    S.addVideos(state, data.channel.id, data.items, { approximateDates: data.source === 'html' });
    persistNow();
    input.value = '';
    replayEnter();
    render(true);
    closeDialog(addDialog);
    toast(`დამატებულია: ${data.channel.title || data.channel.id}`);
  } catch (error) {
    const reason = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      ? 'UPSTREAM_TIMEOUT'
      : isTransientNetworkError(error) ? 'NETWORK' : (error && error.message) || '';
    const map = {
      CHANNEL_NOT_FOUND: 'არხი ვერ მოიძებნა — შეამოწმე ლინკი.',
      BAD_HOST: 'მხოლოდ youtube.com ლინკები.',
      BAD_PATH: 'ეს ლინკი არხს არ ჰგავს. გამოიყენე @handle ან /channel/UC… ლინკი.',
      BAD_URL: 'ლინკი არასწორია.',
      EMPTY: 'ჩასვი არხის ლინკი.',
      REQUEST_FAILED: 'სერვერმა ვერ უპასუხა — სცადე ხელახლა.',
      NETWORK: 'ინტერნეტთან კავშირი ვერ დამყარდა — სცადე ხელახლა.',
      UPSTREAM_TIMEOUT: 'YouTube-მა დააგვიანა — სცადე ხელახლა.',
      FEED_INVALID: 'არხის ფიდი დროებით მიუწვდომელია.',
      FEED_FAILED: 'YouTube-ის ფიდ-სერვერი დროებით ავარიულია — სცადე რამდენიმე წუთში.'
    };
    setAddError(map[reason] || (reason ? `დამატება ვერ მოხდა (${reason}).` : 'დამატება ვერ მოხდა — სცადე ხელახლა.'));
  } finally {
    adding = false;
    input.disabled = false;
    submitBtn.disabled = false;
    submitBtn.removeAttribute('aria-busy');
    submitBtn.textContent = submitLabel;
    if (epoch !== stateEpoch) render();
  }
}

async function refresh(force, retryIds = null) {
  if (busy) {
    const ids = retryIds && retryIds.size ? new Set(retryIds) : null;
    if (!refreshPending) refreshPending = { force: !!force, retryIds: ids };
    else {
      refreshPending.force = refreshPending.force || !!force;
      if (!ids) refreshPending.retryIds = null;
      else if (refreshPending.retryIds) for (const id of ids) refreshPending.retryIds.add(id);
    }
    return;
  }
  if (!state.channels.length) return;
  if (!force && state.settings.lastRefreshAt && Date.now() - new Date(state.settings.lastRefreshAt).getTime() < TTL) {
    return;
  }
  const retrySet = retryIds && retryIds.size ? retryIds : null;
  const targets = retrySet ? state.channels.filter((c) => retrySet.has(c.id)) : [...state.channels];
  if (!targets.length) return;

  busy = true;
  const epoch = stateEpoch;
  const refreshBtn = $('#refresh');
  refreshBtn.disabled = true;
  refreshBtn.setAttribute('aria-busy', 'true');
  checkState = { active: true, done: 0, total: targets.length, failed: 0 };
  syncCheckbar();
  renderVideos(); // skeleton tiles if there is nothing to show yet

  const failures = [];
  let failedIds = null;
  let succeeded = 0;
  let done = 0;
  let renderTimer = null;
  const queueRender = () => {
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (epoch === stateEpoch) renderVideos();
    }, 120);
  };
  const markFailed = (channel) => {
    failures.push(channel.title);
    if (!failedIds) failedIds = new Set();
    failedIds.add(channel.id);
  };

  // One serverless call resolves up to 10 channels in parallel, so 120
  // channels take 12 requests (3 in flight) instead of 120 sequential calls.
  const queue = H.chunk(targets.map((c) => c.id), 10);
  const worker = async () => {
    while (queue.length) {
      const ids = queue.shift();
      let results = null;
      try {
        results = await apiBatch(ids);
      } catch (_) {
        // whole batch failed: every id below is recorded as a failure
      }
      if (epoch !== stateEpoch) return;
      let changed = false;
      for (const id of ids) {
        const channel = state.channels.find((c) => c.id === id);
        if (!channel) continue;
        const result = results && results[id];
        if (!result || !result.ok) {
          markFailed(channel);
          continue;
        }
        S.renameChannel(state, channel.id, result.channel && result.channel.title);
        S.addVideos(state, channel.id, result.items, { approximateDates: result.source === 'html' });
        succeeded++;
        changed = true;
      }
      done += ids.length;
      checkState.done = Math.min(done, targets.length);
      syncCheckbar();
      if (changed) persistSoon();
      queueRender();
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
  } finally {
    if (renderTimer) clearTimeout(renderTimer);
    refreshBtn.disabled = false;
    refreshBtn.removeAttribute('aria-busy');
    checkState.active = false;
    checkState.failed = failures.length;
    busy = false;
  }
  const pending = refreshPending;
  refreshPending = null;
  if (epoch !== stateEpoch) {
    // state was replaced (import/reset) while we were in flight — do not touch it
    render();
    if (pending) refresh(pending.force, pending.retryIds);
    return;
  }
  if (succeeded > 0 || failures.length === 0) state.settings.lastRefreshAt = new Date().toISOString();
  persistNow();
  render();
  if (failures.length) {
    toast(`ვერ ჩაიტვირთა: ${failures.slice(0, 3).join(', ')}${failures.length > 3 ? '…' : ''}`, {
      label: 'თავიდან ცდა',
      onClick: () => refresh(true, failedIds)
    });
  } else if (state.channels.length) {
    toast('განახლებულია');
  }
  if (pending) refresh(pending.force, pending.retryIds);
}

$('#add-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = $('#add-input').value.trim();
  if (!value) {
    setAddError('ჩასვი არხის ლინკი.');
    $('#add-input').focus();
    return;
  }
  addChannel(value);
});

$('#add-open').addEventListener('click', openAddDialog);
$('#brand-home').addEventListener('click', showAllVideos);
$('#channel-picker-btn').addEventListener('click', openChannelDialog);
function toggleManageMode() {
  managingChannels = !managingChannels;
  renderChannels();
}
$('#manage-channels').addEventListener('click', toggleManageMode);
$('#manage-channels-sheet').addEventListener('click', toggleManageMode);
document.querySelectorAll('.chan-seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.chanFilter === 'new';
    if (channelOnlyNew === next) return;
    channelOnlyNew = next;
    renderChannels();
  });
});
document.querySelectorAll('.chan-sort-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.chanSort === 'count' ? 'count' : 'recent';
    if (channelSort === next) return;
    channelSort = next;
    renderChannels();
  });
});
$('#channel-filter').addEventListener('input', (event) => setChannelQuery(event.target.value));
$('#channel-search').addEventListener('input', (event) => setChannelQuery(event.target.value));
for (const selId of ['#channel-group-filter', '#channel-group-filter-sheet']) {
  const sel = $(selId);
  if (!sel) continue;
  sel.addEventListener('change', (event) => {
    channelGroupFilter = event.target.value;
    renderChannels();
  });
}
document.querySelectorAll('.feed-tab').forEach((tab) => {
  tab.addEventListener('click', () => setView(tab.dataset.view));
});

$('#group-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!groupTargetId) { closeDialog(groupDialog); return; }
  const target = state.channels.find((c) => c.id === groupTargetId);
  if (!target) {
    setGroupError('არხი ვერ მოიძებნა.');
    return;
  }
  const raw = $('#group-input').value;
  const focusId = groupTargetId;
  S.setChannelGroup(state, groupTargetId, raw);
  persistNow();
  closeDialog(groupDialog);
  render(true);
  const btn = [...document.querySelectorAll('.channel-group-btn')].find((n) =>
    n.dataset.groupChannelId === focusId && n.getClientRects().length
  );
  if (btn) btn.focus({ preventScroll: true });
  toast(raw.trim() ? 'ჯგუფი შენახულია' : 'არხი უჯგუფოა');
});
document.querySelectorAll('.channel-list').forEach((list) => {
  list.addEventListener('scroll', syncChannelFades, { passive: true });
});
addEventListener('resize', () => { syncChannelFades(); syncRailUi(); });

for (const dialog of [addDialog, channelDialog, groupDialog, playerDialog, filterDialog]) {
  if (!dialog) continue;
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });
  for (const btn of dialog.querySelectorAll('[data-dialog-close]')) {
    btn.addEventListener('click', () => closeDialog(dialog));
  }
}
addDialog.addEventListener('close', () => $('#add-open').setAttribute('aria-expanded', 'false'));
channelDialog.addEventListener('close', () => {
  $('#channel-picker-btn').setAttribute('aria-expanded', 'false');
  if (managingChannels) {
    managingChannels = false;
    renderChannels();
  }
  syncRailUi();
});
groupDialog.addEventListener('close', () => { groupTargetId = null; });
playerDialog.addEventListener('close', stopPlayerFrame);
filterDialog.addEventListener('close', () => syncFilterUi());

$('#refresh').addEventListener('click', () => refresh(true));

function markAllSeen() {
  if (state.settings.view === 'saved') return;
  const ids = S.channelIds(state);
  if (!ids.length || S.unread(state, state.settings.channel) === 0) return;
  const snapshot = H.snapshotSeenState(state, ids);
  const now = new Date().toISOString();
  for (const id of ids) S.markChannelSeen(state, id, now);
  persistSoon();
  render();
  toast(state.settings.channel === 'all' ? 'ყველა არხი ნანახად აღნიშნულია' : 'არხი ნანახად აღნიშნულია', {
    label: 'გაუქმება',
    onClick: () => {
      H.restoreSeenState(state, snapshot);
      persistSoon();
      render();
      toast('მონიშვნა გაუქმებულია');
    }
  });
}

$('#player-seen').addEventListener('click', () => {
  if (!activePlayer) return;
  const changed = S.toggleSeen(state, activePlayer.channel.id, activePlayer.video.id);
  if (!changed) {
    toast('ვიდეო ვეღარ მოინიშნა — არხის მიმდინარე სიაში აღარ არის');
    return;
  }
  persistSoon();
  render();
});
$('#player-copy').addEventListener('click', async () => {
  if (!activePlayerUrl) return;
  try {
    await navigator.clipboard.writeText(activePlayerUrl);
    toast('ლინკი დაკოპირებულია');
  } catch (_) {
    toast('კოპირება ვერ მოხდა — გამოიყენე „YouTube-ზე გახსნა“');
  }
});

// Swipe-to-dismiss for the mobile channel picker bottom sheet.
(() => {
  const card = channelDialog.querySelector('.dialog-card');
  const handle = channelDialog.querySelector('.sheet-handle');
  const head = channelDialog.querySelector('.dialog-head');
  let startY = 0;
  let dy = 0;
  let dragging = false;
  const onStart = (e) => {
    if (!channelDialog.open || !window.matchMedia('(max-width: 980px)').matches) return;
    if (e.target.closest('button, input, select')) return;
    startY = e.touches[0].clientY;
    dy = 0;
    dragging = true;
    channelDialog.classList.add('is-dragging');
  };
  const onMove = (e) => {
    if (!dragging) return;
    dy = Math.max(0, e.touches[0].clientY - startY);
    card.style.transform = dy ? `translateY(${dy}px)` : '';
  };
  const onEnd = () => {
    if (!dragging) return;
    dragging = false;
    channelDialog.classList.remove('is-dragging');
    card.style.transform = '';
    if (dy > 80) closeDialog(channelDialog);
    dy = 0;
  };
  for (const elZone of [handle, head]) {
    if (!elZone) continue;
    elZone.addEventListener('touchstart', onStart, { passive: true });
    elZone.addEventListener('touchmove', onMove, { passive: true });
    elZone.addEventListener('touchend', onEnd);
    elZone.addEventListener('touchcancel', onEnd);
  }
})();

function toggleLayout() {
  state.settings.layout = (state.settings.layout || 'grid') === 'list' ? 'grid' : 'list';
  persistSoon();
  render();
}
$('#layout-toggle').addEventListener('click', toggleLayout);
$('#layout-toggle-mobile').addEventListener('click', () => {
  $('#toolbar-more').open = false;
  toggleLayout();
});

$('#mark-all').addEventListener('click', markAllSeen);
$('#mark-all-mobile').addEventListener('click', () => {
  $('#toolbar-more').open = false;
  markAllSeen();
});

function setOnlyNew(value) {
  state.settings.onlyNew = value;
  persistSoon();
  render(true);
}

$('#only-new').addEventListener('change', (event) => setOnlyNew(event.target.checked));

function activeFilterCount() {
  let n = 0;
  if ((state.settings.kind || 'all') !== 'all') n++;
  if ((state.settings.dur || 'any') !== 'any') n++;
  if ((state.settings.sort || 'new') !== 'new') n++;
  return n;
}

function syncFilterUi() {
  const current = {
    kind: state.settings.kind || 'all',
    dur: state.settings.dur || 'any',
    sort: state.settings.sort || 'new'
  };
  for (const btn of document.querySelectorAll('.filter-btn')) {
    const key = btn.dataset.kind !== undefined ? 'kind' : btn.dataset.dur !== undefined ? 'dur' : 'sort';
    btn.setAttribute('aria-pressed', String(current[key] === btn.dataset[key]));
  }
  const count = activeFilterCount();
  const badge = $('#filter-count');
  if (badge) {
    badge.hidden = !count;
    badge.textContent = String(count);
  }
  const toggle = $('#filter-toggle');
  if (toggle) {
    toggle.setAttribute('aria-pressed', String(count > 0));
    toggle.setAttribute('aria-expanded', String(!!filterDialog && filterDialog.open));
  }
  const mobileLabel = $('#filter-open-mobile-label');
  if (mobileLabel) mobileLabel.textContent = count ? `ფილტრები (${count})` : 'ფილტრები';
}

function openFilterDialog() {
  openDialog(filterDialog);
  syncFilterUi();
  requestAnimationFrame(() => {
    const first = filterDialog.querySelector('.filter-btn');
    if (first && first.focus) first.focus();
  });
}

function setVideoFilter(key, value) {
  if (state.settings[key] === value) return;
  state.settings[key] = value;
  persistSoon();
  render(true);
  syncFilterUi();
}

for (const btn of document.querySelectorAll('.filter-btn')) {
  btn.addEventListener('click', () => {
    if (btn.dataset.kind !== undefined) setVideoFilter('kind', btn.dataset.kind);
    else if (btn.dataset.dur !== undefined) setVideoFilter('dur', btn.dataset.dur);
    else if (btn.dataset.sort !== undefined) setVideoFilter('sort', btn.dataset.sort);
  });
}
$('#filter-toggle').addEventListener('click', openFilterDialog);
$('#filter-open-mobile').addEventListener('click', () => {
  $('#toolbar-more').open = false;
  openFilterDialog();
});
$('#filter-clear').addEventListener('click', () => {
  state.settings.kind = 'all';
  state.settings.dur = 'any';
  state.settings.sort = 'new';
  persistSoon();
  render(true);
  syncFilterUi();
});

$('#search').addEventListener('input', (event) => {
  state.settings.q = event.target.value;
  persistSoon();
  renderVideos(true);
});

const toolbar = $('.toolbar');
const searchToggle = $('#search-toggle');
function openSearch() {
  toolbar.classList.add('is-search-open');
  searchToggle.setAttribute('aria-expanded', 'true');
  requestAnimationFrame(() => $('#search').focus());
}
function clearSearch() {
  if (!state.settings.q) return;
  state.settings.q = '';
  $('#search').value = '';
  persistSoon();
  renderVideos(true);
}
function closeSearch(clear = false) {
  if (!toolbar.classList.contains('is-search-open')) return;
  toolbar.classList.remove('is-search-open');
  searchToggle.setAttribute('aria-expanded', 'false');
  if (clear) clearSearch();
  searchToggle.focus({ preventScroll: true });
}
searchToggle.addEventListener('click', () => {
  if (toolbar.classList.contains('is-search-open')) closeSearch(true);
  else openSearch();
});

document.addEventListener('click', (event) => {
  const more = $('#toolbar-more');
  if (more && more.open && !more.contains(event.target)) more.open = false;
});

function closePanel(restoreFocus = false) {
  const panel = $('#settings');
  if (panel.hidden) return;
  panel.hidden = true;
  const toggle = $('#settings-toggle');
  toggle.setAttribute('aria-expanded', 'false');
  if (restoreFocus) toggle.focus();
}

$('#settings-toggle').addEventListener('click', () => {
  const panel = $('#settings');
  if (panel.hidden) {
    panel.hidden = false;
    $('#settings-toggle').setAttribute('aria-expanded', 'true');
    updateSyncUi();
    updateAccountUi();
    $('#settings-close').focus();
  } else {
    closePanel(true);
  }
});

$('#settings-close').addEventListener('click', () => closePanel(true));

$('#sync-now').addEventListener('click', () => {
  const value = $('#sync-key').value.trim();
  if (!value) {
    toast('ჩაწერე სინქრონიზაციის კოდი');
    $('#sync-key').focus();
    return;
  }
  if (value !== syncCfg.key) {
    syncEpoch++;
    syncCfg = { key: value, lastSyncAt: null };
    saveSyncCfg();
  }
  syncNow();
});

$('#sync-key').addEventListener('change', (event) => {
  const value = event.target.value.trim();
  if (value === syncCfg.key) return;
  syncEpoch++;
  syncCfg = { key: value, lastSyncAt: null };
  saveSyncCfg();
  updateSyncUi();
  if (value) syncNow({ silent: true });
});

$('#sync-off').addEventListener('click', () => {
  syncEpoch++;
  clearTimeout(syncTimer);
  syncTimer = null;
  pendingSync = false;
  syncCfg = { key: '', lastSyncAt: null };
  try { localStorage.removeItem(SYNC_STORE); } catch (_) {}
  $('#sync-key').value = '';
  updateSyncUi();
  toast('სინქრონიზაცია გამორთულია');
});

function readAuthForm() {
  const email = $('#auth-email').value.trim();
  const password = $('#auth-password').value;
  if (!email || !password) {
    updateAccountUi('შეავსე ელფოსტა და პაროლი');
    return null;
  }
  return { email, password };
}

$('#email-auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (authBusy) return;
  const form = readAuthForm();
  if (!form) return;
  authBusy = true;
  updateAccountUi('შემოწმება…');
  try {
    const data = await C.signInWithPassword(CLOUD, form.email, form.password);
    applyAuthResult(data);
    $('#auth-password').value = '';
    render();
    updateAccountUi();
    cloudSyncNow({ silent: true });
    toast('შესული ხარ');
  } catch (error) {
    updateAccountUi(authErrorText(error));
  } finally {
    authBusy = false;
  }
});

$('#auth-signup').addEventListener('click', async () => {
  if (authBusy) return;
  const form = readAuthForm();
  if (!form) return;
  authBusy = true;
  updateAccountUi('იქმნება…');
  try {
    const data = await C.signUpWithPassword(CLOUD, form.email, form.password);
    if (data.access_token) {
      applyAuthResult(data);
      $('#auth-password').value = '';
      render();
      updateAccountUi();
      cloudSyncNow({ silent: true });
      toast('რეგისტრაცია დასრულდა');
    } else if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      updateAccountUi('ეს ელფოსტა უკვე დარეგისტრირებულია — შედი');
    } else {
      updateAccountUi('დამადასტურებელი წერილი გაიგზავნა — გახსენი ლინკი და შემდეგ შედი');
    }
  } catch (error) {
    updateAccountUi(authErrorText(error));
  } finally {
    authBusy = false;
  }
});

$('#cloud-sync-now').addEventListener('click', () => cloudSyncNow());

$('#sign-out').addEventListener('click', async () => {
  if (authBusy) return;
  authBusy = true;
  try {
    if (cloud) await C.signOut(CLOUD, cloud.access_token);
  } catch (_) {}
  clearCloud();
  updateAccountUi();
  updateSyncUi();
  toast('გასული ხარ');
  authBusy = false;
  if (syncCfg.key) autoSync();
});

$('#forgot-password').addEventListener('click', async () => {
  if (authBusy) return;
  const email = $('#auth-email').value.trim();
  if (!email) {
    updateAccountUi('ჩაწერე ელფოსტა ზემოთ ველში და მერე დააჭირე „დაგავიწყდა პაროლი?"');
    return;
  }
  authBusy = true;
  updateAccountUi('იგზავნება…');
  try {
    await C.recoverPassword(CLOUD, email, location.origin + '/');
    updateAccountUi('წერილი გაიგზავნა — შეამოწმე ელფოსტა და გახსენი ლინკი');
  } catch (error) {
    updateAccountUi(authErrorText(error));
  } finally {
    authBusy = false;
  }
});

$('#password-reset-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (authBusy || !cloud) return;
  const password = $('#new-password').value;
  const st = $('#recovery-status');
  if (!password || password.length < 8) {
    if (st) st.textContent = 'ახალი პაროლი მინიმუმ 8 სიმბოლო უნდა იყოს';
    return;
  }
  authBusy = true;
  if (st) st.textContent = 'ინახება…';
  try {
    await C.updatePassword(CLOUD, cloud.access_token, password);
    recoveryOpen = false;
    $('#new-password').value = '';
    if (st) st.textContent = '';
    render();
    updateAccountUi();
    cloudSyncNow({ silent: true });
    toast('პაროლი შეიცვალა');
  } catch (error) {
    if (st) st.textContent = authErrorText(error);
  } finally {
    authBusy = false;
  }
});

async function handleRecovery() {
  const tok = C.recoveryTokens(location.hash);
  if (!tok) return;
  history.replaceState(null, '', location.pathname);
  try {
    const user = await C.getUser(CLOUD, tok.access_token);
    cloudEpoch++;
    cloud = C.toSession({ access_token: tok.access_token, refresh_token: tok.refresh_token, user });
    cloud.lastSyncAt = null;
    saveCloud();
    recoveryOpen = true;
    $('#settings').hidden = false;
    $('#settings-toggle').setAttribute('aria-expanded', 'true');
    updateAccountUi();
    $('#new-password').focus();
  } catch (_) {
    toast('ბმული არასწორია ან ვადა გაუვიდა — მოითხოვე ახალი');
  }
}

document.addEventListener('click', (event) => {
  const panel = $('#settings');
  if (panel.hidden) return;
  if (panel.contains(event.target) || $('#settings-toggle').contains(event.target)) return;
  closePanel();
});

$('#export').addEventListener('click', () => {
  persistNow();
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const link = el('a');
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = `youtube-hub-ge-${new Date().toISOString().slice(0, 10)}.json`;
  link.hidden = true;
  document.body.append(link);
  link.click();
  setTimeout(() => {
    link.remove();
    URL.revokeObjectURL(url);
  }, 1500);
  toast('ექსპორტი ჩამოტვირთულია');
});

$('#import').addEventListener('change', async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data || !Array.isArray(data.channels)) throw new Error('SHAPE');
    if (state.channels.length && !confirm('იმპორტი ჩაანაცვლებს არსებულ არხებს და ისტორიას. გავაგრძელო?')) return;
    const before = state.channels.length;
    resetChannelFilters();
    cancelPersist();
    stateEpoch++;
    state = S.importState(data, state.settings);
    state.settings.channel = 'all';
    state.settings.q = '';
    persistNow();
    replayEnter();
    render(true);
    toast(before ? `იმპორტი: ${state.channels.length} არხი` : `დამატებულია ${state.channels.length} არხი`);
    await refresh(true);
  } catch (_) {
    toast('ფაილი არასწორია — საჭიროა ექსპორტირებული JSON');
  } finally {
    event.target.value = '';
  }
});

$('#reset').addEventListener('click', () => {
  if (!confirm('ყველა არხი და ისტორია წაიშლება. დარწმუნებული ხარ?')) return;
  resetChannelFilters();
  cancelPersist();
  stateEpoch++;
  S.clear();
  state = S.load();
  replayEnter();
  render(true);
  toast('გასუფთავებულია');
});

document.addEventListener('keydown', (event) => {
  const active = document.activeElement;
  const typing = !!(active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
  if (event.key === 'Escape') {
    if (playerDialog.open) { closeDialog(playerDialog); return; }
    if (filterDialog.open) { closeDialog(filterDialog); return; }
    if (groupDialog.open) { closeDialog(groupDialog); return; }
    if (addDialog.open) { closeDialog(addDialog); return; }
    if (channelDialog.open) { closeDialog(channelDialog); return; }
    const more = $('#toolbar-more');
    if (more && more.open) { more.open = false; return; }
    if (toolbar.classList.contains('is-search-open')) { closeSearch(true); return; }
    const panelOpen = !$('#settings').hidden;
    closePanel(panelOpen);
    if (typing) active.blur();
    return;
  }
  if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
  if ([addDialog, channelDialog, groupDialog, playerDialog, filterDialog].some((d) => d && d.open) || !$('#settings').hidden) return;
  if (event.key === '/') { event.preventDefault(); openSearch(); return; }
  if (event.code === 'KeyR' || event.key.toLowerCase() === 'r') { refresh(true); return; }
  if ((event.code === 'KeyM' || event.key.toLowerCase() === 'm') && state.settings.view !== 'saved' && S.unread(state, state.settings.channel) > 0) {
    markAllSeen();
    return;
  }
  const navKey = event.key.toLowerCase();
  const isNext = event.code === 'KeyJ' || navKey === 'j';
  const isPrev = event.code === 'KeyK' || navKey === 'k';
  if (isNext || isPrev) {
    const links = [...document.querySelectorAll('#videos .card:not(.skeleton) h2 a')];
    if (!links.length) return;
    const current = links.indexOf(document.activeElement);
    let next = isNext ? (current < 0 ? 0 : current + 1) : (current < 0 ? links.length - 1 : current - 1);
    next = Math.max(0, Math.min(links.length - 1, next));
    event.preventDefault();
    links[next].focus({ preventScroll: false });
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    persistNow();
    // აპიდან გასვლისას (განსაკუთრებით iOS PWA-ზე) ცვლილება მაშინვე ავიდეს ღრუბელში:
    // ფონურ რეჟიმში ტაიმერები იჩერება და დაყოვნებული სინქი ვერ ასწრებს.
    flushSync();
    return;
  }
  // Re-render even when the TTL hasn't expired so relative timestamps
  // ("განახლდა: 5 წთ", video ages) don't sit stale for hours.
  render();
  refresh(false);
  autoSync();
});
addEventListener('pagehide', () => {
  persistNow();
  flushSync();
});

if ('serviceWorker' in navigator) {
  addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

render();
updateSyncUi();
updateAccountUi();
handleRecovery().then(() => {
  updateAccountUi();
  if (cloud) setTimeout(() => cloudSyncNow({ silent: true }), 1200);
  else if (syncCfg.key) setTimeout(() => syncNow({ silent: true }), 1200);
});
refresh(false);
