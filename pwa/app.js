// @ts-check — type-checked against ./types.d.ts (see tsconfig.json). Dev-only:
// `@ts-check` + JSDoc are comments the browser ignores, so nothing ships changes.
/* bridge — phone client.
   Talks to the daemon over REST + Server-Sent Events.

   This file is the native-ESM entry (index.html loads it with
   <script type="module">) AND the shared core. The peeled feature modules
   imported just below pull the helpers/state they need ($, state, api, …) back
   out of this core, and this core calls their entry points in turn. No build
   step ships: the browser loads app.js and each ./*.js import as plain
   same-origin files (see test/pwa/harness.js for how the tests bundle them). */

'use strict';

// Peeled feature modules (the ES-module split). Behaviour unchanged; they import
// shared helpers/state from this core, and this core calls back into them (a
// benign ESM cycle — every call is deferred to runtime, never eval-time).
import { armScreensaver, wakeScreensaver, isMomentEvent, initScreensaver } from './screensaver.js';
import { renderContextGauge, closeCompactConfirm } from './context-gauge.js';
// Appearance (theme / scenery / light drift): the module applies the saved
// look at import time (same startup point as before). The settings sheet's
// theme/wallpaper/palette setters moved with it into ./settings.js, so the spine
// now calls only applyPhase (the visibilitychange handler re-reads the light on
// wake); currentWallpaper is re-exported below for screensaver.js.
import { applyPhase } from './appearance.js';
// Pure text/time formatters (bubble markdown/linkify/thinking, bubble splitter,
// preview flattener, timestamp/date labels). Leaf module; we import the ones
// this core still calls directly.
import {
  richText, splitPleasing, plainPreview, firstLine, who,
  typingBubble, photoBox, appendStamp, localTime, dayLabel,
} from './textformat.js';
// Message & unread math (newest-message / activity / unread derivations off the
// event log + outbox). The list module imports the rest; the spine only calls
// markSeen (init / openThread / renderFeed). unreadCount rides into the list
// module (updateUnreadTotals lives there now).
import {
  markSeen, isDoubleTap, forwardText, projectChannelMemberSet, eventTouchesTarget,
} from './messagemath.js';
// #34: the conversation-fragment PNG export (selection UI lives here; the
// canvas compositor and share-sheet handoff live in the module).
import { exportSelectionPNG } from './export.js';
// Notifications (browser Notification / ServiceWorker / PushManager + /api/push).
// The module wires its own enable-push listener at import time; the spine calls
// these four entry points back.
import {
  updatePushButton, requestNotifyPermission, maybeNotify, clearDeliveredNotifications,
} from './notifications.js';
// The settings sheet + Focus toggle. Self-contained (it wires its own listeners
// at import time and reaches nothing back out of the spine); a bare import pulls
// it into the graph so those side-effects run at the same startup point as before.
// settings.js imports renderList from this core (its toggleFocus re-renders the
// list) — the re-export below keeps that a core import, avoiding a settings↔list
// cycle. renderMyStatus lives in settings.js and the list module calls it.
import './settings.js';
// The conversation list (roster view). The spine calls renderList (every
// roster/status change) and updateUnreadTotals (the feed clears unread).
import { renderList, updateUnreadTotals } from './list.js';
// Mobile Magnus: hamburger drawer, #/magnus roster, review reader, and Phase 2 intents.
import {
  refreshMagnus, handleMagnusSSE, handleMagnusIntentSSE, rehydratePendingIntents,
  closeMagnusSheets, updateNavActive, renderMagnus, magnusAgentForContact,
  canSpawnInRoom, hasInflightMagnusIntent, openCreateSheetForRoom,
} from './magnus.js';
// settings.js imports renderList from this core (its toggleFocus re-renders the
// list); re-export the binding so that import resolves here — keeping renderList
// a core import and avoiding a settings↔list cycle.
export { renderList };

export const $ = (id) => document.getElementById(id);   // exported: shared by the feature modules

let activeModal = null;
const modalReturnFocus = new Map();
/** @type {HTMLElement[]} */
let modalInerted = [];

function modalFocusable(modal) {
  return Array.from(modal.querySelectorAll(
    'button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'))
    .filter((el) => !el.closest('.hidden'));
}

/** @param {HTMLElement} modal @param {HTMLElement | null} [initial] */
export function openModal(modal, initial) {
  if (!modal) return;
  if (activeModal && activeModal !== modal) closeModal(activeModal);
  modalReturnFocus.set(modal, /** @type {HTMLElement | null} */ (document.activeElement));
  modal.classList.remove('hidden');
  activeModal = modal;
  const app = $('app');
  modalInerted = Array.from(app.children)
    .filter((child) => child !== modal)
    .map((child) => /** @type {HTMLElement} */ (child));
  for (const child of modalInerted) child.inert = true;
  requestAnimationFrame(() => {
    const target = initial || modalFocusable(modal)[0];
    if (target) target.focus();
  });
}

/** @param {HTMLElement} modal */
export function closeModal(modal) {
  if (!modal) return;
  const wasOpen = !modal.classList.contains('hidden');
  modal.classList.add('hidden');
  if (activeModal === modal) activeModal = null;
  if (!activeModal) {
    for (const child of modalInerted) child.inert = false;
    modalInerted = [];
  }
  const prior = modalReturnFocus.get(modal);
  modalReturnFocus.delete(modal);
  if (wasOpen && prior && document.contains(prior)) prior.focus();
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || !activeModal) return;
  const controls = modalFocusable(activeModal);
  if (!controls.length) { e.preventDefault(); return; }
  const first = controls[0], last = controls[controls.length - 1];
  if (e.shiftKey && (document.activeElement === first || !activeModal.contains(document.activeElement))) {
    e.preventDefault(); last.focus();
  } else if (!e.shiftKey && (document.activeElement === last || !activeModal.contains(document.activeElement))) {
    e.preventDefault(); first.focus();
  }
});

// screensaver.js imports currentWallpaper from this core; re-export it from
// ./appearance.js (its new home) so that import stays byte-identical.
export { currentWallpaper } from './appearance.js';

/* ---------- appearance (theme / scenery / light drift) ----------
   Peeled into ./appearance.js (imported at the top of this file). That module
   applies the saved theme, wallpaper+fog, and palette phase at import time —
   the same startup point this block occupied — and exports the symbols the
   settings sheet + visibilitychange handler here still call (setTheme,
   setWallpaper, setPaletteSun, applyPhase, currentTheme/Wallpaper, THEMES, …). */

const HEALTH_LABELS = { working: 'working', prompt: 'waiting on you', offline: 'offline' };
const STATE_GLYPH = { sending: '🕐', sent: '✓', failed: '⚠️', queued: '📮' };
const STATE_LABEL = { sending: 'sending', sent: 'sent', failed: 'not sent', queued: 'waiting' };
const MAX_MESSAGE_BYTES = 4000; // server.go maxMessageLength — UTF-8 bytes, not JS characters
const GET_TIMEOUT_MS = 10000;

// localStorage is user-controlled and quota-backed. A single truncated JSON
// value must not brick the whole PWA before pairing/offline recovery can paint.
/** @param {string} key @param {any} fallback @param {(value:any)=>boolean} [valid] @returns {any} */
function readStoredJSON(key, fallback, valid) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const value = JSON.parse(raw);
    if (valid && !valid(value)) throw new Error('wrong storage shape');
    return value;
  } catch (_) {
    try { localStorage.removeItem(key); } catch (_) { /* unavailable storage */ }
    return fallback;
  }
}

/** @param {string} key @returns {string | null} */
function readStoredText(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}

/** @param {any} value @returns {boolean} */
function validEventCache(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const key of ['contacts', 'rooms', 'events', 'reactions']) {
    if (value[key] !== undefined && !Array.isArray(value[key])) return false;
  }
  if (value.reactions && !value.reactions.every((entry) =>
    Array.isArray(entry) && entry.length === 2 && Array.isArray(entry[1]))) return false;
  return value.lastEventId === undefined || Number.isFinite(value.lastEventId);
}

/** @param {any} event @returns {boolean} */
function validBridgeEvent(event) {
  return !!event && typeof event === 'object' && Number.isFinite(event.id) &&
    typeof event.type === 'string';
}

// The reaction whitelist — kept byte-identical to the daemon's reactionEmoji
// (httpapi.go), which 400s anything outside it.
const REACTIONS = ['👍', '❤️', '😂', '🎉', '👀', '🚀'];

// How many of a thread's newest events the feed paints on entry. A 400-message
// thread renders just this tail (instant); "↑ show earlier" widens the window a
// step at a time. Only the DOM is windowed — resolveAttentions still walks the
// FULL history, so an approval card resolved far below the fold still collapses
// (perf round, 2026-07-06).
const FEED_WINDOW = 60;
const LEGACY_TYPING_MS = 6000;
// Explicit activity is reconciled from /api/status every 30s. This longer
// bound is only a crash/lost-stop fail-safe; healthy turns end immediately on
// the server's active:false frame or reply.
const ACTIVE_TYPING_MS = 10 * 60 * 1000;

// Exported: the peeled feature modules read live app state through this object
// (screensaver: state.view; context-gauge: state.contacts/selected/view).
/** @type {State} */
export const state = {
  contacts: [],          // roster from /api/status
  rooms: [],             // shared threads from /api/status (v1: just #crew)
  events: [],            // chronological event list
  attentions: new Map(), // contact id -> latest unresolved attention event
  reactions: new Map(),  // target event id -> array of emoji (folded from 'reaction' events)
  myReactions: new Map(),// target event id -> Set of emoji THIS phone sent this session
  quote: null,           // {name, excerpt} — the bubble the composer is replying to
  selecting: false,      // #34: selection mode — taps toggle bubbles, gestures sleep
  selectedIds: new Set(),// #34: event ids checked for export (Set<number>)
  view: 'list',          // 'list' (conversation list) | 'thread' (one contact)
  selected: null,        // contact id of the open thread, or null on the list
  focus: readStoredText('focus') === '1', // list filter: only recent chats
  feedWindow: FEED_WINDOW, // newest events the open thread renders (grows on "show earlier")
  myStatus: '',          // the human's away line, delivered to agents on reach-out
  lastEventId: 0,
  lastSeen: readStoredJSON('lastSeen', {}, (v) => !!v && typeof v === 'object' && !Array.isArray(v)),
  source: null,          // EventSource
  typing: new Map(),     // contact id -> expiry ms; fed by transient events
  activeTurns: new Set(),// contact ids with explicit lifecycle (not legacy pulses)
  connected: false,      // SSE open / last request reached the bridge
  pending: [],           // local echoes + outbox (see loadPending)
  guidance: null,        // {agent, until} — a No was tapped; next message is the "do this instead"
  lastContact: null,     // ms of the last successful reach to the daemon (presence truth)
  serverStarted: null,   // daemon start unix (a change = it restarted)
  seenWake: 0,           // newest wake_to the phone has already surfaced
  wakeNote: null,        // {from,to,until} — transient "Mac was asleep X–Y" banner
  wired: false,          // one-time listeners/intervals installed (init re-runs)
  hydrated: false,       // eventCache replayed into state once (init re-runs)
  routeReady: false,     // history baseline is established exactly once
  openThreadRootId: null,// root event id of the open Slack-style reply thread sheet
  revokedRuleIds: new Set(), // rule ids revoked inline from feed chips this session
};

/* Outbox: unsent/undelivered messages, persisted so they survive an app
   restart. A restored "sending" message is unconfirmed, so it reverts to
   "queued" until a flush retries it. */
loadPending();

/* ---------- rooms (party line) ----------
   A room is a shared thread everyone sees; v1 ships exactly one, #crew. It is
   not a contact — it comes from /api/status `rooms` and lives in its own
   "room:" id namespace, so every helper keyed on a string id (unreadCount,
   newestMessage, lastActivityMs, the lastSeen cursor) just works, while the
   contact-shaped lookups (health, presence, panes) are guarded to skip it. */
/** @param {string | null} id @returns {boolean} */
export function isRoomId(id) { return typeof id === 'string' && id.startsWith('room:'); }   // exported: context-gauge.js
/** @param {string | null} id @returns {Room | null} */
function roomById(id) { return state.rooms.find((r) => r.id === id) || null; }

/** @param {string | null} roomId @returns {Contact[]} */
function roomMemberContacts(roomId) {
  const room = roomById(roomId);
  if (!room) return [];
  if (room.kind === 'project' && Array.isArray(room.members)) {
    return room.members
      .map((mid) => state.contacts.find((c) => c.id === mid))
      .filter((c) => !!c);
  }
  return state.contacts.slice();
}

/** @param {string} text @param {Contact[]} members @returns {{all: boolean, contacts: Contact[]}} */
function extractDraftMentions(text, members) {
  const re = /(?:^|[\s(])@([A-Za-z0-9][A-Za-z0-9_-]{0,63})\b/g;
  const byName = new Map(members.map((c) => [c.name.toLowerCase(), c]));
  /** @type {Contact[]} */
  const contacts = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(text || '')) !== null) {
    const handle = m[1].toLowerCase();
    if (handle === 'all' || handle === 'channel' || handle === 'here') {
      return { all: true, contacts: members };
    }
    const c = byName.get(handle);
    if (c && !seen.has(c.id)) {
      seen.add(c.id);
      contacts.push(c);
    }
  }
  return { all: false, contacts };
}

// A thread target is legitimate if it's a known contact OR a known room. A
// notification tap deep-links with contact="room:crew", so navigation must
// validate against both (never trust an id from outside to pick a target).
/** @param {string | null} id @returns {boolean} */
export function isValidTarget(id) {
  return state.contacts.some((c) => c.id === id) || state.rooms.some((r) => r.id === id);
}

// Display name for a thread id — a contact's name or a room's ("#crew"). Used
// wherever contactName() alone would return undefined for a room.
/** @param {string | null} id @returns {string | undefined} */
export function threadName(id) {   // exported: context-gauge.js
  if (isRoomId(id)) { const r = roomById(id); return (r && r.name) || '#crew'; }
  return contactName(id);
}

let reconnectDelay = 1000;   // capped exponential backoff for SSE
let reconnectTimer = null;
let initPromise = null;       // pairing/retry taps share one bootstrap
let offlineRetryTimer = null; // exactly one offline retry is armed at a time

setInterval(() => {                 // expire stale typing bubbles
  const now = Date.now();
  let changed = false;
  for (const [id, until] of state.typing) {
    if (until < now) { state.typing.delete(id); changed = true; }
  }
  if (changed) { renderFeed(); renderList(); }
}, 2000);

// Reconcile transient activity against the authoritative roster after startup
// and every status poll. Prompt health preserves an existing active turn (the
// turn is paused for approval); idle/offline removes it.
function reconcileTypingFromRoster() {
  const live = new Set(state.contacts.map((c) => c.id));
  const until = Date.now() + ACTIVE_TYPING_MS;
  for (const c of state.contacts) {
    if (c.status !== 'offline' && c.health === 'working') {
      state.typing.set(c.id, until);
      if (c.transport_flavor === 'codex') state.activeTurns.add(c.id);
    } else if (c.health !== 'prompt') {
      state.typing.delete(c.id);
      state.activeTurns.delete(c.id);
    }
  }
  for (const id of state.typing.keys()) if (!live.has(id)) state.typing.delete(id);
  for (const id of state.activeTurns) if (!live.has(id)) state.activeTurns.delete(id);
}

/* ---------- bootstrap ---------- */

async function runInit() {
  // Replay the local cache into state before the first network round-trip, so a
  // warm open paints instantly and loadHistory only has to fetch the delta since
  // the cached cursor. Guarded (once): init re-runs on pairing and the offline
  // retry loop, but the cache must fold in exactly once.
  hydrateCache();
  // Paint a warm cache before a slow or black-holed network request. Network
  // reconciliation continues in the background.
  if (state.contacts.length || state.rooms.length || state.events.length) {
    showApp();
    if (!state.routeReady) previewCachedRoute();
  }
  const result = await boundedJSON('/api/status');
  const res = result && result.response;
  if (!res) return showOffline();          // unreachable: show cached feed
  if (res.status === 401) return showPairing();
  if (!res.ok) return showOffline();
  const data = result.data;
  if (!data || typeof data !== 'object' || !Array.isArray(data.contacts) ||
      (data.rooms !== undefined && !Array.isArray(data.rooms))) return showOffline();
  state.contacts = data.contacts || [];
  state.rooms = data.rooms || [];
  state.myStatus = data.my_status || '';
  reconcileTypingFromRoster();
  noteServerClocks(data);
  setConnected(true);
  clearTimeout(offlineRetryTimer);
  offlineRetryTimer = null;
  showApp();
  await loadHistory();
  maybeHydrateAutoApproveRevokedState();
  // With the roster and history loaded, land on the view named by the URL:
  // the list, or — cold-open from a notification tap (/?contact=<id> or
  // #/c/<id>) — straight into that contact's thread. restoreView validates
  // the id against the roster (a crafted id must not select a real target).
  if (!state.routeReady) restoreView();
  if (state.view !== 'magnus') void refreshMagnus();
  connectEvents();
  // One-time wiring, guarded: init() re-runs (showOffline retry loop, the
  // pair button), and unguarded it stacked a duplicate interval and listener
  // set per run — N× polling and N× handlers after a flaky morning.
  if (!state.wired) {
    state.wired = true;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
      // Notification tap (app already open): the SW posts the contact to
      // open. Validate it against the live roster before selecting — never
      // trust a value from outside to pick the target agent.
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'open-contact') selectContactIfValid(e.data.contact);
      });
    }
    setInterval(refreshStatus, 30000);
    // Stream liveness watchdog (H12): heartbeats are real events now, so a
    // healthy stream proves itself every 25s. 70s of silence (three missed
    // beats) on a non-closed source means the socket is a zombie — readyState
    // still says OPEN, nothing flows, onerror never fires. Replace it.
    setInterval(() => {
      if (!state.source || state.source.readyState === EventSource.CLOSED) return;
      if (Date.now() - (state.lastContact || 0) <= 70000) return;
      state.source.close();
      setConnected(false);
      scheduleReconnect();
    }, 15000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        // A phone reopened hours later shouldn't still be wearing noon — read
        // the light for the current time before anything else repaints.
        applyPhase();
        // Waking from a sleep/background gap: a source that heard nothing for
        // 35s+ may be a zombie whose readyState still lies OPEN — recycle it
        // rather than trusting connectEvents' early-return (H12).
        if (state.source && Date.now() - (state.lastContact || 0) > 35000) {
          state.source.close();
        }
        refreshStatus(); connectEvents(); flushOutbox();
        clearDeliveredNotifications();   // you're looking at the app now
        // Returning to the foreground on an open thread clears its unread.
        if (state.view === 'thread' && state.selected) markSeen(state.selected);
        renderList();
        wakeScreensaver();   // #19(b): come back to a lit UI, re-arm the timer
      }
    });
    window.addEventListener('online', () => { connectEvents(); flushOutbox(); });
    window.addEventListener('offline', () => setConnected(false));
    initScreensaver();   // #19(b): wire the document-level idle detection (see ./screensaver.js)
  }
  clearDeliveredNotifications();
  updatePushButton();          // iOS only prompts on a tap, so offer a button
}

function init() {
  if (initPromise) return initPromise;
  initPromise = runInit().finally(() => { initPromise = null; });
  return initPromise;
}

/* Server unreachable (laptop asleep, daemon restarting): show the last
   cached conversation read-only, and retry until the bridge is back. The cache
   was already folded in at the top of init(); hydrateCache is idempotent (its
   guard, and ingest's id guard, skip everything already seen), so this call is
   a no-op that keeps the read-only-offline path honest on its own. */
function showOffline() {
  hydrateCache();
  showApp();
  setConnected(false);
  clearTimeout(offlineRetryTimer);
  offlineRetryTimer = setTimeout(() => {
    offlineRetryTimer = null;
    init();
  }, 5000);
}

/** @param {string} path @returns {Promise<{response:Response,data:any} | null>} */
export async function boundedJSON(path) {
  const ctrl = new AbortController();
  let timer;
  const request = (async () => {
    try {
      const response = await fetch(path, { signal: ctrl.signal });
      const data = response.ok ? await response.json().catch(() => null) : null;
      return { response, data };
    } catch (_) { return null; }
  })();
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => { ctrl.abort(); resolve(null); }, GET_TIMEOUT_MS);
  });
  const result = await Promise.race([request, timeout]);
  clearTimeout(timer);
  return result;
}

/* Persist enough to reopen warm AND to fetch only the delta next time:
   - events.slice(-300): the tail we replay into the feed offline.
   - reactions: the folded badge map. Reactions (and status) events FOLD into
     maps and never enter state.events, so they live ONLY in server history.
     Once loadHistory stops replaying from since=0, a reload would lose every
     badge older than the delta unless the map itself rides the cache — this
     field is that lifeline. (Status/away needs no caching: it re-arrives on the
     first /api/status fetch.)
   - lastEventId: the SSE/history cursor. It can exceed the last cached event's
     id — a reaction/status folded and advanced the cursor without being stored
     — so it is cached explicitly rather than re-derived from events. */
function cacheEvents() {
  try {
    localStorage.setItem('eventCache', JSON.stringify({
      contacts: state.contacts,
      rooms: state.rooms,
      events: state.events.slice(-300),
      reactions: [...state.reactions],
      lastEventId: state.lastEventId,
    }));
  } catch (e) { /* storage full — cache is best-effort */ }
}

/* Fold the persisted cache back into state, exactly once. Called at the top of
   init() (which re-runs) and again from showOffline(); the hydrated guard makes
   the second call a no-op. Ingesting with the SAME outbox reconcile loadHistory
   does keeps a cached 'sent' from re-delivering its local echo. */
function hydrateCache() {
  if (state.hydrated) return;
  state.hydrated = true;
  const cached = readStoredJSON('eventCache', null, validEventCache);
  if (!cached) return;                       // cold start: nothing cached
  state.contacts = cached.contacts || [];
  state.rooms = cached.rooms || [];
  (cached.events || []).filter(validBridgeEvent).forEach((e) => {
    // Same reconcile as loadHistory's replay (H10): a cached 'sent' the phone
    // never saw live must still drop its outbox echo, or flushOutbox re-sends it.
    if (ingest(e) && e.type === 'sent') dropPendingEcho(e.agent, e.text, e.client_id);
  });
  // Reactions folded out of state.events at cache time — restore the badge map
  // from the cached Map entries so pre-delta reactions survive the reload.
  if (cached.reactions) state.reactions = new Map(cached.reactions);
  // The cursor can sit past the newest cached event (a folded reaction/status
  // advanced it), so trust the cached cursor over the ids ingest just replayed.
  state.lastEventId = Math.max(state.lastEventId, cached.lastEventId || 0);
}

function showPairing() {
  $('pair-screen').classList.remove('hidden');
  $('app').classList.add('hidden');
}

function showApp() {
  $('pair-screen').classList.add('hidden');
  $('app').classList.remove('hidden');
  // An offline retry must not eject someone from a cached thread every five
  // seconds. Preserve the current screen; only a cold start defaults to list.
  if (state.view === 'thread' && state.selected) {
    $('thread-view').classList.remove('hidden');
    $('list-view').classList.add('hidden');
    renderFeed();
    updateThreadHeader();
  } else {
    showList();
  }
}

/* ---------- pairing ---------- */

$('pair-btn').addEventListener('click', async () => {
  const button = /** @type {HTMLButtonElement} */ ($('pair-btn'));
  const code = /** @type {HTMLInputElement} */ ($('pair-code')).value.trim();
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  const res = await fetch('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, device: navigator.userAgent.slice(0, 120) }),
  }).catch(() => null);
  if (res && res.ok) {
    $('pair-error').classList.add('hidden');
    await init();
  } else {
    $('pair-error').classList.remove('hidden');
  }
  button.disabled = false;
  button.removeAttribute('aria-busy');
});

/* ---------- data ---------- */

async function refreshStatus() {
  const result = await boundedJSON('/api/status');
  const res = result && result.response;
  // A revoked or missing device token is an auth problem, not a dead Mac:
  // route back to pairing instead of showing "unreachable" forever.
  if (res && res.status === 401) return showPairing();
  if (!res || !res.ok) return setConnected(false);
  const data = result.data;
  if (!data || typeof data !== 'object' || !Array.isArray(data.contacts) ||
      (data.rooms !== undefined && !Array.isArray(data.rooms))) return setConnected(false);
  const wasOffline = new Map(state.contacts.map((c) => [c.id, c.status === 'offline']));
  state.contacts = data.contacts || [];
  state.rooms = data.rooms || [];
  state.myStatus = data.my_status || '';
  reconcileTypingFromRoster();
  noteServerClocks(data);
  setConnected(true);
  // A contact that just came back to life can receive its queued messages.
  const revived = state.contacts.some(
    (c) => c.status !== 'offline' && wasOffline.get(c.id));
  if (revived) flushOutbox();
  pruneAttentions();
  renderList();
  if (state.view === 'thread') updateThreadHeader();
  updateAttentionBanner();
}

async function loadHistory() {
  // Fetch only what's newer than the cached cursor — a warm open pulls the
  // delta, not all 500 events. A cold start (no cache) leaves lastEventId at 0,
  // so this naturally becomes since=0, the full history.
  const result = await boundedJSON('/api/history?since=' + state.lastEventId);
  const res = result && result.response;
  if (!res || !res.ok) return;
  const data = result.data;
  if (!data || typeof data !== 'object' || !Array.isArray(data.events)) return;
  (data.events || []).forEach((e) => {
    // Reconcile the outbox against the replay exactly like the live path
    // (H10): a 'sent' we never saw live (SSE died mid-send) must still drop
    // its local echo, or the next flushOutbox re-delivers it — and after a
    // daemon restart the client_id ring is empty, so the retry types into
    // the pane a second time.
    if (ingest(e) && e.type === 'sent') dropPendingEcho(e.agent, e.text, e.client_id);
  });
  pruneAttentions();   // history replay can resurrect orphaned attentions
  cacheEvents();
  renderFeed();
  // A replay landing on an already-open thread (an offline-retry re-init) can
  // backfill content under the fold after renderFeed's synchronous stick; hold
  // the bottom as it settles — guarded, so only for a reader already at the end.
  if (state.view === 'thread' && state.selected) pinFeedBottom();
}

// Roster truth beats history replay. An attention whose clear never got
// emitted (a desk-answered prompt from before the daemon re-verified them)
// survives in history forever; the daemon's live PromptOpen flag is the
// authority on who needs approval RIGHT NOW. Prune anything the roster
// disowns so a banner can never outlive its prompt.
function pruneAttentions() {
  let changed = false;
  for (const id of [...state.attentions.keys()]) {
    const c = state.contacts.find((x) => x.id === id);
    if (!c || !c.attention) { state.attentions.delete(id); changed = true; }
  }
  if (changed) { updateAttentionBanner(); renderList(); }
}

function connectEvents() {
  if (state.source && state.source.readyState !== EventSource.CLOSED) return;
  clearTimeout(reconnectTimer);
  const source = new EventSource('/api/events?since=' + state.lastEventId);
  state.source = source;
  state.lastContact = Date.now();   // fresh socket gets its full liveness grace
  // Server heartbeat (every 25s, a named event so old clients ignore it):
  // proof the socket is genuinely alive, consumed by the H12 watchdog.
  source.addEventListener('hb', () => {
    state.lastContact = Date.now();
    setConnected(true);
  });
  source.addEventListener('magnus', (ev) => {
    state.lastContact = Date.now();
    handleMagnusSSE(/** @type {MessageEvent} */ (ev).data);
  });
  source.addEventListener('magnus_intent', (ev) => {
    state.lastContact = Date.now();
    handleMagnusIntentSSE(/** @type {MessageEvent} */ (ev).data);
  });
  source.addEventListener('projects', () => {
    state.lastContact = Date.now();
    void refreshStatus();
  });
  source.onopen = () => {
    reconnectDelay = 1000;   // healthy link — reset the backoff
    state.lastContact = Date.now();
    setConnected(true);
    refreshStatus();         // roster may have changed while we were away
    if (state.view === 'magnus' || isRoomId(state.selected)) void refreshMagnus();
    void rehydratePendingIntents();
    maybeHydrateAutoApproveRevokedState();
    flushOutbox();           // drain anything queued during the outage
  };
  // Drive reconnection ourselves (capped backoff) rather than leaning on the
  // browser's opaque retry, so we can refresh status and flush on each try.
  source.onerror = () => {
    setConnected(false);
    source.close();
    scheduleReconnect();
  };
  source.onmessage = (msg) => {
    state.lastContact = Date.now();   // any frame proves the Mac is reachable
    let event;
    try { event = JSON.parse(msg.data); } catch (_) { return; }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
    if (event.type === 'typing') {          // transient: never stored
      const explicit = typeof event.active === 'boolean';
      const active = event.active !== false;
      if (active) {
        state.typing.set(event.agent, Date.now() +
          (explicit ? ACTIVE_TYPING_MS : LEGACY_TYPING_MS));
        if (explicit) state.activeTurns.add(event.agent);
      } else {
        state.typing.delete(event.agent);
        state.activeTurns.delete(event.agent);
      }
      // Explicit lifecycle frames are newer than the last 30s roster snapshot,
      // so reflect them in the header immediately. Legacy pulse-only daemons
      // retain their old six-second behavior without rewriting health.
      if (explicit) {
        const c = state.contacts.find((x) => x.id === event.agent);
        if (c && active) c.health = 'working';
        else if (c && c.health === 'working') c.health = 'ok';
      }
      renderFeed();
      renderList();          // surface "typing…" in the contact's row preview
      if (state.view === 'thread' && eventTouchesTarget(event.agent, state.selected)) updateThreadHeader();
      return;
    }
    const added = ingest(event);
    // Drop the local echo only once the server's own 'sent' event has been
    // accepted for render — otherwise a deduped event would remove the echo
    // and leave no bubble at all.
    if (added && event.type === 'sent') dropPendingEcho(event.agent, event.text, event.client_id);
    cacheEvents();
    renderFeed();
    renderList();
    if (state.view === 'thread') updateThreadHeader();
    updateAttentionBanner();
    maybeNotify(event);
    if (added && state.view === 'thread' && eventTouchesTarget(event.agent, state.selected) &&
        (event.type === 'reply' || event.type === 'mention' || event.type === 'peer')) {
      $('message-announcer').textContent = (event.name || 'Agent') + ': ' +
        (plainPreview(event.text) || 'New message');
    }
    // #19(b): a new attention card or message must never be eaten by the
    // screensaver — wake the UI (also re-arms the idle countdown).
    if (added && isMomentEvent(event)) wakeScreensaver();
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connectEvents, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 15000);
}

/** @param {BridgeEvent} event @returns {boolean} — true when the event was pushed to the feed */
function ingest(event) {
  if (!validBridgeEvent(event)) return false;
  if (event.id <= state.lastEventId) return false;
  state.lastEventId = event.id;
  // Away statuses are roster state, not thread messages: fold a 'status' into
  // its contact and a 'mystatus' into state.myStatus, then stop before the feed.
  // They are durable (Emit, so a reconnect's history replay reaches here too),
  // but must render like a transient roster update — never a bubble (as 'typing'
  // does in connectEvents). The live onmessage path re-renders the list and
  // thread header right after ingest, so this alone keeps the phone in sync.
  if (event.type === 'status') {
    const c = state.contacts.find((x) => x.id === event.agent);
    if (c) c.away = event.text;
    return false;
  }
  if (event.type === 'mystatus') {
    state.myStatus = event.text;
    return false;
  }
  // Reactions are decorations, not thread bubbles: fold the emoji onto the
  // target event's badge list and stop before the feed (like 'status'). Durable
  // (Emit), so a reconnect's history replay rebuilds the map here too.
  if (event.type === 'reaction') {
    const arr = state.reactions.get(event.target) || [];
    if (!arr.includes(event.text)) { arr.push(event.text); state.reactions.set(event.target, arr); }
    return false;
  }
  state.events.push(event);
  if (event.type === 'attention') {
    state.attentions.set(event.agent, event);
    const c = state.contacts.find((x) => x.id === event.agent);
    if (c) c.attention = true;
  } else if (event.type === 'attention-clear' || event.type === 'approved' || event.type === 'auto-approved') {
    state.attentions.delete(event.agent);
    const c = state.contacts.find((x) => x.id === event.agent);
    if (c) c.attention = false;
  }
  if ((event.type === 'reply' || event.type === 'mention') &&
      !state.activeTurns.has(event.agent)) {
    // Claude/tmux uses legacy pulses and a visible reply is terminal. Codex
    // can emit intermediate commentary; its explicit turn lifecycle owns stop.
    state.typing.delete(event.agent);
  }
  if (event.type === 'agent-status' || event.type === 'interrupted') {
    state.typing.delete(event.agent);
    state.activeTurns.delete(event.agent);
    const c = state.contacts.find((x) => x.id === event.agent);
    if (c && c.health === 'working') c.health = 'ok';
  }
  return true;
}

/** @param {boolean} on */
function setConnected(on) {
  state.connected = !!on;
  // Both view headers carry a connection dot; keep them in lockstep.
  document.querySelectorAll('.dot').forEach((d) => {
    d.classList.toggle('on', !!on);
    d.setAttribute('aria-label', on ? 'Connected' : 'Disconnected');
  });
  updateBanner();
}

/* Slim status banner under the header. Hidden when the bridge is reachable;
   distinguishes "phone has no network" from "phone online, Mac asleep". */
function updateAttentionBanner() {
  const el = $('attn-banner');
  if (!el) return;
  // The banner lives in the thread view; on the list, the row accent + preview
  // override carry the same signal, so keep it hidden there.
  if (state.view !== 'thread') { el.classList.add('hidden'); return; }
  // the first unresolved attention that isn't already visible in the open thread/channel
  let target = null;
  for (const [id, ev] of state.attentions) {
    if (!state.selected || !eventTouchesTarget(id, state.selected)) {
      target = { id, name: ev.name };
      break;
    }
  }
  if (target) {
    el.textContent = '🔔 ' + (target.name || 'an agent') + ' needs your approval →';
    el.classList.remove('hidden');
    el.onclick = () => navigateToThread(target.id);
  } else {
    el.classList.add('hidden');
  }
}

/* Record the daemon's clocks from a /api/status payload (round 4 presence
   truth). Marks the reach time, notices a restart (started changed), and
   surfaces a fresh sleep window once as a transient banner. */
/** @param {any} data — the /api/status JSON (res.json() is untyped) */
function noteServerClocks(data) {
  if (!data) return;
  state.lastContact = Date.now();
  if (data.started) {
    if (state.serverStarted && data.started !== state.serverStarted) {
      // The daemon restarted since we last looked — reset the SSE cursor so we
      // re-sync from history rather than assuming continuity.
      state.serverStarted = data.started;
    } else if (!state.serverStarted) {
      state.serverStarted = data.started;
    }
  }
  if (data.wake_to && data.wake_to > state.seenWake) {
    state.seenWake = data.wake_to;
    // Don't cry wolf on the very first load (no prior contact to have missed).
    if (state.lastContact && state.wakeSeenOnce) {
      state.wakeNote = { from: data.wake_from, to: data.wake_to, until: Date.now() + 8000 };
      setTimeout(() => { state.wakeNote = null; updateBanner(); }, 8200);
    }
  }
  state.wakeSeenOnce = true;
}

// "HH:MM" in the phone's locale from a unix-seconds timestamp.
/** @param {number} [sec] @returns {string} */
function clockUnix(sec) {
  const d = new Date((sec || 0) * 1000);
  // isNaN(Date) coerces via Number(d) at runtime; the cast is inert (a comment)
  // and keeps that behaviour byte-identical — no d.getTime() logic change.
  return isNaN(/** @type {?} */ (d)) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function updateBanner() {
  const banner = $('conn-banner');
  const wn = state.wakeNote;
  if (wn && wn.until > Date.now()) {
    // Just reconnected after the Mac slept — say so, briefly, over any state.
    banner.textContent = '😴 Mac was asleep ' + clockUnix(wn.from) + '–' + clockUnix(wn.to) + ' — back now';
    banner.className = 'banner';
    return;
  }
  if (state.connected) {
    banner.className = 'banner hidden';
  } else if (!navigator.onLine) {
    banner.textContent = '📴 You’re offline';
    banner.className = 'banner offline';
  } else if (state.lastContact) {
    // Reachability, not just "unreachable": name when we last had the Mac, so a
    // sleeping/asleep laptop reads as a gap since HH:MM rather than a dead app.
    banner.textContent = '⚠️ Mac unreachable since ' + clockUnix(state.lastContact / 1000) + ' — retrying…';
    banner.className = 'banner';
  } else {
    banner.textContent = '⚠️ Mac unreachable — retrying…';
    banner.className = 'banner';
  }
}

/* ---------- message & unread math ----------
   Peeled into ./messagemath.js (imported at the top of this file): newestMessage,
   lastActivityMs, myLastSentMs, lastMessageMs, unreadCount, markSeen. The spine
   still calls markSeen (init / openThread / renderFeed) and unreadCount
   (updateUnreadTotals), imported back at the top; the list module imports the
   rest. */

/* ---------- navigation: list ↔ thread ----------

   Two screens, iMessage-style. history.pushState/popstate drives it so the
   platform back gesture (iOS swipe-back, Android back button) just works:
   the list sits at #/, a thread at #/c/<contactId>. openThread/showList do
   the DOM swap; navigateToThread pushes history; routeFromLocation replays
   the URL (refresh, back/forward). */

function showList() {
  const leavingThread = state.view === 'thread';
  const priorTarget = state.selected;
  exitSelectMode();          // #34: leaving the thread abandons the selection
  clearAttachment();        // a selected photo belongs to exactly one thread
  state.view = 'list';
  state.selected = null;
  document.documentElement.setAttribute('data-view', 'list');   // scenery on
  $('list-view').classList.remove('hidden');
  $('thread-view').classList.add('hidden');
  $('magnus-view')?.classList.add('hidden');
  renderList();
  updateNavActive();
  updateAttentionBanner();   // hidden on the list — rows carry the signal
  armScreensaver();          // #19(b): the list is the only view with scenery
  if (leavingThread) requestAnimationFrame(() => {
    const row = /** @type {HTMLElement | undefined} */ (Array.from(
      document.querySelectorAll('#contact-list .row'))
      .find((el) => /** @type {HTMLElement} */ (el).dataset.contactId === priorTarget));
    (row || $('list-heading')).focus();
  });
}

function showMagnus() {
  const enteringMagnus = state.view !== 'magnus';
  exitSelectMode();
  clearAttachment();
  state.view = 'magnus';
  state.selected = null;
  document.documentElement.setAttribute('data-view', 'magnus'); // solid ground
  $('list-view').classList.add('hidden');
  $('thread-view').classList.add('hidden');
  $('magnus-view')?.classList.remove('hidden');
  updateNavActive();
  updateAttentionBanner();
  wakeScreensaver();
  renderMagnus();
  void refreshMagnus();
  if (enteringMagnus) requestAnimationFrame(() => $('magnus-heading')?.focus());
}

/** @param {string} id */
function openThread(id) {
  const enteringThread = state.view !== 'thread' || state.selected !== id;
  exitSelectMode();          // #34: a selection never crosses threads
  if (enteringThread) closeReplyThread();
  if (state.selected && state.selected !== id) clearAttachment();
  state.view = 'thread';
  state.selected = id;
  document.documentElement.setAttribute('data-view', 'thread');  // scenery off
  $('thread-view').classList.remove('hidden');
  $('list-view').classList.add('hidden');
  $('magnus-view')?.classList.add('hidden');
  updateNavActive();
  if (!document.hidden) markSeen(id);
  clearDeliveredNotifications();
  updateThreadHeader();
  updateAttentionBanner();
  // Every entry lands at the newest message, so the window resets to the tail —
  // a thread you scrolled way back in last time reopens light, not wherever its
  // "show earlier" left off.
  state.feedWindow = FEED_WINDOW;
  renderFeed();
  // Entering a thread always lands on the newest message. renderFeed's sticky
  // logic only holds the bottom once you're already there; on entry the feed
  // may carry the previous thread's scroll position — and thumbs shouldn't
  // pay for history they didn't ask to read (field report, 2026-07-06).
  // pinFeedBottom re-pins as late content (a photo's <img>, a font swap)
  // inflates the feed under the fold, so the landing holds instead of drifting.
  pinFeedBottom(true);
  restoreDraft();
  updateChannelTargetBar();
  hideMentionBar($('mention-bar'));
  state.quote = null;   // a quote is a reply to THIS thread; don't carry it across
  renderQuoteChip();
  wakeScreensaver();    // #19(b): a thread has no scenery — cancel the idle timer
  if (enteringThread) requestAnimationFrame(() => $('thread-name').focus());
}

// Enter a thread and push it onto history, so back pops to the list.
/** @param {string} id */
export function navigateToThread(id) {   // exported: list.js rows navigate through it
  state.routeReady = true;
  if (state.view === 'thread' && state.selected === id) { openThread(id); return; }
  history.pushState({ view: 'thread', id }, '', '#/c/' + encodeURIComponent(id));
  openThread(id);
}

export function navigateToList() {
  state.routeReady = true;
  if (state.view === 'list') { showList(); return; }
  history.pushState({ view: 'list' }, '', '#/');
  showList();
}

export function navigateToMagnus() {
  state.routeReady = true;
  if (state.view === 'magnus') { showMagnus(); return; }
  history.pushState({ view: 'magnus' }, '', '#/magnus');
  showMagnus();
}

// Land on the view named by the URL — used by back/forward (popstate).
function routeFromLocation() {
  state.routeReady = true;
  closeTransientSurfaces();
  const h = location.hash || '';
  if (h === '#/magnus') { showMagnus(); return; }
  const m = h.match(/^#\/c\/(.+)$/);
  const id = m ? decodeURIComponent(m[1]) : null;
  if (id && isValidTarget(id)) openThread(id);
  else showList();
}

// Establish the history baseline once the roster is known: a list entry always
// sits under any thread, so back (button or swipe) returns to the list rather
// than leaving the app — even on a cold-open deep-link straight to a thread.
// The id (from #/c/<id> or the legacy ?contact= param) is honoured only if it
// is in the live roster.
function restoreView() {
  const h = location.hash || '';
  const m = h.match(/^#\/c\/(.+)$/);
  const param = new URLSearchParams(location.search).get('contact');
  const id = m ? decodeURIComponent(m[1]) : param;
  history.replaceState({ view: 'list' }, '', '#/');
  if (h === '#/magnus') {
    history.pushState({ view: 'magnus' }, '', '#/magnus');
    showMagnus();
  } else if (id && isValidTarget(id)) {
    // A warm-cache preview may already have painted this exact thread. Do not
    // use navigateToThread's same-thread fast path here: the authoritative
    // roster still has to establish the list baseline underneath the deep
    // link so one Back returns to the list.
    history.pushState({ view: 'thread', id }, '', '#/c/' + encodeURIComponent(id));
    openThread(id);
  } else showList();
  state.routeReady = true;
}

// Cache-derived routing is provisional: it may know a contact the live roster
// has removed, or not yet know a newly-added contact named by a deep link. Paint
// what the cache can validate without rewriting the URL or consuming the route;
// the first authoritative status response calls restoreView exactly once.
function previewCachedRoute() {
  const h = location.hash || '';
  if (h === '#/magnus') { showMagnus(); return; }
  const m = h.match(/^#\/c\/(.+)$/);
  const param = new URLSearchParams(location.search).get('contact');
  const id = m ? decodeURIComponent(m[1]) : param;
  if (id && isValidTarget(id)) openThread(id);
  else showList();
}

window.addEventListener('popstate', routeFromLocation);

function closeTransientSurfaces() {
  actionReturnThreadRootId = null;
  closeActionSheet();
  closeForwardSheet();
  closeTermSheet();
  closeReplyThread();
  closeProjectChannelSheet();
  closeMagnusSheets();
  closeModal($('settings-sheet'));
  closeCompactConfirm();
}

// Notification deep-link (SW postMessage, app already open). Validate the id
// against the roster so an unknown/crafted value can't select a real target.
/** @param {string} id */
function selectContactIfValid(id) {
  if (id && isValidTarget(id)) {
    closeTransientSurfaces();
    navigateToThread(id);
  }
}

$('back-btn').addEventListener('click', () => history.back());

/* Interrupt: one tap → the daemon sends the agent a bare Escape (stop
   mid-thought). Held burst messages are then delivered immediately, so
   "stop — do this instead" arrives in the right order. */
$('stop-btn').addEventListener('click', async () => {
  if (!state.selected) return;
  const btn = /** @type {HTMLButtonElement} */ ($('stop-btn'));
  btn.disabled = true;
  await api('/api/interrupt', { agent: state.selected });
  btn.disabled = false;
});

/* ---------- feature #19(b): idle screensaver ----------
   Peeled into ./screensaver.js (imported at the top of this file). This core
   calls armScreensaver / wakeScreensaver / isMomentEvent / initScreensaver; the
   module reads state.view + currentWallpaper() to decide eligibility. */

/* ---------- settings sheet ----------
   Peeled into ./settings.js (imported at the top of this file): the gear's
   slide-up sheet (theme / wallpaper / palette-sun / notifications / my-status)
   and the list-header Focus toggle, plus all their event listeners. That module
   imports the appearance setters, the notification entry points, and $/state/
   renderList from here; renderMyStatus lives there and the list module calls it.
   The spine imports nothing back — the sheet is self-contained. */

/* ---------- conversation list ----------
   Peeled into ./list.js (imported at the top of this file): listSort, applyFocus
   (Focus filter), renderList, the contact/#crew rows + their previews, the
   avatar monogram/colour, the #18 transport badge, and updateUnreadTotals. That
   module imports the message/unread math, the preview flattener + list time,
   renderMyStatus, and $/state/isRoomId/navigateToThread/routeHold from here; the
   spine calls renderList and updateUnreadTotals back. routeHold + humanizeAgo
   stay here (threadStatusText also uses routeHold). */

// Route Health L1 (daemon-derived, docs/route-health.md): a human phrase for a
// route whose mail is queued+blocked, or "" when healthy (hold_reason absent —
// also the case on an older daemon, so the UI degrades cleanly). 'stale' means
// the remote client stopped attesting and carries the last-seen age; the others
// mean mail is genuinely held. Composed per context: previewFor prefixes "⚠ ",
// threadStatusText joins it with " · ".
/** @param {Contact} contact @returns {string} */
export function routeHold(contact) {   // exported: list.js previewFor uses it (humanizeAgo stays here too)
  const r = contact.hold_reason;
  if (!r) return '';
  if (r === 'stale') return 'stale — last seen ' + humanizeAgo(contact.last_seen_s);
  const lbl = { 'at-prompt': 'at a prompt', busy: 'busy',
                unconfirmed: 'unconfirmed', stalled: 'stuck',
                offline: 'mail waiting' }[r] || r;   // offline = queued for someone who's gone (review C7)
  return 'held — ' + lbl;
}

// Compact age string ("45s" / "12m" / "3h" / "2d") from a seconds count.
/** @param {number} [s] @returns {string} */
function humanizeAgo(s) {
  s = Math.max(0, s | 0);
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}

export function updateThreadHeader() {   // exported: context-gauge.js doCompact() re-renders through it
  // A room has no single pane: "#crew · everyone" or "#project · N live · names".
  if (isRoomId(state.selected)) {
    const r = roomById(state.selected);
    const isProject = !!(r && r.kind === 'project');
    $('thread-name').textContent = (r && r.name) || '#crew';
    let status = 'everyone';
    if (isProject && r) {
      const members = roomMemberContacts(r.id);
      const liveCount = members.filter((c) => c.status !== 'offline').length;
      const names = members.map((c) => c.name).join(', ');
      const folderNames = (Array.isArray(r.folders) && r.folders.length
        ? r.folders
        : (r.directory ? [r.directory] : []))
        .map((f) => String(f).replace(/\/+$/, '').split('/').pop() || f)
        .join(', ');
      status = members.length
        ? `${liveCount} live · ${names}`
        : (folderNames ? `${folderNames} · tap + to spawn` : 'project channel');
    }
    if ($('thread-status').textContent !== status) $('thread-status').textContent = status;
    $('stop-btn').classList.add('hidden');
    $('term-btn').classList.add('hidden');
    $('thread-magnus-btn')?.classList.add('hidden');
    const spawnBtn = /** @type {HTMLButtonElement | null} */ ($('channel-new-btn'));
    if (spawnBtn) {
      const canSpawn = isProject && canSpawnInRoom(r);
      spawnBtn.classList.toggle('hidden', !canSpawn);
      spawnBtn.disabled = !canSpawn || hasInflightMagnusIntent();
    }
    $('channel-edit-btn')?.classList.toggle('hidden', !isProject);
    renderContextGauge(null);   // ── context gauge ── rooms have no bar
    updateChannelTargetBar();
    return;
  }
  const c = state.contacts.find((x) => x.id === state.selected);
  $('thread-name').textContent = (c && c.name) || 'contact';
  const status = threadStatusText(c);
  if ($('thread-status').textContent !== status) $('thread-status').textContent = status;
  // Interrupt and Live Terminal Peek are offered whenever the contact is live.
  const offline = !c || c.status === 'offline';
  $('stop-btn').classList.toggle('hidden', offline);
  $('term-btn').classList.toggle('hidden', offline);
  $('channel-new-btn')?.classList.add('hidden');
  $('channel-edit-btn')?.classList.add('hidden');
  $('thread-magnus-btn')?.classList.toggle('hidden', !magnusAgentForContact(state.selected));
  renderContextGauge(c);   // ── context gauge ── ≥70% only; enabled iff idle
  updateChannelTargetBar();
}

/** @param {Contact | undefined} contact @returns {string} */
function threadStatusText(contact) {
  if (!contact) return '';
  let s = 'live';
  if (contact.status === 'offline') {
    s = 'offline';
  } else {
    const h = contactNeedsAttention(contact)
      ? HEALTH_LABELS.prompt
      : HEALTH_LABELS[contact.health === 'prompt' ? 'ok' : contact.health];
    if (h) s += ' · ' + h;
  }
  // Route Health L1: the honest delivery state, after presence/health.
  const hold = routeHold(contact);
  if (hold) s += ' · ' + hold;
  // An offline row's honest clock (review C7): the daemon sends last_seen_s
  // from the lingering lease's true attest age when it has one — real evidence,
  // so show it; absent, stay silent rather than guessing off hello-time.
  if (contact.status === 'offline' && contact.last_seen_s) {
    s += ' · last seen ' + humanizeAgo(contact.last_seen_s);
  }
  // The away line rides under the name, after presence/health.
  if (contact.away) s += ' · 💬 ' + contact.away;
  return s;
}

/** @param {Contact | undefined | null} contact @returns {boolean} */
export function contactNeedsAttention(contact) {
  return !!contact && (contact.attention === true || state.attentions.has(contact.id));
}

/* ── context gauge ───────────────────────────────────────────────────────────
   Peeled into ./context-gauge.js (imported at the top of this file). This core
   calls renderContextGauge from updateThreadHeader; the module imports
   $, state, isRoomId, threadName, api and updateThreadHeader back from here to
   render the bar and run the compact confirm/POST flow. */
/* ── end context gauge ─────────────────────────────────────────────────────*/

/* ---------- feed ---------- */

function visibleEvents() {
  if (!state.selected) return [];
  const members = projectChannelMemberSet(state.selected);
  return state.events.filter((e) => eventTouchesTarget(e.agent, state.selected, members));
}

function visiblePending() {
  if (!state.selected) return [];
  const members = projectChannelMemberSet(state.selected);
  return state.pending.filter((m) => eventTouchesTarget(m.agent, state.selected, members));
}

/** @param {BridgeEvent} e @returns {boolean} */
function isThreadableEvent(e) {
  return e.type === 'sent' || e.type === 'reply' || e.type === 'mention' || e.type === 'peer';
}

function renderFeed() {
  if (state.view !== 'thread' || !state.selected) return;   // feed is hidden
  const feed = $('feed');
  const stick = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
  feed.innerHTML = '';
  const all = visibleEvents();
  const allPending = visiblePending();
  /** @type {Map<number, BridgeEvent>} */
  const byId = new Map();
  for (const e of all) {
    if (e.id != null) byId.set(e.id, e);
  }
  /** @type {Map<number, Array<BridgeEvent | PendingMsg>>} */
  const repliesByRoot = new Map();
  for (const e of all) {
    if (e.thread_id && e.thread_id > 0 && byId.has(e.thread_id) && isThreadableEvent(e)) {
      const list = repliesByRoot.get(e.thread_id) || [];
      list.push(e);
      repliesByRoot.set(e.thread_id, list);
    }
  }
  for (const m of allPending) {
    if (m.threadId && m.threadId > 0 && byId.has(m.threadId)) {
      const list = repliesByRoot.get(m.threadId) || [];
      list.push(m);
      repliesByRoot.set(m.threadId, list);
    }
  }
  const mainAll = all.filter((e) => !(e.thread_id && e.thread_id > 0 &&
    !e.also_channel && byId.has(e.thread_id) && isThreadableEvent(e)));
  const mainPending = allPending.filter((m) => !(m.threadId && m.threadId > 0 &&
    !m.alsoChannel && byId.has(m.threadId)));

  // resolveAttentions walks the FULL thread: a prompt's resolver (approve /
  // clear / a superseding attention) can land many events after it, past the
  // top edge of the window, and the card must still collapse.
  const resolutions = resolveAttentions(all);   // attn event id -> resolution
  // The DOM, though, only carries the newest slice — a 400-message thread paints
  // its tail instantly. Older events wait behind a "show earlier" row at the top.
  const events = mainAll.slice(-state.feedWindow);
  if (events.length < mainAll.length) feed.appendChild(showEarlierButton(mainAll.length - events.length));
  let lastDay = '';   // day separators compute over the rendered window only
  for (const event of events) {
    const day = (event.ts || '').slice(0, 10);   // group by calendar day
    if (day && day !== lastDay) {
      lastDay = day;
      const sep = document.createElement('div');
      sep.className = 'day-sep';
      sep.textContent = dayLabel(event.ts);       // Today / Yesterday / date
      feed.appendChild(sep);
    }
    let res = resolutions.get(event.id);
    if (!res && event.type === 'attention' && !state.attentions.has(event.agent)) {
      // Orphaned: no clear event survived, but the attention is no longer
      // live. state.attentions is the authority here — event-stream truth,
      // pruned only against a FRESHLY fetched roster (pruneAttentions). The
      // old check read state.contacts directly, and that snapshot can be 30s
      // stale: a brand-new prompt rendered "✓ Resolved", buttons missing,
      // until the next poll (H11).
      res = { kind: 'cleared', ts: null };
    }
    feed.appendChild(renderEvent(event, res));
    if (event.thread_id && event.thread_id > 0 && event.also_channel && byId.has(event.thread_id)) {
      feed.appendChild(renderAlsoChannelTag(event));
    }
    const threadReplies = event.id != null ? repliesByRoot.get(event.id) : null;
    if (threadReplies && threadReplies.length) {
      feed.appendChild(renderThreadSummaryPill(event, threadReplies));
    }
  }
  for (const msg of mainPending) {
    feed.appendChild(renderPending(msg));
    if (msg.threadId && msg.threadId > 0 && msg.alsoChannel && byId.has(msg.threadId)) {
      const tag = document.createElement('button');
      tag.type = 'button';
      tag.className = 'also-channel-tag from-sent';
      tag.textContent = '↪ replied in thread →';
      const rootId = msg.threadId;
      tag.onclick = () => openReplyThread(rootId);
      feed.appendChild(tag);
    }
  }
  const now = Date.now();
  const members = projectChannelMemberSet(state.selected);
  for (const [id, until] of state.typing) {
    if (until < now) continue;
    if (!eventTouchesTarget(id, state.selected, members)) continue;
    const contact = state.contacts.find((c) => c.id === id);
    if (contactNeedsAttention(contact)) continue;
    feed.appendChild(typingBubble(contactName(id) || 'contact'));
  }
  if (stick) feed.scrollTop = feed.scrollHeight;
  // New events arriving while the thread is open and visible clear its unread.
  if (!document.hidden) { markSeen(state.selected); updateUnreadTotals(); }
  const g = state.guidance;
  const guidanceActive = !!(g && g.until > Date.now() && eventTouchesTarget(g.agent, state.selected, members));
  const guidanceWho = g ? (g.name || contactName(g.agent) || threadName(state.selected) || 'the agent') : '';
  /** @type {HTMLInputElement} */ ($('msg-input')).placeholder = guidanceActive
    ? 'Tell ' + guidanceWho + ' what to do differently…'
    : 'Message ' + (threadName(state.selected) || 'contact') + '…';
  /** @type {HTMLButtonElement} */ ($('send-btn')).disabled = false;
  // Photos are a 1:1 feature in v1 — the room upload path has no fan-out, so a
  // photo to #crew would stick queued. Disable the attach button in a room.
  /** @type {HTMLButtonElement} */ ($('attach-btn')).disabled = isRoomId(state.selected);
  updateChannelTargetBar();
  if (state.openThreadRootId != null && !$('reply-thread-sheet')?.classList.contains('hidden')) {
    renderReplyThread();
  }
}

/** @param {BridgeEvent} event @returns {HTMLElement} */
function renderAlsoChannelTag(event) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'also-channel-tag' + (event.type === 'sent' ? ' from-sent' : '');
  btn.textContent = '↪ replied in thread →';
  const rootId = event.thread_id || 0;
  btn.onclick = () => openReplyThread(rootId);
  return btn;
}

/** @param {BridgeEvent} rootEvent @param {Array<BridgeEvent | PendingMsg>} replies @returns {HTMLElement} */
function renderThreadSummaryPill(rootEvent, replies) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'thread-summary-pill' + (rootEvent.type === 'sent' ? ' from-sent' : '');
  const count = replies.length;
  const last = replies[replies.length - 1];
  const lastIsSent = /** @type {any} */ (last).type === 'sent' || /** @type {any} */ (last).mstate !== undefined;
  const lastAuthor = lastIsSent ? 'you' : (last.name || 'agent');
  const countEl = document.createElement('span');
  countEl.textContent = '💬 ' + count + (count === 1 ? ' reply' : ' replies');
  btn.appendChild(countEl);
  const meta = document.createElement('span');
  meta.className = 'thread-summary-meta';
  const ts = localTime(last.ts);
  meta.textContent = '· ' + lastAuthor + (ts ? ' · ' + ts : '') + ' →';
  btn.appendChild(meta);
  btn.onclick = () => {
    if (rootEvent.id != null) openReplyThread(rootEvent.id);
  };
  return btn;
}

/* The "↑ show earlier" row at the top of a windowed feed. Widening the window
   re-renders taller, so we pin the viewport to the messages the reader was
   already looking at: record the height, grow, re-render, then push scrollTop
   down by exactly how much taller it got. The reader sits at the top when this
   fires (the button IS the top), so renderFeed's near-bottom stick can't trip,
   and pinFeedBottom never runs from here — the view holds where the eye is. */
/** @param {number} n @returns {HTMLElement} */
function showEarlierButton(n) {
  const btn = document.createElement('button');
  btn.className = 'show-earlier';
  btn.textContent = '↑ show earlier (' + n + ' more)';
  btn.onclick = () => {
    const feed = $('feed');
    const before = feed.scrollHeight;
    state.feedWindow += FEED_WINDOW;
    renderFeed();
    feed.scrollTop += feed.scrollHeight - before;
  };
  return btn;
}

/* Land the feed on its newest message — and KEEP it there as late content
   settles. The pin is easily undone a beat later: a photo bubble's <img>
   decodes after layout, a webfont swaps in — each grows scrollHeight below the
   fold and slides the true bottom out from under the landing. So we re-pin
   across the three windows where that inflation shows up: the next two frames
   (layout), each <img>'s load (decode), and one 300ms backstop.
   `land` forces the first pin — entering a thread always drops you at the
   bottom. Without it (a history replay onto an already-open thread) we only
   re-pin when already near the bottom, so we hold a reader parked at the end
   without yanking one who scrolled up. Every DEFERRED re-pin honours that
   near-bottom guard regardless — 60px, renderFeed's own stick threshold — so a
   settle that lands mid-scroll never steals the view (field report, 2026-07-06). */
/** @param {boolean} [land] */
function pinFeedBottom(land) {
  const feed = $('feed');
  const nearBottom = () =>
    feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
  const pin = () => { feed.scrollTop = feed.scrollHeight; };
  const settle = () => { if (nearBottom()) pin(); };
  if (land) pin();
  requestAnimationFrame(() => requestAnimationFrame(land ? pin : settle));
  // One-shot per image still decoding: its height lands after this frame, and a
  // photo can grow the fold well past where we just parked.
  feed.querySelectorAll('img').forEach((img) => {
    if (!img.complete) img.addEventListener('load', settle, { once: true });
  });
  setTimeout(settle, 300);
}

/** @param {string | null} id @returns {string | undefined} */
function contactName(id) {
  const contact = state.contacts.find((c) => c.id === id);
  return contact && contact.name;
}

/** @param {BridgeEvent} event @param {{kind:string, ts:string|null, key?:string}} [resolution] @returns {Node} */
function renderEvent(event, resolution) {
  if (event.type === 'attention') return attentionCard(event, resolution);
  if (event.type === 'auto-approved') return renderAutoApprovedChip(event);
  const el = document.createElement('div');
  if (event.type === 'sent') {
    el.className = 'msg sent';
    let toLabel = event.name || '?';
    if (Array.isArray(event.mentions) && event.mentions.length && !event.mentions.includes('all')) {
      toLabel += ' (' + event.mentions.map((n) => '@' + n).join(', ') + ')';
    }
    el.appendChild(who('you → ' + toLabel));
    if (event.quote_name || event.quote_excerpt) {
      el.appendChild(quoteInset(event.quote_name, event.quote_excerpt));
    }
    el.appendChild(richText(event.text));
    appendStamp(el, event.ts);
    if (event.id != null) {
      attachBubbleActions(el, {
        id: event.id,
        agentId: event.agent,
        name: 'you',
        type: event.type,
        text: event.text || '',
        threadId: event.thread_id || 0,
      });
      attachSelect(el, event.id);   // #34: your own messages export too
    }
  } else if (event.type === 'reply') {
    return replyBubbles(event, 'msg reply', who(event.name || '?'));
  } else if (event.type === 'mention') {
    return replyBubbles(event, 'msg mention', who((event.name || 'contact') + ' · @mention'));
  } else if (event.type === 'peer') {
    // Agent-to-agent (switchboard) message in this thread: it wears its
    // AUTHOR — event.name is the sender, event.agent the thread it landed in.
    // In a room the bubble is just its author ("marvin"); a 1:1 peer keeps the
    // routing arrow ("marvin → recipient", the thread it was relayed into).
    const author = event.name || 'agent';
    const label = isRoomId(event.agent) ? author
      : author + ' → ' + (contactName(event.agent) || 'agent');
    return replyBubbles(event, 'msg peer', who(label));
  } else if (event.type === 'paper') {
    // The Bridge Herald: the daemon's morning edition, a small newspaper in
    // the #crew thread. Masthead in serif (the wordmark already spans the
    // coasts), ALL-CAPS lines become section heads, bullets become copy.
    el.className = 'msg paper';
    const mast = document.createElement('div');
    mast.className = 'paper-masthead';
    mast.textContent = event.name || 'The Bridge Herald';
    el.appendChild(mast);
    const body = document.createElement('div');
    body.className = 'paper-body';
    for (const ln of (event.text || '').split('\n')) {
      if (!ln.trim()) continue;
      const div = document.createElement('div');
      div.className = /^[A-Z][A-Z '&]+$/.test(ln.trim()) ? 'paper-section' : 'paper-line';
      div.textContent = ln;
      body.appendChild(div);
    }
    el.appendChild(body);
    appendStamp(el, event.ts);
  } else if (event.type === 'interrupted') {
    el.className = 'msg system';
    el.textContent = '⏹ interrupted' + (localTime(event.ts) ? ' · ' + localTime(event.ts) : '');
  } else if (event.type === 'agent-status') {
    el.className = 'msg system agent-status ' + (event.text || 'ended');
    const label = {
      failed: '⚠️ turn failed',
      declined: '⏹ turn declined',
      interrupted: '⏹ interrupted',
    }[event.text] || 'turn ended · ' + (event.text || 'unknown');
    el.textContent = label + (localTime(event.ts) ? ' · ' + localTime(event.ts) : '');
  } else {
    el.className = 'msg system';
    el.textContent = (event.name || '') + ' · ' + event.type +
      (event.text ? ' · ' + event.text : '');
  }
  return el;
}

/* Agents write essays; phones deserve conversation. A long reply renders as
   several consecutive bubbles split at pleasing boundaries — paragraphs,
   never inside code fences or [thinking] blocks — and iMessage-grouped:
   tight spacing, who-line only on the first, timestamp only on the last.
   Render-time only: one event on the wire stays one event, so history,
   pushes and dedup are untouched (and old walls of text improve
   retroactively). */
/** @param {BridgeEvent} event @param {string} cls @param {Node} whoEl @returns {Node} */
function replyBubbles(event, cls, whoEl) {
  const parts = splitPleasing(event.text || '');
  // Long-press metadata for the action sheet: the whole event is the reaction
  // target (its id), and the pressed part's own text seeds a quote.
  const meta = (text) => ({
    id: event.id,
    agentId: event.agent,
    name: event.name || 'agent',
    type: event.type,
    text,
    threadId: event.thread_id || 0,
  });
  if (parts.length <= 1) {
    const el = document.createElement('div');
    el.className = cls;
    el.appendChild(whoEl);
    el.appendChild(richText(event.text));
    appendStamp(el, event.ts);
    attachBubbleActions(el, meta(event.text || ''));
    attachSelect(el, event.id);   // #34
    appendReactions(el, event.id);
    return el;
  }
  const frag = document.createDocumentFragment();
  parts.forEach((p, i) => {
    const el = document.createElement('div');
    el.className = cls + (i === 0 ? ' grp-first' : (i === parts.length - 1 ? ' grp-last' : ' grp-mid'));
    if (i === 0) el.appendChild(whoEl);
    el.appendChild(richText(p));
    // Reactions decorate the whole message: badge only the last bubble (its
    // bottom edge is the message's bottom edge).
    if (i === parts.length - 1) { appendStamp(el, event.ts); appendReactions(el, event.id); }
    attachBubbleActions(el, meta(p));
    attachSelect(el, event.id);   // #34: any part toggles the WHOLE message
    frag.appendChild(el);
  });
  return frag;
}

/* Local echo for an outgoing message. Its delivery state (sending / sent /
   failed / queued) shows as a glyph in the who-line; failed messages get a
   retry button that re-sends with the same client_id (safe — the server
   dedups). Replaced by the server's own "sent" event when it arrives. */
/** @param {PendingMsg} msg @returns {HTMLElement} */
function renderPending(msg) {
  const el = document.createElement('div');
  el.className = 'msg sent pending ' + msg.mstate;
  const w = who('you → ' + msg.name);
  const badge = document.createElement('span');
  badge.className = 'mstate';
  badge.textContent = ' ' + (STATE_GLYPH[msg.mstate] || '') + ' ' +
    (STATE_LABEL[msg.mstate] || msg.mstate);
  w.appendChild(badge);
  el.appendChild(w);
  if (msg.quote && (msg.quote.name || msg.quote.excerpt)) {
    el.appendChild(quoteInset(msg.quote.name, msg.quote.excerpt));
  }
  if (msg.image) el.appendChild(photoBox('data:image/jpeg;base64,' + msg.image));
  el.appendChild(richText(msg.text));
  if (msg.mstate === 'failed') {
    const retry = document.createElement('button');
    retry.className = 'retry';
    retry.textContent = 'retry';
    retry.onclick = () => deliver(msg);
    el.appendChild(retry);
  }
  appendStamp(el, msg.ts);
  return el;
}

/* ---------- attention cards ---------- */

/* Walk one contact's events in order and decide, for each `attention`, whether
   a LATER event resolved it — so a stale prompt collapses instead of lingering.
   Resolution is the FIRST of: an `approved` (a key sent from the phone → shown
   "Approved from phone"), an `attention-clear` (resolved at the desk / timed
   out / post-approval → "Resolved"), or a newer `attention` superseding it
   (also "Resolved"). The first resolver wins, so an approve followed by the
   daemon's own attention-clear still reads as "Approved from phone". An
   attention with no later resolver stays live (absent from the map).
   Returns Map(attentionEventId -> { kind: 'approved'|'cleared', ts }). */
/** @param {BridgeEvent[]} events @returns {Map<number, {kind:string, ts:string|null, key?:string}>} */
function resolveAttentions(events) {
  /** @type {Map<number, {kind:string, ts:string|null, key?:string}>} */
  const res = new Map();
  /** @type {Map<string, BridgeEvent>} */
  const openByAgent = new Map();   // per-agent open attention so multi-agent channels don't clobber
  for (const e of events) {
    const key = e.agent || '';
    if (e.type === 'attention') {
      const prev = openByAgent.get(key);
      if (prev && prev.id != null) res.set(prev.id, { kind: 'cleared', ts: e.ts || null });
      openByAgent.set(key, e);
    } else if (e.type === 'approved') {
      const prev = openByAgent.get(key);
      if (prev && prev.id != null) {
        res.set(prev.id, { kind: 'approved', ts: e.ts || null, key: e.text });
        openByAgent.delete(key);
      }
    } else if (e.type === 'attention-clear' || e.type === 'auto-approved') {
      const prev = openByAgent.get(key);
      if (prev && prev.id != null) {
        res.set(prev.id, { kind: 'cleared', ts: e.ts || null });
        openByAgent.delete(key);
      }
    }
  }
  return res;
}

/* An attention event. Live → the full tappable approval card. Resolved →
   collapsed: one dimmed prompt line + a resolution line, no buttons. */
/** @param {BridgeEvent} event @param {{kind:string, ts:string|null, key?:string}} [resolution] @returns {HTMLElement} */
function attentionCard(event, resolution) {
  const el = document.createElement('div');
  el.className = 'attention';
  if (resolution) {
    el.classList.add('resolved');
    el.appendChild(who((event.name || '?') + ' needed your attention'));
    const snippet = document.createElement('div');
    snippet.className = 'attn-snippet';
    snippet.textContent = firstLine(event.text);
    el.appendChild(snippet);
    const done = document.createElement('div');
    done.className = 'attn-resolved';
    const label = resolution.kind === 'approved'
      ? '✓ Approved from phone' : '✓ Resolved';
    done.textContent = resolution.ts ? label + ' · ' + localTime(resolution.ts) : label;
    el.appendChild(done);
    // #17: make the collapsed card tap-to-expand (read-only history).
    makeResolvedExpandable(el, event, resolution);
  } else {
    el.appendChild(who((event.name || '?') + ' needs your attention'));
    el.appendChild(promptExcerpt(event.text));
    el.appendChild(approveKeys(event));
    const contact = state.contacts.find((c) => c.id === event.agent);
    const learnLabel = previewSafePromptPattern(event.text, contact);
    const opts = promptOptions(event.text);
    const hasYes1 = opts.some((o) => o.key === '1' && !o.deny && /^1\.\s*yes\b/i.test(o.label));
    if (learnLabel && hasYes1) {
      const learnBtn = document.createElement('button');
      learnBtn.type = 'button';
      learnBtn.className = 'autoapprove-learn-btn';
      learnBtn.textContent = '⚡ Approve & always allow “' + learnLabel + '”';
      learnBtn.onclick = () => approve(event.agent, '1', true);
      el.appendChild(learnBtn);
    }
  }
  return el;
}

/** @param {BridgeEvent} event @returns {HTMLElement} */
function renderAutoApprovedChip(event) {
  const row = document.createElement('div');
  row.className = 'msg auto-approved-chip';

  const main = document.createElement('div');
  main.className = 'auto-approved-main';

  const badge = document.createElement('span');
  badge.className = 'auto-approved-badge';
  badge.textContent = '⚡ Auto-approved';
  main.appendChild(badge);

  const detail = document.createElement('span');
  detail.className = 'auto-approved-text';
  detail.textContent = (event.name ? event.name + ': ' : '') +
    (event.text || event.rule_pattern || 'safe prompt');
  main.appendChild(detail);

  if (event.rule_pattern && event.rule_pattern !== event.text) {
    const rule = document.createElement('span');
    rule.className = 'auto-approved-rule';
    rule.textContent = '(' + event.rule_pattern + ')';
    main.appendChild(rule);
  }
  row.appendChild(main);

  if (event.rule_id) {
    const ruleId = event.rule_id;
    const isRevoked = !!(state.revokedRuleIds && state.revokedRuleIds.has(ruleId));
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'auto-approved-revoke';
    btn.disabled = isRevoked;
    btn.textContent = isRevoked ? 'Revoked' : 'Revoke';
    btn.onclick = async () => {
      btn.disabled = true;
      const res = await api('/api/auto-approve', { action: 'revoke_rule', rule_id: ruleId });
      if (res && (res.ok || res.status === 404)) {
        if (!state.revokedRuleIds) state.revokedRuleIds = new Set();
        state.revokedRuleIds.add(ruleId);
        renderFeed();
        flashToast(res.status === 404
          ? 'Rule already removed'
          : 'Revoked auto-approve for “' + (event.rule_pattern || 'rule') + '”');
      } else {
        btn.disabled = false;
        flashToast('Couldn’t revoke rule');
      }
    };
    row.appendChild(btn);
  }
  return row;
}

function maybeHydrateAutoApproveRevokedState() {
  if (!state.events.some((e) => e.type === 'auto-approved' && e.rule_id)) return;
  void (async () => {
    const res = await boundedJSON('/api/auto-approve');
    if (!res || !res.response || !res.response.ok || !res.data) return;
    const rules = Array.isArray(res.data.rules) ? res.data.rules : [];
    const activeIds = new Set();
    if (!state.revokedRuleIds) state.revokedRuleIds = new Set();
    for (const r of rules) {
      if (r && r.enabled) {
        activeIds.add(r.id);
        state.revokedRuleIds.delete(r.id);
      } else if (r && r.id) {
        state.revokedRuleIds.add(r.id);
      }
    }
    let changed = false;
    for (const e of state.events) {
      if (e.type === 'auto-approved' && e.rule_id && !activeIds.has(e.rule_id) && !state.revokedRuleIds.has(e.rule_id)) {
        state.revokedRuleIds.add(e.rule_id);
        changed = true;
      }
    }
    if (changed && state.view === 'thread') renderFeed();
  })();
}

/* Client-side preview of the daemon's safe-command/tool classifier so a live
   attention card can offer a 1-tap "⚡ Approve & always allow <pattern>" button
   only for prompts the daemon is willing to graduate. The daemon re-validates
   authoritatively on POST /api/approve { learn: true }. */
/** @param {string} [dir] @returns {string | null} */
function normalizePreviewProjectDir(dir) {
  const d = (dir || '').trim().replace(/\/+$/, '');
  if (!d || d === '/' || d === '~') return null;
  return d;
}

/** @param {string | null} projDir @param {string} raw @returns {boolean} */
function isPreviewPathInsideProject(projDir, raw) {
  const t = (raw || '').trim();
  if (!t || !projDir || t.includes('://') || hasSensitiveTokenPreview(t)) return false;
  const parts = t.replace(/\\/g, '/').split('/');
  if (parts.includes('..')) return false;
  if (t.startsWith('/') || t.startsWith('~')) {
    return t === projDir || t.startsWith(projDir + '/');
  }
  return true;
}

/** @param {string} [snapshot] @param {Contact} [contact] @returns {string | null} */
function previewSafePromptPattern(snapshot, contact) {
  if (!snapshot) return null;
  const projDir = contact && contact.directory
    ? normalizePreviewProjectDir(contact.directory)
    : '/project';
  if (!projDir) return null;

  const raw = snapshot.replace(/\r\n/g, '\n').split('\n');
  let end = raw.length;
  while (end > 0 && raw[end - 1].trim() === '') end--;
  const lines = raw.slice(Math.max(0, end - 26), end);
  if (!lines.length) return null;

  const lowAll = lines.join('\n').toLowerCase();
  if (lowAll.includes('accessing workspace:') || lowAll.includes('do you trust') || lowAll.includes('yes, i trust')) {
    return null;
  }

  let opt1Idx = -1;
  let opt1Body = '';
  let lastNum = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(?:[❯›>]\s*)?([1-4])\.\s*(.+?)\s*$/);
    if (!m) continue;
    const n = Number(m[1]);
    if (n <= lastNum) { opt1Idx = -1; opt1Body = ''; }
    lastNum = n;
    if (n === 1) { opt1Idx = i; opt1Body = m[2].trim(); }
  }
  if (opt1Idx <= 0 || !/^yes\b/i.test(opt1Body)) return null;

  // Semantic protocol-v2 formatted card ("Command: ..." / "Directory: ...")
  let semCmd = '';
  let semCwd = '';
  let hasSemChrome = false;
  const semHeaderNonEmpty = [];
  for (let i = 0; i < opt1Idx; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (t.startsWith('Command: ')) { semCmd = t.slice('Command: '.length).trim(); hasSemChrome = true; continue; }
    if (t.startsWith('Directory: ')) { semCwd = t.slice('Directory: '.length).trim(); hasSemChrome = true; continue; }
    semHeaderNonEmpty.push(t);
  }
  if (hasSemChrome) {
    if (!semCmd && semHeaderNonEmpty.length === 1) semCmd = semHeaderNonEmpty[0];
    if (!semCmd) return null;
    if (semCwd && !isPreviewPathInsideProject(projDir, semCwd)) return null;
    return classifySafeCommandPreview(semCmd, projDir);
  }

  let endIdx = opt1Idx;
  while (endIdx > 0) {
    const t = lines[endIdx - 1].trim();
    const low = t.toLowerCase();
    if (!t || low === 'do you want to proceed?' || low === 'run this command?' ||
        low.startsWith('do you want to ') || low.endsWith('requires approval')) {
      endIdx--;
      continue;
    }
    break;
  }
  if (endIdx <= 0) return null;

  for (let i = endIdx - 1; i >= 0; i--) {
    if (lines[i].toLowerCase().includes('requesting permission for:')) {
      const full = lines.slice(i + 1, endIdx).map((s) => s.trim()).filter(Boolean).join(' ');
      return classifySafeCommandPreview(full, projDir);
    }
  }
  for (let i = endIdx - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (t.startsWith('$ ')) {
      const parts = [t.slice(2).trim()];
      for (let j = i + 1; j < endIdx; j++) {
        const cont = lines[j].trim();
        if (cont) parts.push(cont);
      }
      return classifySafeCommandPreview(parts.join(' '), projDir);
    }
  }
  for (let i = endIdx - 1; i >= 0; i--) {
    const t = lines[i].trim();
    const m = t.match(/^[⏺\s]*([A-Z][A-Za-z0-9_]*)\((.*)$/);
    if (!m) continue;
    const toolName = m[1];
    const parts = [m[2]];
    for (let j = i + 1; j < endIdx; j++) {
      const cont = lines[j].trim();
      if (cont && !cont.startsWith('⎿')) parts.push(cont);
    }
    const joined = parts.join(' ').trim();
    if (!joined.endsWith(')')) return null;
    const inner = joined.slice(0, -1).trim();
    if (toolName === 'Bash') return classifySafeCommandPreview(inner, projDir);
    if (['Read', 'Grep', 'Glob', 'LS', 'View'].includes(toolName)) {
      if (!inner || hasSensitiveTokenPreview(inner)) return null;
      const cleanedVal = inner.replace(/^['"]|['"]$/g, '');
      if (['Read', 'LS', 'View'].includes(toolName) && !isPreviewPathInsideProject(projDir, cleanedVal)) {
        return null;
      }
      if ((cleanedVal.startsWith('/') || cleanedVal.startsWith('~')) && !isPreviewPathInsideProject(projDir, cleanedVal)) {
        return null;
      }
      return toolName + ' tool';
    }
    return null;
  }
  for (let i = endIdx - 1; i >= 0; i--) {
    const m = lines[i].trim().match(/\bwants to run:\s*(.+)$/i);
    if (m) {
      const parts = [m[1].trim()];
      for (let j = i + 1; j < endIdx; j++) {
        const cont = lines[j].trim();
        if (cont) parts.push(cont);
      }
      return classifySafeCommandPreview(parts.join(' '), projDir);
    }
  }
  return null;
}

/** @param {string} s @returns {boolean} */
function hasSensitiveTokenPreview(s) {
  if (!s) return false;
  const low = s.toLowerCase();
  if (low.includes('.git/hooks') || low.includes('.git/config')) return true;
  const segs = low.split(/[\/\\:=,]+/);
  for (const seg of segs) {
    if (seg === '..' || seg === '.env' || seg.startsWith('.env.') ||
        seg === '.ssh' || seg === '.aws' || seg === '.gnupg' || seg === '.kube' ||
        seg === '.bridge' || seg === '.netrc' || seg === '.npmrc' || seg === '.pypirc' ||
        seg === 'id_rsa' || seg === 'id_ed25519') return true;
  }
  return /\/etc\/passwd|\/etc\/shadow|credential|private_key|api_key|apikey|secret|password/.test(low);
}

/** @param {string} arg @param {string} chars @returns {boolean} */
function previewOnlyShortFlags(arg, chars) {
  if (!arg || arg.length < 2 || arg[0] !== '-' || arg[1] === '-') return false;
  for (let i = 1; i < arg.length; i++) {
    if (!chars.includes(arg[i])) return false;
  }
  return true;
}

/** @param {string} raw @param {string} projDir @returns {string | null} */
function classifySafeCommandPreview(raw, projDir) {
  const cmd = (raw || '').trim();
  if (!cmd || cmd.length > 300) return null;
  const tokens = [];
  let cur = '';
  let inSingle = false, inDouble = false, hasChars = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '`') return null;
    if (ch === '$' && !inSingle && (cmd[i + 1] === '(' || cmd[i + 1] === '{')) return null;
    if (inSingle) {
      if (ch === "'") inSingle = false; else cur += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < cmd.length) { cur += cmd[++i]; continue; }
      if (ch === '"') inDouble = false; else cur += ch;
      continue;
    }
    if (ch === "'") { inSingle = true; hasChars = true; continue; }
    if (ch === '"') { inDouble = true; hasChars = true; continue; }
    if (ch === '\\') { if (i + 1 >= cmd.length) return null; cur += cmd[++i]; hasChars = true; continue; }
    if (';|&><()'.includes(ch)) return null;
    if (ch === ' ' || ch === '\t') {
      if (hasChars) { tokens.push(cur); cur = ''; hasChars = false; }
      continue;
    }
    cur += ch;
    hasChars = true;
  }
  if (inSingle || inDouble) return null;
  if (hasChars) tokens.push(cur);
  if (!tokens.length) return null;

  // Bare trusted executable name only — reject all leading VAR=val env assignments
  // and any path separators ('/' or '\') or relative dot prefixes (WD-B1).
  const bin = tokens[0];
  if (!bin || bin.includes('=') || bin.includes('/') || bin.includes('\\') || bin.startsWith('.')) return null;
  const args = tokens.slice(1);
  for (const a of args) {
    if (hasSensitiveTokenPreview(a)) return null;
  }

  if (bin === 'git') {
    let si = 0;
    while (si < args.length) {
      if (args[si] === '-C') {
        if (si + 1 >= args.length || !isPreviewPathInsideProject(projDir, args[si + 1])) return null;
        si += 2;
        continue;
      }
      if (args[si] === '--no-pager') { si++; continue; }
      if (args[si].startsWith('-')) return null;
      break;
    }
    const sub = args[si];
    const rest = args.slice(si + 1);
    if (!sub) return null;
    if (['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'grep', 'describe', 'shortlog'].includes(sub)) {
      const allowedGitFlags = new Set([
        '-s', '--short', '-b', '--branch', '--porcelain', '--porcelain=v1', '--porcelain=v2',
        '-u', '-uno', '-unormal', '-uall', '--untracked-files', '--ignored', '--stat', '--numstat',
        '--shortstat', '--name-only', '--name-status', '--summary', '--check', '--cached', '--staged',
        '--no-color', '--color=never', '--oneline', '--graph', '--decorate', '--all', '-p', '-w',
        '-q', '--quiet', '-v', '-r', '-d', '-t', '-c', '-m', '-l', '--long', '--abbrev-commit',
        '--verify', '--abbrev-ref', '--show-toplevel', '--is-inside-work-tree', '--others',
        '--modified', '--deleted', '--exclude-standard', '--full-name', '-n', '-i', '-F', '-E',
        '-P', '-L', '-h', '-H', '-I', '--line-number', '--ignore-case', '--fixed-strings',
        '--files-with-matches', '--count', '--untracked', '--tags', '--always', '--dirty',
        '--exact-match', '-e', '-A', '-B', '-C',
      ]);
      let afterDD = false;
      for (const r of rest) {
        if (!afterDD && r === '--') { afterDD = true; continue; }
        if (r.startsWith(':(')) return null;
        if (!afterDD && r.startsWith('-')) {
          const okFlag = (sub === 'ls-files' && r === '-o') ||
            allowedGitFlags.has(r) ||
            /^-(?:n|U)?\d+$/.test(r) ||
            /^--(max-count|unified|pretty|format|since|until|author|grep|abbrev)=/.test(r);
          if (!okFlag) return null;
          continue;
        }
        if (afterDD && !isPreviewPathInsideProject(projDir, r)) return null;
        if ((r.startsWith('/') || r.startsWith('~') || r.startsWith('.')) && !isPreviewPathInsideProject(projDir, r)) return null;
      }
      return 'git ' + sub;
    }
    if (sub === 'worktree' && (rest.length === 1 || (rest.length === 2 && rest[1] === '--porcelain')) && rest[0] === 'list') {
      return 'git worktree list';
    }
    if (sub === 'branch' && rest.every((r) => ['--show-current', '-a', '-l', '--list', '-v', '-vv', '-r', '--remotes'].includes(r))) {
      return 'git branch';
    }
    return null;
  }
  if (bin === 'go') {
    const sub = args[0];
    const rest = args.slice(1);
    if (sub === 'version' && rest.length === 0) return 'go version';
    if (sub === 'env') {
      if (rest.every((a) => a === '-json' || /^[A-Z][A-Z0-9_]*$/.test(a))) return 'go env';
      return null;
    }
    if (sub === 'doc') {
      if (rest.every((a) => ['-all', '-cmd', '-short', '-src', '-u'].includes(a) ||
          (!a.startsWith('-') && (!(a.startsWith('/') || a.startsWith('~')) || isPreviewPathInsideProject(projDir, a))))) {
        return 'go doc';
      }
      return null;
    }
    if (['test', 'vet', 'list'].includes(sub)) {
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (['-v', '-race', '-short', '-failfast', '-vet=off', '-json', '-e', '-deps', '-test'].includes(a)) continue;
        if (['-run', '-bench', '-skip', '-count', '-timeout', '-parallel', '-tags', '-f', '-m'].includes(a)) {
          if (i + 1 >= rest.length) return null;
          i++;
          continue;
        }
        if (/^-(run|bench|skip|count|timeout|parallel|tags|f)=/.test(a)) continue;
        if (a.startsWith('-')) return null;
        const pkg = a.replace(/\/\.\.\.$/, '') || '.';
        if (!isPreviewPathInsideProject(projDir, pkg === '...' ? '.' : pkg)) return null;
      }
      return 'go ' + sub;
    }
    return null;
  }
  if (bin === 'node') {
    if (args[0] !== '--test') return null;
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === '--test-only' || /^--test-reporter=(spec|tap|dot)$/.test(a) || a.startsWith('--test-name-pattern=')) continue;
      if (a === '--test-name-pattern') { if (i + 1 >= args.length) return null; i++; continue; }
      if (a.startsWith('-') || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return 'node --test';
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(bin)) {
    if (args.length === 1 && args[0] === 'test') return bin + ' test';
    if (args.length === 2 && args[0] === 'run' && ['test', 'lint', 'typecheck', 'check'].includes(args[1])) {
      return bin + ' run ' + args[1];
    }
    return null;
  }
  if (bin === 'cargo' && ['test', 'check', 'clippy'].includes(args[0])) {
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (['--lib', '--bins', '--tests', '--all-targets', '--workspace', '-q', '--quiet', '-v', '--', '--nocapture'].includes(a)) continue;
      if (['-p', '--package', '--test', '--bin'].includes(a)) { if (i + 1 >= args.length || args[i + 1].startsWith('-')) return null; i++; continue; }
      return null;
    }
    return 'cargo ' + args[0];
  }
  if (bin === 'make') {
    const targets = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i].includes('=')) return null;
      if (args[i] === '-C') {
        if (i + 1 >= args.length || !isPreviewPathInsideProject(projDir, args[i + 1])) return null;
        i++;
        continue;
      }
      if (['-n', '--dry-run', '-s', '-q'].includes(args[i])) continue;
      if (args[i].startsWith('-') || !['test', 'check', 'checkdoc', 'lint', 'vet'].includes(args[i])) return null;
      targets.push(args[i]);
    }
    return targets.length ? 'make ' + targets[0] : null;
  }
  if (bin === 'tsc') {
    let hasNoEmit = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--noEmit') { hasNoEmit = true; continue; }
      if (['--pretty', '--strict', '--skipLibCheck'].includes(a)) continue;
      if (a === '-p' || a === '--project') {
        if (i + 1 >= args.length || !isPreviewPathInsideProject(projDir, args[i + 1])) return null;
        i++;
        continue;
      }
      if (a.startsWith('-') || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return hasNoEmit ? 'tsc --noEmit' : null;
  }
  if (bin === 'pytest') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (['-q', '-v', '-vv', '-x', '-s'].includes(a) || a.startsWith('-k=') || a.startsWith('--maxfail=')) continue;
      if (a === '-k' || a === '-m') { if (i + 1 >= args.length) return null; i++; continue; }
      if (a.startsWith('-')) return null;
      const t = a.split('::')[0];
      if (t && !isPreviewPathInsideProject(projDir, t)) return null;
    }
    return 'pytest';
  }
  if (bin === 'ruff') {
    const sub = args[0];
    if (sub !== 'check' && sub !== 'format') return null;
    let hasCheck = sub === 'check';
    for (const a of args.slice(1)) {
      if (sub === 'format' && a === '--check') { hasCheck = true; continue; }
      if (['-q', '-v', '--preview'].includes(a) || a.startsWith('--select=') || a.startsWith('--ignore=')) continue;
      if (a.startsWith('-') || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return hasCheck ? 'ruff ' + sub : null;
  }
  if (['mypy', 'eslint', 'shellcheck'].includes(bin)) {
    for (const a of args) {
      if (['-q', '-v', '--strict', '--no-error-summary', '-x'].includes(a) || a.startsWith('--max-warnings=') || a.startsWith('-s=')) continue;
      if (a.startsWith('-') || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return bin;
  }
  if (bin === 'find') {
    let i = 0;
    while (i < args.length && !args[i].startsWith('-')) {
      if (args[i] === '!' || !isPreviewPathInsideProject(projDir, args[i])) return null;
      i++;
    }
    for (; i < args.length; i++) {
      const a = args[i];
      if (['-print', '-print0', '-empty', '-not', '-and', '-or', '-a', '-o'].includes(a)) continue;
      if (['-name', '-iname', '-path', '-ipath', '-type', '-maxdepth', '-mindepth', '-size', '-mtime'].includes(a)) {
        if (i + 1 >= args.length) return null;
        i++;
        continue;
      }
      return null;
    }
    return 'find';
  }
  if (bin === 'sort') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (previewOnlyShortFlags(a, 'rnufhVcsb') || (a.startsWith('-k') && a.length > 2)) continue;
      if (a === '-k' || a === '-t') { if (i + 1 >= args.length) return null; i++; continue; }
      if (a.startsWith('-') || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return 'sort';
  }
  if (bin === 'uniq') {
    let files = 0;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (previewOnlyShortFlags(a, 'cdui')) continue;
      if (['-f', '-s', '-w'].includes(a)) { if (i + 1 >= args.length) return null; i++; continue; }
      if (a.startsWith('-')) return null;
      files++;
      if (files > 1 || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return 'uniq';
  }
  if (bin === 'rg' || bin === 'grep') {
    let explicitPat = false, filesMode = false, pos = 0, afterDD = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (!afterDD && a === '--') { afterDD = true; continue; }
      if (!afterDD && a.startsWith('-')) {
        if (previewOnlyShortFlags(a, 'niwFlcvHhrREPSIq')) continue;
        if (['--hidden', '--no-heading', '--line-number', '--smart-case', '--fixed-strings', '--files-with-matches', '--count'].includes(a)) continue;
        if (a === '--files') { filesMode = true; continue; }
        if (a === '-e' || a === '--regexp') { if (i + 1 >= args.length) return null; explicitPat = true; i++; continue; }
        if (['-A', '-B', '-C', '-m', '-g', '--glob', '-t', '--type', '--max-count'].includes(a)) { if (i + 1 >= args.length) return null; i++; continue; }
        if (/^--(glob|type|max-count)=/.test(a)) continue;
        return null;
      }
      pos++;
      if (pos === 1 && !explicitPat && !filesMode) continue;
      if (!isPreviewPathInsideProject(projDir, a)) return null;
    }
    return bin;
  }
  if (bin === 'jq') {
    let pos = 0;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (previewOnlyShortFlags(a, 'rceSMnjs')) continue;
      if (a === '--arg' || a === '--argjson') { if (i + 2 >= args.length) return null; i += 2; continue; }
      if (a.startsWith('-')) return null;
      pos++;
      if (pos === 1) continue;
      if (!isPreviewPathInsideProject(projDir, a)) return null;
    }
    return 'jq';
  }
  if (bin === 'head' || bin === 'tail') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-q' || a === '-v' || /^-[nc].+/.test(a) || /^-\d+$/.test(a)) continue;
      if (a === '-n' || a === '-c') { if (i + 1 >= args.length) return null; i++; continue; }
      if (a.startsWith('-') || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return bin;
  }
  const simpleReadShort = {
    ls: 'lahtrS1FdG', wc: 'lwcLm', cat: 'nbstveET', stat: 'fLt', file: 'bIikLNhnv',
    du: 'shckmxd', diff: 'uNrqBwbi', realpath: 'eqs', basename: 'a', dirname: '',
    shasum: 'a', sha256sum: 'bct', md5: 'qr',
  };
  if (Object.prototype.hasOwnProperty.call(simpleReadShort, bin)) {
    const allowed = simpleReadShort[bin];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if ((bin === 'shasum' && a === '-a') || (bin === 'du' && a === '-d') || (bin === 'stat' && a === '-f')) {
        if (i + 1 >= args.length) return null;
        i++;
        continue;
      }
      if (allowed && previewOnlyShortFlags(a, allowed)) continue;
      if (a.startsWith('-') || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return bin;
  }
  if (bin === 'cut') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-s' || /^-[dfc].+/.test(a)) continue;
      if (['-d', '-f', '-c'].includes(a)) { if (i + 1 >= args.length) return null; i++; continue; }
      if (a.startsWith('-') || !isPreviewPathInsideProject(projDir, a)) return null;
    }
    return 'cut';
  }
  if (bin === 'tr') {
    let pos = 0;
    for (const a of args) {
      if (previewOnlyShortFlags(a, 'dscC')) continue;
      if (a.startsWith('-')) return null;
      pos++;
    }
    return pos >= 1 && pos <= 2 ? 'tr' : null;
  }
  if (bin === 'pwd' && args.every((a) => a === '-L' || a === '-P')) return 'pwd';
  if (bin === 'whoami' && args.length === 0) return 'whoami';
  if (bin === 'uname' && args.every((a) => previewOnlyShortFlags(a, 'amnprsv'))) return 'uname';
  if (bin === 'date' && args.every((a) => a === '-u' || a.startsWith('+'))) return 'date';
  if (bin === 'df' && args.every((a) => previewOnlyShortFlags(a, 'hPkTi') || (!a.startsWith('-') && isPreviewPathInsideProject(projDir, a)))) return 'df';
  if (bin === 'which' && args.length > 0 && args.every((a) => a === '-a' || (!a.startsWith('-') && !a.includes('/') && !a.includes('\\')))) return 'which';
  if (bin === 'echo' || bin === 'printf') return bin;
  return null;
}

/* ── feature #17: re-expand a resolved prompt ───────────────────────────────
   Turn the collapsed (already-resolved) card into a tap-to-expand chip: tapping
   reveals the original prompt snapshot (the 'attention' event's own text) and
   what was answered (the key from the 'approved' event, mapped back to its
   option label where possible), then tapping again re-collapses. Read-only —
   no re-approving. A resolved card carries no interactive children, so a single
   click handler on the whole card is unambiguous; the collapse/resolve
   machinery in attentionCard/resolveAttentions is left exactly as it was. */
/** @param {HTMLElement} card @param {BridgeEvent} event @param {{kind:string, ts:string|null, key?:string}} resolution */
function makeResolvedExpandable(card, event, resolution) {
  const detail = document.createElement('div');
  detail.className = 'attn-detail hidden';

  const snap = document.createElement('pre');
  snap.className = 'attn-detail-prompt';
  snap.textContent = event.text || '(no prompt text captured)';
  detail.appendChild(snap);

  const answer = document.createElement('div');
  answer.className = 'attn-detail-answer';
  answer.textContent = resolutionAnswer(event, resolution);
  detail.appendChild(answer);
  card.appendChild(detail);

  const hint = document.createElement('div');
  hint.className = 'attn-expand-hint';
  hint.textContent = 'tap to see details';
  card.appendChild(hint);

  card.classList.add('expandable');
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');
  card.setAttribute('aria-expanded', 'false');
  const toggle = () => {
    const open = !detail.classList.toggle('hidden');   // toggle returns true when re-hidden
    card.setAttribute('aria-expanded', open ? 'true' : 'false');
    hint.textContent = open ? 'tap to hide' : 'tap to see details';
  };
  card.addEventListener('click', toggle);
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });
}

// The human-readable "what was answered" line for a re-expanded card. An
// approved digit is mapped back to its option's full label when the snapshot
// still parses (so "3" reads "3. No, and tell Claude…"); 'esc' reads as a
// dismissal; a desk-answered / timed-out resolution carries no key.
/** @param {BridgeEvent} event @param {{kind:string, ts:string|null, key?:string}} resolution @returns {string} */
function resolutionAnswer(event, resolution) {
  if (resolution.kind === 'approved') {
    const key = resolution.key;
    if (key === 'esc') return 'You dismissed this (Esc)';
    if (key) {
      const opt = promptOptions(event.text).find((o) => o.key === key);
      return 'You answered: ' + (opt ? opt.label : key);
    }
    return 'Answered from phone';
  }
  return 'Resolved at the desk, or it timed out';
}
/* ── end #17 ────────────────────────────────────────────────────────────────*/

/** @param {string} [text] @returns {HTMLElement} */
function promptExcerpt(text) {
  const pre = document.createElement('pre');
  const lines = (text || '').split('\n');
  if (lines.length > 4) {
    const excerpt = lines.slice(-4).join('\n');
    pre.textContent = excerpt;
    const more = document.createElement('button');
    more.className = 'show-more';
    more.textContent = 'show full prompt';
    more.onclick = () => {   // a toggle, not a one-way door
      const expanded = more.textContent === 'collapse';
      pre.textContent = expanded ? excerpt : text;
      more.textContent = expanded ? 'show full prompt' : 'collapse';
    };
    const wrap = document.createElement('div');
    wrap.appendChild(more);
    wrap.appendChild(pre);
    return wrap;
  }
  pre.textContent = text || '(no prompt text captured)';
  return pre;
}

/* ── feature #16: labelled, stacked approval buttons ────────────────────────
   Parse the dialog's own numbered options out of the captured snapshot
   (protocol.md §5) and keep the FULL option text, not just the digit. Each
   option becomes { key, label, deny }:
     key   — the bare digit the dialog expects, sent verbatim to /api/approve
             (layout/labels change here; the key on the wire never does)
     label — the whole option line, digit and all ("2. No, and tell Claude
             what to do differently"), so the phone button reads like the TUI
     deny  — a "No…" choice: styled distinctly and wired to the guidance flow
   Fallback when nothing parses: the canonical 1=Yes / 3=No pair, matching the
   daemon's 1/3/esc contract (approveKeys always adds the esc button). */
/** @param {string} [text] @returns {{key:string, label:string, deny:boolean}[]} */
function promptOptions(text) {
  const raw = (text || '').replace(/\r\n/g, '\n').split('\n');
  let end = raw.length;
  while (end > 0 && raw[end - 1].trim() === '') end--;
  const tail = raw.slice(Math.max(0, end - 22), end);

  /** @type {{key:string, label:string, deny:boolean}[]} */
  let group = [];
  let lastNum = 0;
  for (const line of tail) {
    const m = line.match(/^\s*(?:[❯›>]\s*)?([1-4])\.\s*(.+?)\s*$/);
    if (m) {
      const n = Number(m[1]);
      // Start a fresh group when numbering restarts (e.g. prose "1. ... 2. ..."
      // above the real dialog's "1. Yes ... 2. ...").
      if (n <= lastNum) group = [];
      lastNum = n;
      const body = m[2].trim();
      group.push({ key: m[1], label: m[1] + '. ' + body, deny: /^no\b/i.test(body) });
    }
  }
  if (group.length) return group;

  // Antigravity unnumbered choice menus (e.g. folder trust:
  // "> Yes, I trust this folder" / "  No, exit" / "↑/↓ Navigate · enter Confirm").
  const low = tail.join('\n').toLowerCase();
  if (low.includes('↑/↓ navigate') && low.includes('enter confirm')) {
    /** @type {{key:string, label:string, deny:boolean}[]} */
    const choices = [];
    for (const line of tail) {
      const sel = line.match(/^\s*>\s+(.+?)\s*$/);
      const body = sel ? sel[1].trim() : null;
      if (body && /^yes\b/i.test(body)) {
        choices.push({ key: 'y', label: body, deny: false });
      } else if (!sel) {
        const plain = line.match(/^\s{2,}(.+?)\s*$/);
        if (plain && /^no\b/i.test(plain[1].trim())) {
          choices.push({ key: 'n', label: plain[1].trim(), deny: true });
        }
      }
    }
    if (choices.length) return choices;
  }

  return [
    { key: '1', label: '1. Yes', deny: false },
    { key: '3', label: '3. No', deny: true }];
}

// The live card's buttons: one full-width button per option, stacked
// vertically and labelled with the dialog's real text. Affirmative choices are
// primary; the deny option and the Esc/dismiss button carry secondary/danger
// styling so they never read as the default tap. The key each sends is
// unchanged — only the label and the layout do.
/** @param {BridgeEvent} event @returns {HTMLElement} */
function approveKeys(event) {
  const keys = document.createElement('div');
  keys.className = 'keys';
  for (const opt of promptOptions(event.text)) {
    const btn = document.createElement('button');
    btn.className = 'key-opt' + (opt.deny ? ' deny' : '');
    btn.textContent = opt.label;
    btn.onclick = () => {
      approve(event.agent, opt.key);
      // "No" in Claude Code means "no — and tell me what to do instead": the
      // agent opens a guidance input, and the next phone message lands straight
      // in it. Point the composer there instead of leaving the user wondering.
      if (opt.deny) offerGuidance(event.agent, event.name);
    };
    keys.appendChild(btn);
  }
  const esc = document.createElement('button');
  esc.className = 'key-opt esc';
  esc.textContent = '⎋ Esc';
  esc.onclick = () => approve(event.agent, 'esc');
  keys.appendChild(esc);
  return keys;
}
/* ── end #16 ────────────────────────────────────────────────────────────────*/

// After a No: the agent is waiting to hear what to do differently. Point the
// composer at that conversation (and in a room/project channel, pre-seed
// @<agentName> so the guidance targets ONLY the denied agent rather than
// broadcasting to the whole channel — N-B4).
/** @param {string} agentID @param {string} [name] */
function offerGuidance(agentID, name) {
  const agentName = name || contactName(agentID) || '';
  state.guidance = { agent: agentID, name: agentName || undefined, until: Date.now() + 2 * 60 * 1000 };
  if (isRoomId(state.selected) && agentName) {
    const mentionPrefix = '@' + agentName + ' ';
    if (!input.value.trim()) {
      input.value = mentionPrefix;
      const pos = input.value.length;
      input.selectionStart = pos;
      input.selectionEnd = pos;
      try { localStorage.setItem(draftKey(), input.value); } catch (_) { /* ignore */ }
      autogrow();
      updateChannelTargetBar();
    }
  }
  input.placeholder = 'Tell ' + (agentName || 'the agent') + ' what to do differently…';
  input.focus();
}

/* ---------- composer ---------- */

const input = /** @type {HTMLTextAreaElement} */ ($('msg-input'));

function autogrow() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 120) + 'px';
}

/** @returns {string} */
function draftKey() { return 'draft-' + state.selected; }

function restoreDraft() {
  input.value = readStoredText(draftKey()) || '';
  autogrow();
}

input.addEventListener('input', () => {
  try { localStorage.setItem(draftKey(), input.value); } catch (_) { /* keep the live draft */ }
  autogrow();
  updateChannelTargetBar();
  updateMentionBarFor(input, $('mention-bar'));
});
input.addEventListener('click', () => updateMentionBarFor(input, $('mention-bar')));
input.addEventListener('keyup', () => updateMentionBarFor(input, $('mention-bar')));

const coarsePointer = matchMedia('(pointer: coarse)').matches;
input.addEventListener('keydown', (e) => {
  // Desktop: Enter sends, Shift+Enter breaks. Touch: Enter always breaks
  // (fat-thumb protection) — the send button is the only trigger.
  if (e.key === 'Enter' && !e.shiftKey && !coarsePointer) {
    e.preventDefault();
    sendMessage();
  }
});

/* ---------- attachments ---------- */

let pendingImage = null; // base64 payload (no data: prefix)
let pendingImageThread = null;
let attachmentGeneration = 0;

$('attach-btn').addEventListener('click', () => $('attach-input').click());

$('attach-input').addEventListener('change', async (e) => {
  const target = /** @type {HTMLInputElement} */ (e.target);
  const file = target.files && target.files[0];
  target.value = '';
  if (!file) return;
  const generation = ++attachmentGeneration;
  const thread = state.selected;
  const dataUrl = await downscale(file).catch(() => null);
  // Decoding is asynchronous. Navigation, removal, or a newer picker invalidates
  // this result so an old photo cannot attach itself to a different thread.
  if (generation !== attachmentGeneration || thread !== state.selected) return;
  if (!dataUrl) {
    // Never fail silently: a CSP block or an undecodable file used to end
    // here with no trace (found live 2026-07-06).
    alert('Couldn’t read that photo — try picking it again.');
    return;
  }
  pendingImage = dataUrl.split(',')[1];
  pendingImageThread = thread;
  /** @type {HTMLImageElement} */ ($('attach-thumb')).src = dataUrl;
  $('attach-preview').classList.remove('hidden');
});

$('attach-remove').addEventListener('click', clearAttachment);

function clearAttachment() {
  attachmentGeneration++;
  pendingImage = null;
  pendingImageThread = null;
  /** @type {HTMLImageElement} */ ($('attach-thumb')).src = '';
  $('attach-preview').classList.add('hidden');
}

/* Re-encode client-side: caps dimensions at 2048px and always produces
   JPEG — smaller uploads and HEIC handled for free by the canvas. */
/** @param {File} file @returns {Promise<string>} */
function downscale(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 2048 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image decode failed')); };
    img.src = url;
  });
}

function sendMessage() {
  const body = input.value.trim();
  const image = pendingImageThread === state.selected ? pendingImage : null;
  if ((!body && !image) || !state.selected) return;
  if (outboundTooLong(body)) {
    flashToast('Message is over 4,000 bytes — shorten it before sending');
    input.focus();
    return;
  }
  // A quote rides on a text send only — the upload path carries none, so a
  // photo drops any pending quote rather than show an inset the agent won't get.
  const quote = image ? null : state.quote;
  /** @type {PendingMsg} */
  const msg = {
    clientId: crypto.randomUUID(),
    agent: state.selected,               // a contact id, or a room id ("room:crew")
    name: threadName(state.selected) || '?',
    text: body,
    image: image || null,
    quote: quote || null,
    ts: new Date().toISOString(),
    mstate: 'sending',
    inflight: false,
  };
  state.pending.push(msg);

  // Persist before clearing the composer. If storage is full/unavailable while
  // offline, the message has nowhere durable to go: leave every byte (including
  // the attachment/quote) in place and say so instead of creating a volatile
  // queued bubble that disappears on reload.
  const durable = savePending();
  if (!durable) {
    state.pending.pop();
    flashToast('Couldn’t save a retry copy — message kept in composer');
    input.focus();
    return;
  }

  input.value = '';
  try { localStorage.removeItem(draftKey()); } catch (_) { /* cleared in memory */ }
  clearAttachment();
  autogrow();
  hideMentionBar($('mention-bar'));
  updateChannelTargetBar();
  requestNotifyPermission();
  state.guidance = null;   // whatever this message was, the No has its answer
  state.quote = null;      // the chip is consumed; the quote now rides on the msg
  renderQuoteChip();
  renderFeed();
  if (!state.connected) {                // banner is up — don't wait on a dead link
    msg.mstate = 'queued';
    savePending();
    renderFeed();
    return;
  }
  deliver(msg);
}

/** @param {string} text @returns {boolean} */
function outboundTooLong(text) {
  return new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES;
}

$('send-btn').addEventListener('click', sendMessage);

/* ---------- @-mention autocomplete & channel target bar ---------- */

/** @param {HTMLTextAreaElement} textarea @returns {{query: string, start: number, end: number} | null} */
function activeMentionMatch(textarea) {
  if (!textarea) return null;
  const cursor = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
  const before = textarea.value.slice(0, cursor);
  const m = before.match(/(?:^|[\s(])@([A-Za-z0-9_-]*)$/);
  if (!m) return null;
  const atPos = before.lastIndexOf('@');
  if (atPos < 0) return null;
  return { query: m[1].toLowerCase(), start: atPos, end: cursor };
}

/** @param {HTMLElement | null} barEl */
function hideMentionBar(barEl) {
  if (!barEl) return;
  barEl.classList.add('hidden');
  barEl.innerHTML = '';
}

/** @param {HTMLTextAreaElement} textarea @param {HTMLElement | null} barEl */
function updateMentionBarFor(textarea, barEl) {
  if (!barEl || !textarea || state.view !== 'thread' || !isRoomId(state.selected)) {
    hideMentionBar(barEl);
    return;
  }
  const match = activeMentionMatch(textarea);
  if (!match) {
    hideMentionBar(barEl);
    return;
  }
  const members = roomMemberContacts(state.selected);
  const q = match.query;
  const matched = members
    .filter((c) => c.name.toLowerCase().includes(q))
    .sort((a, b) => {
      const ap = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bp = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      if (ap !== bp) return ap - bp;
      const al = a.status !== 'offline' ? 0 : 1;
      const bl = b.status !== 'offline' ? 0 : 1;
      if (al !== bl) return al - bl;
      return a.name.localeCompare(b.name);
    });
  /** @type {Array<{handle: string, live: boolean, meta: string}>} */
  const items = matched.map((c) => ({
    handle: c.name,
    live: c.status !== 'offline',
    meta: c.provider || (c.status !== 'offline' ? 'live' : 'offline'),
  }));
  if (members.length > 1 && 'all'.startsWith(q)) {
    items.push({ handle: 'all', live: true, meta: `all ${members.length}` });
  }
  if (!items.length) {
    hideMentionBar(barEl);
    return;
  }
  barEl.innerHTML = '';
  for (const item of items) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'mention-chip';
    chip.setAttribute('role', 'option');
    chip.dataset.mention = item.handle;
    const dot = document.createElement('span');
    dot.className = 'mention-chip-dot' + (item.live ? ' live' : '');
    chip.appendChild(dot);
    const label = document.createElement('span');
    label.textContent = '@' + item.handle;
    chip.appendChild(label);
    if (item.meta) {
      const meta = document.createElement('span');
      meta.className = 'mention-chip-meta';
      meta.textContent = item.meta;
      chip.appendChild(meta);
    }
    chip.addEventListener('mousedown', (e) => e.preventDefault());
    chip.addEventListener('click', () => {
      insertMentionToken(textarea, barEl, match.start, match.end, item.handle);
    });
    barEl.appendChild(chip);
  }
  barEl.classList.remove('hidden');
}

/** @param {HTMLTextAreaElement} textarea @param {HTMLElement | null} barEl @param {number} start @param {number} end @param {string} handle */
function insertMentionToken(textarea, barEl, start, end, handle) {
  const token = '@' + handle + ' ';
  textarea.value = textarea.value.slice(0, start) + token + textarea.value.slice(end);
  const pos = start + token.length;
  textarea.selectionStart = pos;
  textarea.selectionEnd = pos;
  if (textarea === input) {
    try { localStorage.setItem(draftKey(), input.value); } catch (_) { /* ignore */ }
    autogrow();
    updateChannelTargetBar();
  } else {
    autogrowThreadInput();
  }
  hideMentionBar(barEl);
  textarea.focus();
}

function updateChannelTargetBar() {
  const bar = $('channel-target-bar');
  const label = $('channel-target-label');
  if (!bar || !label) return;
  if (state.view !== 'thread' || !isRoomId(state.selected)) {
    bar.classList.add('hidden');
    hideMentionBar($('mention-bar'));
    return;
  }
  bar.classList.remove('hidden');
  const room = roomById(state.selected);
  const members = roomMemberContacts(state.selected);
  const liveCount = members.filter((c) => c.status !== 'offline').length;
  const parsed = extractDraftMentions(input.value, members);
  if (!parsed.all && parsed.contacts.length > 0) {
    bar.classList.add('targeted');
    const targetText = 'To: ' + parsed.contacts.map((c) => '@' + c.name).join(', ') + ' only';
    if (label.textContent !== targetText) label.textContent = targetText;
  } else {
    bar.classList.remove('targeted');
    const roomName = (room && room.name) || '#crew';
    const allText = room && room.kind === 'project'
      ? (members.length === 0
        ? `No agents in ${roomName} yet — tap + to spawn one`
        : `To: all ${liveCount > 0 ? liveCount + ' live' : members.length} in ${roomName}`)
      : `To: everyone in ${roomName}`;
    if (label.textContent !== allText) label.textContent = allText;
  }
}

/* ---------- Explicit Project Channel Builder & In-Channel Spawn ---------- */

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** @type {{
 *   mode: 'create' | 'edit',
 *   channelId: string | null,
 *   channelName: string,
 *   candidates: ProjectFolderCandidate[],
 *   selectedFolders: Set<string>,
 *   query: string,
 *   loading: boolean,
 *   submitting: boolean,
 *   deleteArmed: boolean,
 *   reqGen: number,
 * }} */
const projSheet = {
  mode: 'create',
  channelId: null,
  channelName: '',
  candidates: [],
  selectedFolders: new Set(),
  query: '',
  loading: false,
  submitting: false,
  deleteArmed: false,
  reqGen: 0,
};

/** @param {string} raw @returns {string} */
function normalizeChannelSlug(raw) {
  return (raw || '').trim().replace(/^#+/, '').toLowerCase();
}

/** @param {string} slug @returns {boolean} */
function isValidChannelSlug(slug) {
  return !!slug && slug !== 'crew' && PROJECT_SLUG_RE.test(slug);
}

function updateProjectChannelSubmitState() {
  const nameIn = /** @type {HTMLInputElement | null} */ ($('project-channel-name'));
  const submitBtn = /** @type {HTMLButtonElement | null} */ ($('project-channel-submit'));
  const countEl = $('project-folder-count');
  const n = projSheet.selectedFolders.size;
  if (countEl) {
    countEl.textContent = n > 0 ? `${n} selected` : '0 selected · pick ≥ 1';
  }
  if (submitBtn && nameIn) {
    const slug = normalizeChannelSlug(nameIn.value);
    submitBtn.disabled = projSheet.loading || projSheet.submitting ||
      !isValidChannelSlug(slug) || n === 0;
  }
}

function renderProjectFolderList() {
  const list = $('project-folder-list');
  if (!list) return;
  list.textContent = '';

  if (projSheet.loading) {
    const note = document.createElement('p');
    note.className = 'magnus-detail-note';
    note.textContent = 'Loading allowlisted folders…';
    list.appendChild(note);
    updateProjectChannelSubmitState();
    return;
  }

  const q = projSheet.query.trim().toLowerCase();
  const filtered = projSheet.candidates.filter((c) => {
    if (!q) return true;
    return (c.name || '').toLowerCase().includes(q) ||
      (c.display || '').toLowerCase().includes(q) ||
      (c.directory || '').toLowerCase().includes(q);
  });

  if (!filtered.length) {
    const empty = document.createElement('p');
    empty.className = 'magnus-empty';
    empty.textContent = q
      ? 'No matching allowlisted folders.'
      : 'No allowlisted workspace folders discovered.';
    list.appendChild(empty);
    updateProjectChannelSubmitState();
    return;
  }

  for (const cand of filtered) {
    const ownedByOther = !!(cand.assigned_channel_id &&
      cand.assigned_channel_id !== projSheet.channelId);
    const checked = projSheet.selectedFolders.has(cand.directory);

    const row = document.createElement('label');
    row.className = 'project-folder-row' + (ownedByOther ? ' assigned' : '') + (checked ? ' checked' : '');
    row.dataset.folder = cand.directory;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.disabled = ownedByOther || projSheet.submitting;
    cb.addEventListener('change', () => {
      if (cb.checked) projSheet.selectedFolders.add(cand.directory);
      else projSheet.selectedFolders.delete(cand.directory);
      row.classList.toggle('checked', cb.checked);
      updateProjectChannelSubmitState();
    });
    row.appendChild(cb);

    const body = document.createElement('span');
    body.className = 'project-folder-body';
    const top = document.createElement('span');
    top.className = 'project-folder-top';
    const title = document.createElement('span');
    title.className = 'project-folder-name';
    title.textContent = cand.name || cand.display || cand.directory;
    top.appendChild(title);

    if (cand.is_git_repo) {
      const gitTag = document.createElement('span');
      gitTag.className = 'magnus-tag';
      gitTag.textContent = 'git';
      top.appendChild(gitTag);
    } else if (cand.is_container) {
      const wsTag = document.createElement('span');
      wsTag.className = 'magnus-tag';
      wsTag.textContent = 'workspace';
      top.appendChild(wsTag);
    }
    if (cand.active_agents > 0) {
      const agTag = document.createElement('span');
      agTag.className = 'magnus-tag';
      agTag.textContent = `${cand.active_agents} live`;
      top.appendChild(agTag);
    }
    if (ownedByOther) {
      const ownTag = document.createElement('span');
      ownTag.className = 'project-folder-assigned-tag';
      ownTag.textContent = 'in ' + (cand.assigned_channel_name || 'another channel');
      top.appendChild(ownTag);
    }
    body.appendChild(top);

    const pathEl = document.createElement('span');
    pathEl.className = 'project-folder-path';
    pathEl.textContent = cand.display || cand.directory;
    body.appendChild(pathEl);

    row.appendChild(body);
    list.appendChild(row);
  }
  updateProjectChannelSubmitState();
}

/** @param {Room | null} [existingRoom] */
async function openProjectChannelSheet(existingRoom) {
  const sheet = $('project-channel-sheet');
  const titleEl = $('project-channel-title');
  const nameIn = /** @type {HTMLInputElement | null} */ ($('project-channel-name'));
  const searchIn = /** @type {HTMLInputElement | null} */ ($('project-folder-search'));
  const errEl = $('project-channel-error');
  const submitBtn = /** @type {HTMLButtonElement | null} */ ($('project-channel-submit'));
  const delBtn = /** @type {HTMLButtonElement | null} */ ($('project-channel-delete'));
  if (!sheet || !titleEl || !nameIn || !searchIn || !errEl || !submitBtn || !delBtn) return;

  const isEdit = !!(existingRoom && existingRoom.kind === 'project');
  projSheet.mode = isEdit ? 'edit' : 'create';
  projSheet.channelId = isEdit && existingRoom ? existingRoom.id : null;
  projSheet.channelName = isEdit && existingRoom ? existingRoom.name : '';
  projSheet.selectedFolders = new Set(
    isEdit && existingRoom
      ? (Array.isArray(existingRoom.folders) && existingRoom.folders.length
        ? existingRoom.folders
        : (existingRoom.directory ? [existingRoom.directory] : []))
      : [],
  );
  projSheet.candidates = [];
  projSheet.query = '';
  projSheet.loading = true;
  projSheet.submitting = false;
  projSheet.deleteArmed = false;
  const gen = ++projSheet.reqGen;

  titleEl.textContent = isEdit ? `Edit ${projSheet.channelName}` : 'New project channel';
  nameIn.value = isEdit ? normalizeChannelSlug(projSheet.channelName) : '';
  searchIn.value = '';
  errEl.textContent = '';
  errEl.classList.add('hidden');
  submitBtn.textContent = isEdit ? 'Save changes' : 'Create channel';
  delBtn.classList.toggle('hidden', !isEdit);
  delBtn.classList.remove('confirm');
  delBtn.disabled = false;
  delBtn.textContent = 'Delete channel';

  renderProjectFolderList();
  openModal(sheet, nameIn);

  const res = await boundedJSON('/api/projects');
  if (gen !== projSheet.reqGen || sheet.classList.contains('hidden')) return;
  projSheet.loading = false;
  if (!res || !res.response || !res.response.ok || !res.data) {
    errEl.textContent = 'Couldn’t load allowlisted folders from Bridge.';
    errEl.classList.remove('hidden');
    renderProjectFolderList();
    return;
  }
  projSheet.candidates = Array.isArray(res.data.candidates) ? res.data.candidates : [];
  if (isEdit && Array.isArray(res.data.channels)) {
    const ch = res.data.channels.find((c) => c.id === projSheet.channelId);
    if (ch) {
      if (ch.slug) nameIn.value = ch.slug;
      if (Array.isArray(ch.folders)) projSheet.selectedFolders = new Set(ch.folders);
    }
  }
  renderProjectFolderList();
}

function closeProjectChannelSheet() {
  projSheet.reqGen++;
  projSheet.submitting = false;
  projSheet.deleteArmed = false;
  closeModal($('project-channel-sheet'));
}

/** @param {any} data */
function applyProjectMutationResponse(data) {
  if (data && Array.isArray(data.rooms)) {
    state.rooms = data.rooms;
  }
  renderList();
  renderMagnus();
  if (state.view === 'thread') updateThreadHeader();
}

/** @param {SubmitEvent} e */
async function handleProjectChannelSubmit(e) {
  e.preventDefault();
  if (projSheet.submitting || projSheet.loading) return;
  const nameIn = /** @type {HTMLInputElement | null} */ ($('project-channel-name'));
  const errEl = $('project-channel-error');
  if (!nameIn || !errEl) return;

  const showErr = (msg) => {
    errEl.textContent = msg;
    errEl.classList.remove('hidden');
  };

  const slug = normalizeChannelSlug(nameIn.value);
  if (!isValidChannelSlug(slug)) {
    showErr('Channel name must be lowercase letters, numbers, and hyphens (1–40 chars, not “crew”).');
    return;
  }
  const folders = Array.from(projSheet.selectedFolders);
  if (!folders.length) {
    showErr('Select at least one allowlisted folder for this channel.');
    return;
  }

  errEl.textContent = '';
  errEl.classList.add('hidden');
  projSheet.submitting = true;
  updateProjectChannelSubmitState();

  const payload = projSheet.mode === 'edit'
    ? { action: 'update', id: projSheet.channelId, name: slug, folders }
    : { action: 'create', name: slug, folders };
  const res = await api('/api/projects', payload);
  projSheet.submitting = false;
  const data = res ? await res.json().catch(() => null) : null;
  if (!res || !res.ok) {
    const code = data && data.error;
    if (code === 'folder-already-assigned') {
      const conflict = data && data.conflict_channel ? ` (${data.conflict_channel})` : '';
      showErr(`One of those folders already belongs to another channel${conflict}.`);
    } else if (code === 'name-conflict') {
      showErr(`Channel #${slug} already exists.`);
    } else if (code === 'invalid-folder') {
      showErr('Selected folder is not in Bridge’s allowlisted workspace folders.');
    } else {
      showErr((data && data.message) || 'Couldn’t save project channel.');
    }
    updateProjectChannelSubmitState();
    return;
  }

  const createdChannel = data && data.channel;
  const wasCreate = projSheet.mode === 'create';
  applyProjectMutationResponse(data);
  closeProjectChannelSheet();
  if (!(data && Array.isArray(data.rooms))) void refreshStatus();
  if (wasCreate && createdChannel && createdChannel.id) {
    flashToast(`Created ${createdChannel.name || ('#' + slug)}`);
    navigateToThread(createdChannel.id);
  } else {
    flashToast(`Updated #${slug}`);
  }
}

async function handleProjectChannelDelete() {
  if (projSheet.mode !== 'edit' || !projSheet.channelId || projSheet.submitting) return;
  const delBtn = /** @type {HTMLButtonElement | null} */ ($('project-channel-delete'));
  const errEl = $('project-channel-error');
  if (!delBtn || !errEl) return;

  if (!projSheet.deleteArmed) {
    projSheet.deleteArmed = true;
    delBtn.classList.add('confirm');
    delBtn.textContent = `Tap again to delete ${projSheet.channelName || 'channel'}`;
    return;
  }

  const deletingId = projSheet.channelId;
  const deletingName = projSheet.channelName || 'channel';
  projSheet.submitting = true;
  delBtn.disabled = true;
  updateProjectChannelSubmitState();

  const res = await api('/api/projects', { action: 'delete', id: deletingId });
  projSheet.submitting = false;
  const data = res ? await res.json().catch(() => null) : null;
  if (!res || !res.ok) {
    projSheet.deleteArmed = false;
    delBtn.disabled = false;
    delBtn.classList.remove('confirm');
    delBtn.textContent = 'Delete channel';
    errEl.textContent = (data && data.message) || 'Couldn’t delete channel.';
    errEl.classList.remove('hidden');
    updateProjectChannelSubmitState();
    return;
  }

  const wasOpen = state.view === 'thread' && state.selected === deletingId;
  applyProjectMutationResponse(data);
  closeProjectChannelSheet();
  if (!(data && Array.isArray(data.rooms))) void refreshStatus();
  if (wasOpen) navigateToList();
  flashToast(`Deleted ${deletingName}`);
}

$('new-channel-btn')?.addEventListener('click', () => { void openProjectChannelSheet(null); });
$('channel-edit-btn')?.addEventListener('click', () => {
  const room = roomById(state.selected);
  if (room && room.kind === 'project') void openProjectChannelSheet(room);
});
$('channel-new-btn')?.addEventListener('click', () => {
  const room = roomById(state.selected);
  if (room && room.kind === 'project') openCreateSheetForRoom(room);
});
$('project-channel-close')?.addEventListener('click', closeProjectChannelSheet);
$('project-channel-backdrop')?.addEventListener('click', closeProjectChannelSheet);
$('project-channel-form')?.addEventListener('submit', (e) => {
  void handleProjectChannelSubmit(/** @type {SubmitEvent} */ (e));
});
$('project-channel-delete')?.addEventListener('click', () => { void handleProjectChannelDelete(); });
$('project-channel-name')?.addEventListener('input', updateProjectChannelSubmitState);
$('project-folder-search')?.addEventListener('input', (e) => {
  projSheet.query = /** @type {HTMLInputElement} */ (e.target).value;
  renderProjectFolderList();
});

$('channel-mention-btn')?.addEventListener('click', () => {
  if (!isRoomId(state.selected)) return;
  const cursor = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
  const before = input.value.slice(0, cursor);
  const after = input.value.slice(cursor);
  const needsSpace = before.length > 0 && !/\s$/.test(before);
  const insert = (needsSpace ? ' ' : '') + '@';
  input.value = before + insert + after;
  const nextPos = before.length + insert.length;
  input.selectionStart = nextPos;
  input.selectionEnd = nextPos;
  autogrow();
  input.focus();
  updateMentionBarFor(input, $('mention-bar'));
});

/* ---------- Slack-style reply thread sheet ---------- */

const threadInput = /** @type {HTMLTextAreaElement | null} */ ($('thread-reply-input'));

function autogrowThreadInput() {
  if (!threadInput) return;
  threadInput.style.height = 'auto';
  threadInput.style.height = Math.min(threadInput.scrollHeight, 120) + 'px';
}

/** @param {number} rootId */
function openReplyThread(rootId) {
  if (!rootId) return;
  state.openThreadRootId = rootId;
  const alsoChk = /** @type {HTMLInputElement | null} */ ($('thread-also-channel'));
  if (alsoChk) alsoChk.checked = false;
  hideMentionBar($('thread-mention-bar'));
  renderReplyThread();
  openModal($('reply-thread-sheet'), threadInput || $('reply-thread-close'));
}

function closeReplyThread() {
  actionReturnThreadRootId = null;
  state.openThreadRootId = null;
  hideMentionBar($('thread-mention-bar'));
  const sheet = $('reply-thread-sheet');
  if (sheet && !sheet.classList.contains('hidden')) closeModal(sheet);
}

function renderReplyThread() {
  const rootId = state.openThreadRootId;
  const body = $('reply-thread-body');
  if (!rootId || !body) return;
  const all = visibleEvents();
  const root = all.find((e) => e.id === rootId) || state.events.find((e) => e.id === rootId);
  const replies = all.filter((e) => e.thread_id === rootId && isThreadableEvent(e));
  const pendingReplies = visiblePending().filter((m) => m.threadId === rootId);
  const totalCount = replies.length + pendingReplies.length;

  const tName = threadName(state.selected) || 'conversation';
  $('reply-thread-title').textContent = 'Thread in ' + tName;
  $('reply-thread-subtitle').textContent = totalCount === 0
    ? 'Start a focused sub-thread'
    : totalCount + (totalCount === 1 ? ' reply' : ' replies');

  const alsoRow = $('thread-also-channel-row');
  const alsoLbl = $('thread-also-channel-label');
  if (alsoRow && alsoLbl) {
    const inRoom = isRoomId(state.selected);
    alsoRow.classList.toggle('hidden', !inRoom);
    if (inRoom) alsoLbl.textContent = 'Also send to ' + tName;
  }

  body.innerHTML = '';
  if (root) {
    body.appendChild(renderEvent(root));
  }
  const divider = document.createElement('div');
  divider.className = 'reply-thread-divider';
  divider.textContent = totalCount === 0
    ? 'Replies stay tucked under this message'
    : totalCount + (totalCount === 1 ? ' reply' : ' replies');
  body.appendChild(divider);

  for (const r of replies) {
    body.appendChild(renderEvent(r));
  }
  for (const m of pendingReplies) {
    body.appendChild(renderPending(m));
  }
  const now = Date.now();
  const participantIds = new Set();
  if (root && root.agent && !isRoomId(root.agent)) participantIds.add(root.agent);
  for (const r of replies) {
    if (r.agent && !isRoomId(r.agent)) participantIds.add(r.agent);
  }
  for (const [id, until] of state.typing) {
    if (until < now) continue;
    if (!participantIds.has(id) && state.selected !== id) continue;
    const contact = state.contacts.find((c) => c.id === id);
    if (contactNeedsAttention(contact)) continue;
    body.appendChild(typingBubble(contactName(id) || 'contact'));
  }
  body.scrollTop = body.scrollHeight;
}

function sendThreadReply() {
  if (!threadInput || !state.selected || !state.openThreadRootId) return;
  const body = threadInput.value.trim();
  if (!body) return;
  if (outboundTooLong(body)) {
    flashToast('Reply is over 4,000 bytes — shorten it before sending');
    threadInput.focus();
    return;
  }
  const alsoChk = /** @type {HTMLInputElement | null} */ ($('thread-also-channel'));
  const alsoChannel = isRoomId(state.selected) && !!(alsoChk && alsoChk.checked);
  /** @type {PendingMsg} */
  const msg = {
    clientId: crypto.randomUUID(),
    agent: state.selected,
    name: threadName(state.selected) || '?',
    text: body,
    image: null,
    quote: null,
    threadId: state.openThreadRootId,
    alsoChannel,
    ts: new Date().toISOString(),
    mstate: 'sending',
    inflight: false,
  };
  state.pending.push(msg);
  if (!savePending()) {
    state.pending.pop();
    flashToast('Couldn’t save a retry copy — reply kept in composer');
    threadInput.focus();
    return;
  }
  threadInput.value = '';
  autogrowThreadInput();
  hideMentionBar($('thread-mention-bar'));
  renderFeed();
  if (!state.connected) {
    msg.mstate = 'queued';
    savePending();
    renderFeed();
    return;
  }
  deliver(msg);
}

if (threadInput) {
  threadInput.addEventListener('input', () => {
    autogrowThreadInput();
    updateMentionBarFor(threadInput, $('thread-mention-bar'));
  });
  threadInput.addEventListener('click', () => updateMentionBarFor(threadInput, $('thread-mention-bar')));
  threadInput.addEventListener('keyup', () => updateMentionBarFor(threadInput, $('thread-mention-bar')));
  threadInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !coarsePointer) {
      e.preventDefault();
      sendThreadReply();
    }
  });
}
$('thread-reply-send')?.addEventListener('click', sendThreadReply);
$('reply-thread-close')?.addEventListener('click', closeReplyThread);
$('reply-thread-backdrop')?.addEventListener('click', closeReplyThread);

/* ---------- quoting & reactions ----------

   Long-press (or right-click) a reply/peer/mention bubble to raise a small
   anchored sheet: Quote (seeds the composer chip) and a reaction row. The
   daemon carries a quote inline to the agent and echoes reactions back as
   'reaction' events the feed folds into badges. */

// The quoted bubble as it rides on an outbound message (a 'sent' event's
// quote_* fields, or a pending echo's msg.quote): author line + excerpt inset.
/** @param {string} [name] @param {string} [excerpt] @returns {HTMLElement} */
function quoteInset(name, excerpt) {
  const box = document.createElement('div');
  box.className = 'quote-inset';
  const n = document.createElement('span');
  n.className = 'quote-inset-name';
  n.textContent = name || '';
  const t = document.createElement('span');
  t.className = 'quote-inset-text';
  t.textContent = excerpt || '';
  box.appendChild(n);
  box.appendChild(t);
  return box;
}

// The reaction badge row for a target bubble, drawn from the folded map. No-op
// when nothing has reacted to this event id.
/** @param {HTMLElement} bubble @param {number} id */
function appendReactions(bubble, id) {
  const arr = state.reactions.get(id);
  if (!arr || !arr.length) return;
  const row = document.createElement('div');
  row.className = 'reactions';
  for (const emoji of arr) {
    const b = document.createElement('span');
    b.className = 'reaction';
    b.textContent = emoji;
    row.appendChild(b);
  }
  bubble.appendChild(row);
}

/* Gesture detection (feature #31): two gestures on a bubble, two surfaces.
   · LONG-PRESS (500ms hold, no drift) — the SELECT menu: Quote / Copy / Forward.
   · DOUBLE-TAP (two clean taps, same bubble, ≤350ms & ≤40px apart) — reactions.
   The sheet's overlay intercepts the trailing synthetic click either way, so it
   can't close the sheet or fire a link under the finger (the backdrop handler
   ignores clicks in the first 350ms after opening). Desktop mirrors both:
   right-click = menu, double-click = reactions. touch-action: manipulation on
   the bubbles (style.css) suppresses iOS's own double-tap zoom on the feed. */
let lpTimer = null;
let lpStart = null;
let actionOpenedAt = 0;
/** @type {{id:number, t:number, x:number, y:number} | null} */
let lastTap = null;   // the previous clean tap — the double-tap detector's memory

/** @typedef {{id:number, agentId?:string, name:string, type?:string, text:string, threadId?:number}} BubbleMeta */
/** @param {HTMLElement} el @param {BubbleMeta} meta */
function attachBubbleActions(el, meta) {
  el.addEventListener('touchstart', (e) => {
    if (state.selecting) return;   // #34: selection mode owns every tap
    const t = e.touches && e.touches[0];
    if (!t) return;
    lpStart = { x: t.clientX, y: t.clientY };
    // Freeze the press point for the sheet: it opens AT the finger, never at the
    // bubble's box — a tall bubble's top edge can sit a screenful above the
    // touch, which is how the menu used to fly to the top of the screen.
    const at = { x: t.clientX, y: t.clientY };
    clearTimeout(lpTimer);
    lpTimer = setTimeout(() => {
      lpStart = null;
      lastTap = null;   // the hold consumed this touch — it is not tap #1
      openActionSheet(meta, at, 'menu');
    }, 500);
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!lpStart) return;
    const t = e.touches && e.touches[0];
    if (t && Math.hypot(t.clientX - lpStart.x, t.clientY - lpStart.y) > 10) {
      clearTimeout(lpTimer); lpStart = null; lastTap = null;  // a scroll is neither press nor tap
    }
  }, { passive: true });
  el.addEventListener('touchend', () => {
    clearTimeout(lpTimer);
    if (state.selecting) { lpStart = null; lastTap = null; return; }   // #34
    if (!lpStart) return;             // long-press already fired, or drift cancelled
    const at = { x: lpStart.x, y: lpStart.y };
    lpStart = null;
    // A clean short tap. Second one on the SAME bubble completes a double-tap →
    // the reaction sheet. (Single taps keep doing what they always did: nothing.)
    const now = { id: meta.id, t: Date.now(), x: at.x, y: at.y };
    if (lastTap && lastTap.id === meta.id && isDoubleTap(lastTap, now)) {
      lastTap = null;
      if (meta.type === 'sent') return;
      openActionSheet(meta, at, 'react', true);
      return;
    }
    lastTap = now;
  }, { passive: true });
  el.addEventListener('touchcancel', () => {
    clearTimeout(lpTimer);
    lpStart = null;
    lastTap = null;
  }, { passive: true });
  // Desktop mirrors: right-click = select menu, double-click = reactions.
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (state.selecting) return;   // #34
    openActionSheet(meta, { x: e.clientX, y: e.clientY }, 'menu');
  });
  el.addEventListener('dblclick', (e) => {
    if (state.selecting || meta.type === 'sent') return;   // #34
    openActionSheet(meta, { x: e.clientX, y: e.clientY }, 'react');
  });
}

/* The one popover, two modes. 'react' (double-tap): the reaction row alone.
   'menu' (long-press): the select actions — Quote / Copy / Forward — and no
   reactions. Only the visible half is built, so neither mode pays for (or
   leaks listeners into) the other.

   ghostGuard (touch double-tap only): the sheet opens ON the second touchend,
   directly under the finger, and iOS dispatches the tap's synthetic click
   immediately after — hit-testing it into the sheet. The backdrop has always
   guarded ITSELF against that click (the 350ms actionOpenedAt window below);
   with buttons now under the finger, every button wears the same armor, or a
   double-tap would instantly fire whichever reaction it landed on. Desktop
   paths (contextmenu/dblclick) dispatch no trailing click and skip the guard,
   so a mouse user's immediate click still lands. */
/** @type {number | null} */
let actionReturnThreadRootId = null;

/** @param {BubbleMeta} meta @param {{x:number, y:number}} at @param {'menu'|'react'} mode @param {boolean} [ghostGuard] */
function openActionSheet(meta, at, mode, ghostGuard) {
  const inThreadDrawer = state.openThreadRootId != null &&
    !$('reply-thread-sheet')?.classList.contains('hidden');
  actionReturnThreadRootId = inThreadDrawer ? state.openThreadRootId : null;

  /** @param {() => void} fn @returns {() => void} */
  const armed = (fn) => ghostGuard
    ? () => { if (Date.now() - actionOpenedAt < 350) return; fn(); }
    : fn;
  const reactions = $('action-reactions');
  reactions.innerHTML = '';
  const menuMode = mode === 'menu';
  $('action-quote').classList.toggle('hidden', !menuMode);
  $('action-thread')?.classList.toggle('hidden', !menuMode || inThreadDrawer);
  $('action-copy').classList.toggle('hidden', !menuMode);
  $('action-forward').classList.toggle('hidden', !menuMode);
  $('action-select').classList.toggle('hidden', !menuMode);
  if (menuMode) {
    $('action-quote').onclick = armed(() => {
      actionReturnThreadRootId = null;
      state.openThreadRootId = null;
      setQuote(meta);
      closeActionSheet();
    });
    if ($('action-thread')) {
      $('action-thread').onclick = armed(() => {
        actionReturnThreadRootId = null;
        closeActionSheet();
        openReplyThread(meta.threadId || meta.id);
      });
    }
    $('action-copy').onclick = armed(() => { copyBubbleText(meta.text); closeActionSheet(); });
    $('action-forward').onclick = armed(() => {
      actionReturnThreadRootId = null;
      state.openThreadRootId = null;
      closeActionSheet();
      openForwardSheet(meta);
    });
    $('action-select').onclick = armed(() => {
      actionReturnThreadRootId = null;
      state.openThreadRootId = null;
      closeActionSheet();
      enterSelectMode(meta.id);
    });
  } else {
    const mine = state.myReactions.get(meta.id);
    // The quick row: the 6 whitelisted taps (unchanged behaviour), wrapped so the
    // emoji picker below can swap the whole row out with one class toggle.
    const quick = document.createElement('div');
    quick.className = 'reaction-quick';
    for (const emoji of REACTIONS) {
      const already = !!(mine && mine.has(emoji));
      const b = document.createElement('button');
      b.className = 'action-reaction' + (already ? ' reacted' : '');
      b.textContent = emoji;
      if (already) {
        b.disabled = true;   // already reacted this session — pressed and inert
      } else {
        b.onclick = armed(() => { react(state.selected, meta.id, emoji); closeActionSheet(); });
      }
      quick.appendChild(b);
    }
    reactions.appendChild(quick);
    // ── BUG 2 (react with ANY emoji) ──────────────────────────────────────────
    // …plus a "+" that hands off to the phone's NATIVE emoji keyboard, so the
    // user isn't limited to the 6. The pick flows through the SAME react() path.
    addEmojiPicker(reactions, quick, meta, armed);
    // ── end BUG 2 ─────────────────────────────────────────────────────────────
  }
  actionOpenedAt = Date.now();
  positionActionMenu(at);
  requestAnimationFrame(() => {
    const first = /** @type {HTMLElement | null} */ (
      $('action-menu').querySelector('button:not(.hidden):not(:disabled)'));
    if (first) first.focus();
  });
}

/* ---------- select-menu actions: copy & forward (feature #31) ---------- */

/* Copy the pressed bubble's text. navigator.clipboard needs a secure context
   and can still reject inside some gesture timings; the execCommand path is the
   time-tested fallback and works from any user gesture. Either way the toast
   answers the tap — silence here would read as a broken button. */
/** @param {string} text */
async function copyBubbleText(text) {
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch { /* fall through to execCommand */ }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  flashToast(ok ? 'Copied' : 'Couldn’t copy');
}

/* The forward picker: every room and contact except the thread we're in.
   Tapping a row sends "↪ from <author>: <text>" to that agent through the SAME
   pending/deliver pipeline as a typed message — durable outbox, offline
   queueing, retry, and a normal echo in the receiving thread, all for free. */
/** @param {BubbleMeta} meta */
function openForwardSheet(meta) {
  const list = $('forward-list');
  list.innerHTML = '';
  /** @type {Array<Room | Contact>} */
  // Exclude the thread we're standing in — room OR contact: forwarding a #crew
  // bubble back into #crew would re-post it to the whole crew (review F2).
  const targets = [...state.rooms, ...state.contacts].filter((t) => t.id !== state.selected);
  for (const t of targets) {
    const row = document.createElement('button');
    row.className = 'forward-row';
    const name = document.createElement('span');
    name.className = 'forward-row-name';
    name.textContent = t.name;
    row.appendChild(name);
    if (!isRoomId(t.id) && /** @type {Contact} */ (t).status !== 'live') {
      const off = document.createElement('span');
      off.className = 'forward-row-note';
      off.textContent = 'offline — will queue';
      row.appendChild(off);
    }
    row.onclick = () => {
      const result = forwardTo(t.id, meta);
      closeForwardSheet();
      flashToast(result === 'accepted' ? 'Forwarded to ' + t.name
        : result === 'too-long' ? 'Forward is over 4,000 bytes — shorten the original first'
        : 'Couldn’t save the forward — it was not sent');
    };
    list.appendChild(row);
  }
  openModal($('forward-sheet'), list.querySelector('button') || $('forward-close'));
}

function closeForwardSheet() {
  closeModal($('forward-sheet'));
}

/** @param {string} targetId @param {BubbleMeta} meta @returns {'accepted'|'too-long'|null} */
function forwardTo(targetId, meta) {
  const text = forwardText(meta.name, meta.text);
  if (outboundTooLong(text)) return 'too-long';
  /** @type {PendingMsg} */
  const msg = {
    clientId: crypto.randomUUID(),
    agent: targetId,
    name: threadName(targetId) || '?',
    text,
    image: null,
    quote: null,
    ts: new Date().toISOString(),
    mstate: 'sending',
    inflight: false,
  };
  state.pending.push(msg);
  const durable = savePending();
  if (!durable) {
    state.pending.pop();
    return null;
  }
  renderList();          // the target's row preview shows the forward immediately
  if (!state.connected) {
    msg.mstate = 'queued';
    savePending();
    return 'accepted';
  }
  deliver(msg);
  return 'accepted';
}

let termGeneration = 0;

function closeTermSheet() {
  termGeneration++;
  closeModal($('term-sheet'));
}

async function loadTermScreen(agentId, gen) {
  const out = $('term-output');
  const refresh = /** @type {HTMLButtonElement} */ ($('term-refresh'));
  if (!out || !refresh) return;
  refresh.disabled = true;
  try {
    const res = await boundedJSON('/api/screen?agent=' + encodeURIComponent(agentId));
    if (gen !== termGeneration || $('term-sheet').classList.contains('hidden')) return;
    const data = res && res.response && res.response.ok ? res.data : null;
    if (!data || typeof data.screen !== 'string') {
      out.textContent = 'Couldn’t load terminal snapshot.';
      return;
    }
    const label = [data.name || threadName(agentId) || 'Terminal', data.provider].filter(Boolean).join(' · ');
    $('term-title').textContent = label;
    out.textContent = data.screen.trim() ? data.screen : '(no terminal output captured yet)';
    out.scrollTop = out.scrollHeight;
  } finally {
    if (gen === termGeneration) refresh.disabled = false;
  }
}

function openTermSheet() {
  if (!state.selected || isRoomId(state.selected)) return;
  const agentId = state.selected;
  const c = state.contacts.find((x) => x.id === agentId);
  const label = [(c && c.name) || 'Terminal', c && c.provider].filter(Boolean).join(' · ');
  $('term-title').textContent = label;
  $('term-output').textContent = 'Loading terminal…';
  const gen = ++termGeneration;
  openModal($('term-sheet'), $('term-refresh') || $('term-close'));
  void loadTermScreen(agentId, gen);
}

$('term-btn').addEventListener('click', openTermSheet);
$('term-refresh').addEventListener('click', () => {
  if (!state.selected || isRoomId(state.selected)) return;
  const gen = ++termGeneration;
  void loadTermScreen(state.selected, gen);
});
$('term-close').addEventListener('click', closeTermSheet);
$('term-backdrop').addEventListener('click', closeTermSheet);

$('forward-close').addEventListener('click', closeForwardSheet);
$('forward-backdrop').addEventListener('click', closeForwardSheet);

/* ---------- selection mode & PNG export (feature #34) ---------- */

/* Selection mode: taps toggle bubbles onto the export list; every other bubble
   gesture (double-tap react, long-press menu) sleeps until the mode exits, so
   picking messages can never accidentally raise a sheet. The mode is
   per-thread by construction — entering is only reachable from a bubble's
   select menu, and leaving the thread exits it. */
/** @param {number} [seedId] the long-pressed bubble starts selected */
function enterSelectMode(seedId) {
  state.selecting = true;
  state.selectedIds = new Set(seedId != null ? [seedId] : []);
  document.documentElement.classList.add('selecting');
  renderSelectBar();
  renderFeed();
  if (seedId != null) requestAnimationFrame(() => focusSelectedMessage(seedId));
}

function exitSelectMode() {
  if (!state.selecting) return;
  state.selecting = false;
  state.selectedIds = new Set();
  document.documentElement.classList.remove('selecting');
  renderSelectBar();
  renderFeed();
}

/** @param {number} id @param {boolean} [restoreFocus] */
function toggleSelect(id, restoreFocus) {
  if (state.selectedIds.has(id)) state.selectedIds.delete(id);
  else state.selectedIds.add(id);
  renderSelectBar();
  renderFeed();
  if (restoreFocus) requestAnimationFrame(() => focusSelectedMessage(id));
}

/** @param {number} id */
function focusSelectedMessage(id) {
  const replacement = /** @type {HTMLElement | null} */ (
    document.querySelector('[data-message-id="' + id + '"]'));
  if (replacement) replacement.focus();
}

function renderSelectBar() {
  $('select-bar').classList.toggle('hidden', !state.selecting);
  if (!state.selecting) return;
  const n = state.selectedIds.size;
  $('select-count').textContent = n + ' selected';
  /** @type {HTMLButtonElement} */ ($('select-export')).disabled = n === 0;
}

/* attachSelect rides on EVERY message bubble (sent included — they carry no
   other gestures). A click toggles only while the mode is on; the checkmark
   ring is applied at render time from state.selectedIds, so it survives the
   full feed re-render each toggle causes. */
/** @param {HTMLElement} el @param {number} id */
function attachSelect(el, id) {
  el.dataset.messageId = String(id);
  if (state.selecting) {
    const checked = state.selectedIds.has(id);
    if (checked) el.classList.add('sel-on');
    el.setAttribute('role', 'checkbox');
    el.setAttribute('aria-checked', checked ? 'true' : 'false');
    el.tabIndex = 0;
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      toggleSelect(id, true);
    });
  }
  el.addEventListener('click', (e) => {
    if (!state.selecting) return;
    // Bubbles carry live <a> links; while selecting, a tap on one must toggle
    // the message — not eject the user into Safari (review M1). Cancelling the
    // bubbled click also cancels the anchor's activation.
    e.preventDefault();
    toggleSelect(id);
  });
}

$('select-cancel').addEventListener('click', exitSelectMode);
let exporting = false;   // review L4: a double-tap must not run two exports
$('select-export').addEventListener('click', async () => {
  if (exporting) return;
  exporting = true;
  try {
    const left = await exportSelectionPNG(flashToast);
    if (left) exitSelectMode();   // a dismissed share sheet keeps the selection
  } finally {
    exporting = false;
  }
});

/* A quiet self-dismissing toast (reuses the context-gauge's .ctx-toast look —
   same quiet register, its own element so the modules stay uncoupled). */
let toastTimer = null;
/** @param {string} text */
export function flashToast(text) {
  let el = document.getElementById('app-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'app-toast';
    el.className = 'ctx-toast hidden';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 1600);
}

/* ── BUG 2 helper: the "react with any emoji" affordance ─────────────────────
   Appends a "+" button and a hidden capture input to the reaction row. Tapping
   "+" hides the 6-tap quick row, reveals the input, and focuses it — on iOS that
   pops the keyboard; the user switches to emoji (🌐 key) and taps one. The FIRST
   emoji entered is captured (grapheme-aware — a ZWJ sequence, flag, or skin-tone
   modifier stays whole) and sent through react() exactly like a quick tap, then
   the sheet closes. No CDN, no emoji data, no build step: the phone's own
   keyboard IS the picker (strict CSP-friendly). The whole thing lives inside
   #action-reactions, which openActionSheet clears on every open, so it never
   stacks or leaks a stale listener across opens.
   NOTE for Vint: end-to-end this needs the daemon's reactionEmoji whitelist
   (httpapi.go) opened up — today anything outside the 6 returns 400 "bad-emoji"
   and react() rolls the optimistic badge back. The PWA side is ready; the
   companion daemon change is out of this agent's file scope. */
/** @param {HTMLElement} reactions @param {HTMLElement} quick @param {BubbleMeta} meta @param {(fn: () => void) => () => void} armed */
function addEmojiPicker(reactions, quick, meta, armed) {
  const more = document.createElement('button');
  more.className = 'action-reaction action-reaction-more';
  more.textContent = '+';
  more.setAttribute('aria-label', 'React with any emoji');
  quick.appendChild(more);

  const picker = document.createElement('input');
  picker.id = 'action-emoji-input';
  picker.className = 'action-emoji-input hidden';
  picker.type = 'text';
  picker.autocomplete = 'off';
  picker.setAttribute('autocapitalize', 'none');
  picker.setAttribute('aria-label', 'Type or pick any emoji');
  picker.placeholder = 'Pick any emoji…';
  reactions.appendChild(picker);

  more.onclick = armed(() => {
    quick.classList.add('hidden');        // hand the row over to the picker
    picker.classList.remove('hidden');
    // Focus reveals the OS keyboard. The popover may end up behind the keyboard,
    // but that's immaterial: we capture the first emoji and close immediately, so
    // the user interacts with the keyboard, never the input itself.
    picker.focus();
  });

  let fired = false;   // one reaction per open — guard against a double 'input'
  picker.addEventListener('input', (e) => {
    if (/** @type {InputEvent} */ (e).isComposing || fired) return;   // ignore mid-IME-composition frames
    const emoji = firstEmoji(picker.value);
    if (!emoji) return;                    // nothing pickable yet (empty / letters)
    fired = true;
    react(state.selected, meta.id, emoji); // SAME path the 6 quick taps use
    picker.blur();                         // dismiss the keyboard
    closeActionSheet();
  });
}

/* The first WHOLE emoji in a string, grapheme-aware. Intl.Segmenter keeps a ZWJ
   sequence (👨‍👩‍👧), a flag (🇺🇸), a skin-tone modifier (👍🏽) or a
   variation-selector emoji (❤️) intact as one user-perceived character. Skips any
   leading non-emoji (a stray letter the keyboard was still on) and returns '' when
   there is no emoji yet — so the picker only fires on a real pick, and a
   multi-emoji paste yields just the first (the "take the first emoji" guard). */
/** @param {string} str @returns {string} */
function firstEmoji(str) {
  const s = str || '';
  /** @param {string} g */
  const isEmoji = (g) => /(\p{Extended_Pictographic}|\p{Regional_Indicator})/u.test(g);
  // Intl.Segmenter is es2022; the lib is es2020, so reach it via an inert cast
  // (a comment) rather than bumping the shared tsconfig lib.
  if (typeof Intl !== 'undefined' && /** @type {any} */ (Intl).Segmenter) {
    for (const { segment } of new (/** @type {any} */ (Intl).Segmenter)(undefined, { granularity: 'grapheme' }).segment(s)) {
      if (isEmoji(segment)) return segment;
    }
    return '';
  }
  // Fallback (no Segmenter): first pictographic/flag code point, greedily
  // extended over trailing joiners / variation selectors / skin tones / flags.
  const cps = Array.from(s);
  for (let i = 0; i < cps.length; i++) {
    if (!isEmoji(cps[i])) continue;
    // Extend the base emoji over trailing joiners / variation selectors /
    // skin-tone modifiers / regional-indicator (flag) halves — numeric
    // code-point checks, so no invisible literals live in the source.
    let g = cps[i];
    const cont = (ch) => {
      const cp = ch.codePointAt(0);
      return cp === 0x200D || cp === 0xFE0F ||        // ZWJ, VS16
             (cp >= 0x1F3FB && cp <= 0x1F3FF) ||       // skin-tone modifiers
             (cp >= 0x1F1E6 && cp <= 0x1F1FF);         // regional indicators
    };
    for (let j = i + 1; j < cps.length && cont(cps[j]); j++) g += cps[j];
    return g;
  }
  return '';
}

function closeActionSheet() {
  const restoreRootId = actionReturnThreadRootId;
  actionReturnThreadRootId = null;
  closeModal($('action-sheet'));
  if (restoreRootId != null) {
    openReplyThread(restoreRootId);
  }
}

// Raise the menu AT the press point (touch or cursor), in viewport coordinates.
// position:fixed makes {x,y} a viewport anchor — immune to the feed's scroll
// offset and any positioned ancestor (the old code anchored to the bubble's
// box, so a tall bubble threw the menu to the top of the screen). Reveal to
// measure, clamp 8px inside every edge, and flip ABOVE the finger when placing
// below it would spill past the bottom. CSSOM writes, allowed by the CSP.
/** @param {{x:number, y:number}} at */
function positionActionMenu(at) {
  const menu = $('action-menu');
  menu.style.visibility = 'hidden';        // reveal to measure, place, then show
  openModal($('action-sheet'));
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const vv = window.visualViewport;
  const viewportLeft = vv ? Math.max(0, vv.offsetLeft) : 0;
  const viewportTop = vv ? Math.max(0, vv.offsetTop) : 0;
  const viewportRight = viewportLeft + (vv ? vv.width : window.innerWidth);
  const viewportBottom = viewportTop + (vv ? vv.height : window.innerHeight);
  const safeStyle = getComputedStyle($('action-sheet'));
  const safe = (name) => Math.max(0, parseFloat(safeStyle.getPropertyValue(name)) || 0);
  const minLeft = viewportLeft + safe('padding-left') + 8;
  const minTop = viewportTop + safe('padding-top') + 8;
  const maxRight = viewportRight - safe('padding-right') - 8;
  const maxBottom = viewportBottom - safe('padding-bottom') - 8;
  let top = at.y;
  if (top + mh > maxBottom) top = at.y - mh;   // would spill below → flip above the finger
  top = Math.max(minTop, Math.min(top, maxBottom - mh));
  const left = Math.max(minLeft, Math.min(at.x, maxRight - mw));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  menu.style.visibility = 'visible';
}

// Tap outside the menu (or Esc) dismisses; the 350ms guard swallows the
// synthetic click that follows the long-press so the sheet doesn't self-close.
$('action-sheet').addEventListener('click', (e) => {
  if (e.target !== $('action-sheet')) return;
  if (Date.now() - actionOpenedAt < 350) return;
  closeActionSheet();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('action-sheet').classList.contains('hidden')) {
      closeActionSheet();
      return;
    }
    closeForwardSheet();
    closeTermSheet();
    closeReplyThread();
    closeProjectChannelSheet();
  }
});

/* Send an emoji reaction. The badge itself arrives via the daemon's echoed
   'reaction' event over SSE; myReactions only tracks this session's taps for the
   pressed/disabled state, so it rolls back if the POST doesn't land. */
/** @param {string | null} agent @param {number} eventId @param {string} emoji */
async function react(agent, eventId, emoji) {
  if (!agent) return;
  const set = state.myReactions.get(eventId) || new Set();
  if (set.has(emoji)) return;
  set.add(emoji);
  state.myReactions.set(eventId, set);
  const res = await api('/api/react', { agent, event_id: eventId, emoji });
  if (!res || !res.ok) {
    set.delete(emoji);
    if (!set.size) state.myReactions.delete(eventId);
  }
}

/* ---------- quote chip ---------- */

// First 80 chars of a bubble, flattened to one line (plainPreview strips
// thinking/markdown noise); the daemon re-clamps to 80 runes authoritatively.
/** @param {string} [text] @returns {string} */
function quoteExcerptText(text) {
  const clean = plainPreview(text) || (text || '').replace(/\s+/g, ' ').trim();
  return clean.slice(0, 80);
}

/** @param {BubbleMeta} meta */
function setQuote(meta) {
  state.quote = { name: meta.name, excerpt: quoteExcerptText(meta.text) };
  renderQuoteChip();
  // ── BUG 1 (quote focus-steal) ───────────────────────────────────────────────
  // Deliberately do NOT focus the composer here. On mobile, focusing the
  // textarea the instant "Quote" is tapped pops the on-screen keyboard up over
  // the screen — jarring and unwanted (iPhone daily-driver field report). The
  // quote is now fully armed anyway: the chip is up (renderQuoteChip above) and
  // state.quote rides on the next reply (see sendMessage/deliver). The user taps
  // the box themselves when ready to type. Was: input.focus();
  // ── end BUG 1 ────────────────────────────────────────────────────────────────
}

function renderQuoteChip() {
  const chip = $('quote-chip');
  if (!state.quote) { chip.classList.add('hidden'); return; }
  $('quote-chip-name').textContent = state.quote.name || '';
  $('quote-chip-text').textContent = state.quote.excerpt || '';
  chip.classList.remove('hidden');
}

$('quote-chip-remove').addEventListener('click', () => { state.quote = null; renderQuoteChip(); });

/* ---------- actions ---------- */

/* Every POST is bounded by a 10s timeout: a hung request aborts and returns
   null (a failed send, retryable). Returns the Response otherwise so callers
   can read res.ok / res.status. */
/** @param {string} path @param {any} payload @returns {Promise<Response | null>} */
export async function api(path, payload) {   // exported: context-gauge.js POSTs /api/compact through it
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    return await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
  } catch (e) {
    return null;   // network error or timeout
  } finally {
    clearTimeout(timer);
  }
}

/* Send (or re-send) one pending message. Idempotent by client_id, so a
   retry that the server already saw comes back 200 duplicate — still ok. */
/** @param {PendingMsg} msg */
async function deliver(msg) {
  if (msg.inflight) return;
  if (!navigator.onLine) {
    msg.mstate = 'queued'; savePending(); renderFeed(); return;
  }
  msg.inflight = true;
  msg.mstate = 'sending';
  savePending();
  renderFeed();
  /** @type {{agent:string, text:string, client_id:string, image?:string, quote?:Quote, thread_id?:number, also_channel?:boolean}} */
  const payload = { agent: msg.agent, text: msg.text, client_id: msg.clientId };
  if (msg.image) payload.image = msg.image;
  // Quote & thread fields ride on /api/send only (the upload path ignores them).
  if (msg.quote && !msg.image) payload.quote = msg.quote;
  if (msg.threadId && !msg.image) payload.thread_id = msg.threadId;
  if (msg.alsoChannel && !msg.image) payload.also_channel = true;
  const res = await api(msg.image ? '/api/upload' : '/api/send', payload);
  msg.inflight = false;
  if (res && res.ok) {
    msg.mstate = 'sent';            // 2xx (incl. duplicate) — server has it
    setConnected(true);
  } else if (res && res.status === 409) {
    msg.mstate = 'queued';          // contact has no live session right now
  } else {
    msg.mstate = 'failed';          // timeout / network / 5xx / 400
    if (!res) setConnected(false);
  }
  savePending();
  renderFeed();
}

/* Retry every undelivered outbox message. Called on reconnect, on returning
   to the foreground, and when an offline contact comes back to life. */
function flushOutbox() {
  if (!navigator.onLine) return;
  for (const msg of state.pending) {
    if (msg.inflight) continue;
    if (msg.mstate !== 'sent') deliver(msg);
  }
}

/* The server broadcasts its own "sent" event for each accepted message;
   drop the matching local echo so the thread shows one bubble, not two.
   Match on the server-echoed client_id first — text-matching can splice out
   the wrong queued message when two share the same text ("yes"/"go"). Fall
   back to text only when no client_id is present (older server / no match).
   Uploads arrive with a " 📷 photo" suffix the echo doesn't have. */
/** @param {string} agent @param {string} [text] @param {string} [clientId] */
function dropPendingEcho(agent, text, clientId) {
  let i = -1;
  if (clientId) {
    // The server named the exact message; if its echo is already gone there
    // is nothing to drop. Falling through to text here used to splice out a
    // DIFFERENT queued message that happened to share the text ("yes"/"go").
    i = state.pending.findIndex((m) => m.clientId === clientId);
  } else {
    const bare = (text || '').replace(/\s*📷 photo$/, '').trim();
    i = state.pending.findIndex((m) =>
      m.agent === agent && (m.text === (text || '') || m.text.trim() === bare));
  }
  if (i !== -1) { state.pending.splice(i, 1); savePending(); }
}

/** @returns {boolean} */
function savePending() {
  try {
    localStorage.setItem('outbox', JSON.stringify(
      state.pending.filter((m) => m.mstate !== 'sent').map((m) => ({
        clientId: m.clientId, agent: m.agent, name: m.name, text: m.text,
        image: m.image || null, quote: m.quote || null,
        threadId: m.threadId || 0, alsoChannel: !!m.alsoChannel,
        ts: m.ts, mstate: m.mstate,
      }))));
    return true;
  } catch (e) {
    return false;
  }
}

function loadPending() {
  const saved = readStoredJSON('outbox', [], Array.isArray).filter((m) =>
    m && typeof m === 'object' && typeof m.clientId === 'string' &&
    typeof m.agent === 'string' && typeof m.text === 'string');
  state.pending = saved.map((m) => ({
    ...m,
    inflight: false,
    mstate: m.mstate === 'sending' ? 'queued' : m.mstate,
  }));
}

/** @param {string} agent @param {string} key @param {boolean} [learn] */
async function approve(agent, key, learn) {
  const payload = learn ? { agent, key, learn: true } : { agent, key };
  const res = await api('/api/approve', payload);
  if (res && res.ok) {
    const data = await res.json().catch(() => null);
    if (data && data.learned_rule && (data.learned_rule.label || data.learned_rule.pattern)) {
      if (data.learned_rule.id && state.revokedRuleIds) {
        state.revokedRuleIds.delete(data.learned_rule.id);
      }
      const pat = data.learned_rule.label || data.learned_rule.pattern;
      const proj = data.learned_rule.project_name || 'this project';
      flashToast('⚡ Auto-approving “' + pat + '” in ' + proj);
    }
  }
}

/* ---------- notifications (best-effort; no-op where unsupported) ----------
   Peeled into ./notifications.js (imported at the top of this file): the
   enable-push button + tap flow, permission request, Web Push subscribe, the
   VAPID-key decode, the hidden-tab page notification, and
   clearDeliveredNotifications. The spine calls updatePushButton /
   requestNotifyPermission / maybeNotify / clearDeliveredNotifications, imported
   back at the top. */

init();
