// @ts-check
/* Mobile Magnus — read-only Phase 1 *magnus* roster, hamburger navigation
   drawer, agent detail sheet, and on-demand review findings reader.
   Consumes the locked Bridge Magnus contract (schema_version 1):
     - GET /api/magnus
     - GET /api/magnus/reviews/:id?round=N
     - SSE named event 'magnus' (op: 'replace' | 'unavailable') */

'use strict';

import {
  $, state, openModal, closeModal, boundedJSON,
  navigateToThread, navigateToList, navigateToMagnus, isValidTarget,
  updateThreadHeader, flashToast,
} from './app.js';
import { structuredMarkdown } from './textformat.js';
import { canCompactContact, isCompacting, openCompactConfirm } from './context-gauge.js';

const SCHEMA_VERSION = 1;
const MAX_AGENT_NAME_CHARS = 64;
const SAFE_AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const MAX_INITIAL_TASK_BYTES = 8192;
const INTENT_TIMEOUT_MS = 10000;
const STORAGE_INFLIGHT_INTENT = 'magnusInflightIntent';
const STORAGE_PENDING_INTENTS = 'magnusPendingIntents';

/** @typedef {'all' | 'active' | 'stopped' | 'archived' | 'reviews'} MagnusFilter */
/** @typedef {'claude' | 'codex' | 'agy'} MagnusProvider */
/** @typedef {{ schema_version: number, client_id: string, action: MagnusIntentAction, args: Record<string, any> }} StoredOutboundIntent */

/** @returns {StoredOutboundIntent | null} */
function loadStoredInflightIntent() {
  try {
    const raw = localStorage.getItem(STORAGE_INFLIGHT_INTENT);
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || v.schema_version !== SCHEMA_VERSION ||
        typeof v.client_id !== 'string' || !v.client_id ||
        typeof v.action !== 'string' || !v.action ||
        !v.args || typeof v.args !== 'object' || Array.isArray(v.args)) {
      localStorage.removeItem(STORAGE_INFLIGHT_INTENT);
      return null;
    }
    return v;
  } catch (_) {
    try { localStorage.removeItem(STORAGE_INFLIGHT_INTENT); } catch (_) { /* unavailable */ }
    return null;
  }
}

/** @param {StoredOutboundIntent | null} payload @returns {boolean} */
function saveStoredInflightIntent(payload) {
  try {
    if (!payload) localStorage.removeItem(STORAGE_INFLIGHT_INTENT);
    else localStorage.setItem(STORAGE_INFLIGHT_INTENT, JSON.stringify(payload));
    return true;
  } catch (_) {
    return false;
  }
}

/** @returns {Map<string, MagnusIntentReceipt>} */
function loadStoredPendingIntents() {
  /** @type {Map<string, MagnusIntentReceipt>} */
  const map = new Map();
  try {
    const raw = localStorage.getItem(STORAGE_PENDING_INTENTS);
    if (!raw) return map;
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) {
      localStorage.removeItem(STORAGE_PENDING_INTENTS);
      return map;
    }
    for (const item of arr) {
      const r = normalizeReceipt(item);
      if (r && !isTerminalIntentStatus(r.status)) map.set(r.intent_id, r);
    }
  } catch (_) {
    try { localStorage.removeItem(STORAGE_PENDING_INTENTS); } catch (_) { /* unavailable */ }
  }
  return map;
}

/** @param {Map<string, MagnusIntentReceipt>} map */
function saveStoredPendingIntents(map) {
  try {
    const list = Array.from(map.values()).filter((r) => !isTerminalIntentStatus(r.status));
    if (!list.length) localStorage.removeItem(STORAGE_PENDING_INTENTS);
    else localStorage.setItem(STORAGE_PENDING_INTENTS, JSON.stringify(list));
  } catch (_) { /* unavailable */ }
}

const initialInflight = loadStoredInflightIntent();
const initialPending = loadStoredPendingIntents();
const initialActiveReceipt = initialPending.size
  ? Array.from(initialPending.values())[initialPending.size - 1]
  : null;

const magnus = {
  loaded: false,
  loading: false,
  fetchError: false,
  /** @type {string | null} */
  epoch: null,
  seq: -1,
  /** @type {MagnusSnapshot} */
  snapshot: emptySnapshot('no-snapshot'),
  /** @type {MagnusFilter} */
  filter: 'all',
  query: '',
  /** @type {string | null} */
  projectFilter: null,
  archivedExpanded: false,
  reposExpanded: false,
  reviewReqGen: 0,
  /** @type {string | null} */
  openReviewId: null,
  /** @type {MagnusProvider} */
  createProvider: 'claude',
  /** @type {Record<string, string>} */
  createModelByProvider: Object.create(null),
  createSubmitting: false,
  dndSubmitting: false,
  recoveringInflight: false,
  /** @type {StoredOutboundIntent | null} */
  inflightIntent: initialInflight,
  /** @type {MagnusIntentReceipt | null} */
  activeIntent: initialActiveReceipt,
  /** @type {string | null} */
  intentErrorText: null,
  /** @type {Map<string, MagnusIntentReceipt>} */
  pendingIntents: initialPending,
};

/** @param {MagnusUnavailableReason | null} reason @returns {MagnusSnapshot} */
function emptySnapshot(reason) {
  return {
    schema_version: SCHEMA_VERSION,
    available: false,
    reason,
    source_epoch: null,
    seq: 0,
    generated_at: null,
    lease_age_s: null,
    dnd: false,
    attention_count: 0,
    agents: [],
    reviews: [],
    projects: [],
    models: {},
  };
}

/** @param {any} raw @returns {Record<string, MagnusModelOption[]>} */
function normalizeModels(raw) {
  /** @type {Record<string, MagnusModelOption[]>} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const prov of ['claude', 'codex', 'agy']) {
    const arr = raw[prov];
    if (!Array.isArray(arr)) continue;
    out[prov] = arr
      .filter((m) => m && typeof m === 'object' && typeof m.id === 'string' && m.id)
      .map((m) => ({
        id: m.id,
        label: typeof m.label === 'string' && m.label ? m.label : m.id,
        default: !!m.default,
      }));
  }
  return out;
}

/** @param {any} raw @returns {MagnusSnapshot} */
function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return emptySnapshot('no-snapshot');
  if (raw.schema_version !== SCHEMA_VERSION) return emptySnapshot('schema-mismatch');
  if (!raw.available) {
    return {
      schema_version: SCHEMA_VERSION,
      available: false,
      reason: raw.reason || 'no-magnus-lease',
      source_epoch: typeof raw.source_epoch === 'string' ? raw.source_epoch : null,
      seq: Number.isFinite(raw.seq) ? raw.seq : 0,
      generated_at: typeof raw.generated_at === 'string' ? raw.generated_at : null,
      lease_age_s: Number.isFinite(raw.lease_age_s) ? raw.lease_age_s : null,
      dnd: false,
      attention_count: 0,
      agents: [],
      reviews: [],
      projects: [],
      models: {},
    };
  }
  return {
    schema_version: SCHEMA_VERSION,
    available: true,
    reason: null,
    source_epoch: typeof raw.source_epoch === 'string' ? raw.source_epoch : null,
    seq: Number.isFinite(raw.seq) ? raw.seq : 0,
    generated_at: typeof raw.generated_at === 'string' ? raw.generated_at : null,
    lease_age_s: Number.isFinite(raw.lease_age_s) ? raw.lease_age_s : null,
    dnd: !!raw.dnd,
    attention_count: Number.isFinite(raw.attention_count) ? raw.attention_count : 0,
    agents: Array.isArray(raw.agents) ? raw.agents : [],
    reviews: Array.isArray(raw.reviews) ? raw.reviews : [],
    projects: Array.isArray(raw.projects) ? raw.projects : [],
    models: normalizeModels(raw.models),
  };
}

/**
 * Apply a snapshot honoring epoch/seq monotonicity.
 * - New source_epoch resets seq tracking.
 * - Same source_epoch requires strictly increasing seq for available snapshots.
 * - Unavailable snapshots clear the roster immediately (never show stale agents).
 * @param {any} raw
 * @returns {boolean} true if accepted
 */
function applySnapshot(raw) {
  const snap = normalizeSnapshot(raw);
  if (snap.reason === 'schema-mismatch') {
    magnus.epoch = null;
    magnus.seq = -1;
    magnus.snapshot = snap;
    magnus.loaded = true;
    magnus.fetchError = false;
    renderMagnus();
    return true;
  }

  if (!snap.available) {
    const staleUnavailable = snap.source_epoch !== null &&
      magnus.epoch !== null &&
      snap.source_epoch === magnus.epoch &&
      snap.seq < magnus.seq;
    if (staleUnavailable) return false;
    magnus.epoch = snap.source_epoch;
    magnus.seq = snap.source_epoch === null ? -1 : snap.seq;
    magnus.snapshot = snap;
    magnus.loaded = true;
    magnus.fetchError = false;
    renderMagnus();
    return true;
  }

  const sameEpoch = snap.source_epoch !== null && snap.source_epoch === magnus.epoch;
  if (sameEpoch && snap.seq <= magnus.seq) return false;

  magnus.epoch = snap.source_epoch;
  magnus.seq = snap.seq;
  magnus.snapshot = snap;
  magnus.loaded = true;
  magnus.fetchError = false;
  renderMagnus();
  if (!$('magnus-create-sheet')?.classList.contains('hidden')) {
    populateCreateModels(magnus.createProvider || 'claude');
  }
  return true;
}

/** Handle a named 'magnus' SSE frame from /api/events. @param {string} rawData */
export function handleMagnusSSE(rawData) {
  let frame;
  try { frame = JSON.parse(rawData); } catch (_) { return; }
  if (!frame || typeof frame !== 'object') return;
  if (frame.schema_version !== SCHEMA_VERSION) {
    applySnapshot({ schema_version: frame.schema_version });
    return;
  }
  if (frame.op === 'unavailable') {
    applySnapshot({
      schema_version: SCHEMA_VERSION,
      available: false,
      reason: frame.reason || 'no-magnus-lease',
      source_epoch: frame.source_epoch ?? null,
      seq: Number.isFinite(frame.seq) ? frame.seq : 0,
    });
    return;
  }
  if (frame.op === 'replace' && frame.snapshot) {
    const snap = Object.assign({}, frame.snapshot);
    if (snap.source_epoch === undefined) snap.source_epoch = frame.source_epoch ?? null;
    if (snap.seq === undefined) snap.seq = frame.seq;
    if (snap.schema_version === undefined) snap.schema_version = frame.schema_version;
    applySnapshot(snap);
  }
}

/** Rehydrate Mobile Magnus state from GET /api/magnus. */
export async function refreshMagnus() {
  const btn = /** @type {HTMLButtonElement | null} */ ($('magnus-refresh'));
  magnus.loading = true;
  if (btn) btn.disabled = true;
  if (!magnus.loaded && state.view === 'magnus') renderMagnus();
  try {
    const res = await boundedJSON('/api/magnus');
    if (!res || !res.response || !res.response.ok || !res.data) {
      magnus.fetchError = true;
      magnus.loaded = true;
      renderMagnus();
      return;
    }
    applySnapshot(res.data);
    if (magnus.snapshot.available && (magnus.inflightIntent || magnus.pendingIntents.size)) {
      void rehydratePendingIntents();
    }
  } finally {
    magnus.loading = false;
    if (btn) btn.disabled = false;
  }
}

/* ---------- Hamburger Navigation Drawer ---------- */

function syncMenuExpanded(open) {
  const val = open ? 'true' : 'false';
  const b1 = $('menu-btn');
  const b2 = $('magnus-menu-btn');
  if (b1) b1.setAttribute('aria-expanded', val);
  if (b2) b2.setAttribute('aria-expanded', val);
}

export function openNavDrawer() {
  const drawer = $('nav-drawer');
  if (!drawer) return;
  updateNavActive();
  syncMenuExpanded(true);
  openModal(drawer, state.view === 'magnus' ? $('nav-magnus') : $('nav-chats'));
  if (!magnus.loaded && !magnus.loading) void refreshMagnus();
}

export function closeNavDrawer() {
  const drawer = $('nav-drawer');
  if (!drawer) return;
  syncMenuExpanded(false);
  closeModal(drawer);
}

export function updateNavActive() {
  const chats = $('nav-chats');
  const mag = $('nav-magnus');
  const tabChats = $('tab-chats');
  const tabMag = $('tab-magnus');
  const onChats = state.view === 'list' || state.view === 'thread';
  const onMagnus = state.view === 'magnus';
  if (chats) {
    chats.classList.toggle('active', onChats);
    if (onChats) chats.setAttribute('aria-current', 'page');
    else chats.removeAttribute('aria-current');
  }
  if (mag) {
    mag.classList.toggle('active', onMagnus);
    if (onMagnus) mag.setAttribute('aria-current', 'page');
    else mag.removeAttribute('aria-current');
  }
  if (tabChats) {
    tabChats.classList.toggle('active', onChats);
    if (onChats) tabChats.setAttribute('aria-current', 'page');
    else tabChats.removeAttribute('aria-current');
  }
  if (tabMag) {
    tabMag.classList.toggle('active', onMagnus);
    if (onMagnus) tabMag.setAttribute('aria-current', 'page');
    else tabMag.removeAttribute('aria-current');
  }
  updateDrawerBadge();
}

/** @param {string | null | undefined} contactId @returns {MagnusAgent | null} */
export function magnusAgentForContact(contactId) {
  if (!contactId || !magnus.snapshot.available) return null;
  return magnus.snapshot.agents.find((a) => a.bridge_contact_id === contactId) || null;
}

/** @param {string | null | undefined} contactId */
export function openMagnusAgentForContact(contactId) {
  const agent = magnusAgentForContact(contactId);
  if (agent) {
    openAgentSheet(agent);
    return;
  }
  const contact = contactId ? state.contacts.find((c) => c.id === contactId) || null : null;
  if (contact) openStandaloneContactSheet(contact);
}

function updateDrawerBadge() {
  const badge = $('nav-magnus-badge');
  const tabBadge = $('tab-magnus-badge');
  const menuDot = $('menu-attn-dot');
  const meta = $('nav-magnus-meta');
  const snap = magnus.snapshot;
  const unreadReviews = snap.available ? snap.reviews.filter((r) => r.unread).length : 0;
  const urgentCount = snap.available ? (snap.attention_count + unreadReviews) : 0;

  const paintBadge = (el) => {
    if (!el) return;
    if (!magnus.loaded || !snap.available) {
      el.classList.add('hidden');
      el.textContent = '';
      el.classList.remove('attn');
    } else if (urgentCount > 0) {
      el.textContent = '! ' + urgentCount;
      el.classList.add('attn');
      el.classList.remove('hidden');
    } else {
      const activeCount = snap.agents.filter(isActiveAgent).length;
      if (activeCount > 0) {
        el.textContent = String(activeCount);
        el.classList.remove('attn', 'hidden');
      } else {
        el.classList.add('hidden');
        el.textContent = '';
      }
    }
  };
  paintBadge(badge);
  paintBadge(tabBadge);
  if (menuDot) menuDot.classList.toggle('hidden', urgentCount === 0);

  if (meta) {
    if (!magnus.loaded) {
      meta.textContent = '';
    } else if (magnus.fetchError) {
      meta.textContent = 'Magnus: unreachable';
    } else if (!snap.available) {
      meta.textContent = 'Magnus: ' + unavailableShortLabel(snap.reason);
    } else {
      const active = snap.agents.filter(isActiveAgent).length;
      const total = snap.agents.length;
      meta.textContent = `Magnus: ${active} active · ${total} total`;
    }
  }
}

/* ---------- Classification & Formatting Helpers ---------- */

/** @param {MagnusAgent} a */
function isActiveAgent(a) {
  return a.status === 'running' || a.status === 'suspended';
}

/** @param {MagnusAgent} a */
function isStoppedAgent(a) {
  return a.status === 'stopped' || a.status === 'finished' || a.status === 'errored';
}

/** @param {MagnusAgent} a */
function isArchivedAgent(a) {
  return a.status === 'purged';
}

/** @param {string | null | undefined} iso */
function relativeAge(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + 'm ago';
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + 'h ago';
  return Math.floor(hr / 24) + 'd ago';
}

/** @param {string | null | undefined} dir */
function shortDir(dir) {
  if (!dir) return '';
  return dir.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

/** @param {string | null | undefined} dir */
function normDir(dir) {
  return shortDir(dir).replace(/\/+$/, '');
}

/** @param {Room | null | undefined} room @returns {string[]} */
function roomFolders(room) {
  if (!room) return [];
  if (Array.isArray(room.folders) && room.folders.length) return room.folders;
  return room.directory ? [room.directory] : [];
}

/** @param {Room | null | undefined} room @returns {MagnusProject[]} */
function projectsMatchingRoom(room) {
  if (!room || !magnus.snapshot.available) return [];
  const targets = new Set(roomFolders(room).map(normDir).filter(Boolean));
  if (!targets.size) return [];
  return magnus.snapshot.projects
    .filter((p) => targets.has(normDir(p.directory)))
    .sort(sortProjects);
}

/** @param {Room | null | undefined} room @returns {boolean} */
export function canSpawnInRoom(room) {
  return !!(room && room.kind === 'project' && projectsMatchingRoom(room).length > 0);
}

/** @returns {boolean} */
export function hasInflightMagnusIntent() {
  return !!magnus.inflightIntent;
}

/** @param {Room | null | undefined} room */
export function openCreateSheetForRoom(room) {
  if (!room || room.kind !== 'project') return;
  if (magnus.inflightIntent) {
    flashToast('Finish or check the pending Magnus action first');
    return;
  }
  const matched = projectsMatchingRoom(room);
  if (!matched.length) {
    flashToast(`No spawnable Magnus folder matched for ${room.name || 'this channel'}`);
    return;
  }
  openCreateSheet(matched[0].id, {
    allowedProjects: matched,
    title: `New agent in ${room.name || 'channel'}`,
  });
}

/** @param {string | null | undefined} reason */
function unavailableShortLabel(reason) {
  switch (reason) {
    case 'no-magnus-lease': return 'not connected';
    case 'no-snapshot': return 'waiting for snapshot';
    case 'stale': return 'stale';
    case 'schema-mismatch': return 'version mismatch';
    default: return 'unavailable';
  }
}

/** @param {string | null | undefined} reason */
function unavailableCopy(reason) {
  switch (reason) {
    case 'no-magnus-lease':
      return {
        title: 'Magnus isn’t connected',
        body: 'Start Emacs with magnus-bridge on your Mac to inspect your Magnus conversations here.',
      };
    case 'no-snapshot':
      return {
        title: 'Waiting for Magnus…',
        body: 'Magnus is connected, waiting for its first roster snapshot.',
      };
    case 'stale':
      return {
        title: 'Magnus snapshot is stale',
        body: 'Bridge hasn’t received a recent update from Emacs. Tap Refresh or check your Mac.',
      };
    case 'schema-mismatch':
      return {
        title: 'Magnus version mismatch',
        body: 'This PWA expects Magnus schema v1. Refresh the app or update Bridge and magnus-bridge.',
      };
    default:
      return {
        title: 'Magnus unavailable',
        body: 'Tap Refresh to retry.',
      };
  }
}

/** @param {string} q @param {MagnusAgent} a */
function matchesAgentQuery(q, a) {
  if (!q) return true;
  const hay = [
    a.name, a.directory, a.project_id, a.provider, a.model,
    a.status, a.health, a.kind, ...(Array.isArray(a.expertise) ? a.expertise : []),
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(q);
}

/** @param {string} q @param {MagnusReviewSummary} r */
function matchesReviewQuery(q, r) {
  if (!q) return true;
  const hay = [
    r.title, r.state, r.project_id, r.author_name, r.reviewer_name, r.reviewer_provider,
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(q);
}

/** @param {string | null | undefined} agentId */
function agentNameById(agentId) {
  if (!agentId) return null;
  const found = magnus.snapshot.agents.find((a) => a.id === agentId);
  return found ? found.name : null;
}

/** @param {string | null | undefined} projectId */
function projectNameById(projectId) {
  if (!projectId) return '';
  const p = magnus.snapshot.projects.find((x) => x.id === projectId);
  return p ? p.name : '';
}

/** @param {string | null | undefined} iso */
function isoMs(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** @param {MagnusAgent} a */
function isAgentWorking(a) {
  if (a.busy) return true;
  if (!a.bridge_contact_id) return false;
  if ((state.typing.get(a.bridge_contact_id) || 0) > Date.now()) return true;
  const c = state.contacts.find((x) => x.id === a.bridge_contact_id);
  return !!(c && c.health === 'working');
}

/** @param {MagnusAgent} a @param {MagnusAgent} b */
function sortActiveAgents(a, b) {
  if ((b.attention_count > 0) !== (a.attention_count > 0)) return b.attention_count > 0 ? 1 : -1;
  const aw = isAgentWorking(a), bw = isAgentWorking(b);
  if (aw !== bw) return bw ? 1 : -1;
  const ar = a.status === 'running', br = b.status === 'running';
  if (ar !== br) return br ? 1 : -1;
  const ab = !!a.bridge_contact_id, bb = !!b.bridge_contact_id;
  if (ab !== bb) return bb ? 1 : -1;
  const ct = isoMs(b.created_at) - isoMs(a.created_at);
  if (ct !== 0) return ct;
  return (a.name || '').localeCompare(b.name || '');
}

/** @param {MagnusAgent} a @param {MagnusAgent} b */
function sortStoppedAgents(a, b) {
  const ae = a.status === 'errored', be = b.status === 'errored';
  if (ae !== be) return be ? 1 : -1;
  const ct = isoMs(b.created_at) - isoMs(a.created_at);
  if (ct !== 0) return ct;
  return (a.name || '').localeCompare(b.name || '');
}

/** @param {MagnusAgent} a @param {MagnusAgent} b */
function sortArchivedAgents(a, b) {
  const pt = isoMs(b.purged_at) - isoMs(a.purged_at);
  if (pt !== 0) return pt;
  const ct = isoMs(b.created_at) - isoMs(a.created_at);
  if (ct !== 0) return ct;
  return (a.name || '').localeCompare(b.name || '');
}

/** @param {MagnusReviewSummary} a @param {MagnusReviewSummary} b */
function sortReviews(a, b) {
  if (!!a.unread !== !!b.unread) return b.unread ? 1 : -1;
  const activeRank = (s) => (s === 'running' || s === 'asking-scope') ? 2 : (s === 'failed' || s === 'changes-requested' ? 1 : 0);
  const rd = activeRank(b.state) - activeRank(a.state);
  if (rd !== 0) return rd;
  const ut = isoMs(b.updated_at) - isoMs(a.updated_at);
  if (ut !== 0) return ut;
  return (a.title || '').localeCompare(b.title || '');
}

/** @param {MagnusProject} a @param {MagnusProject} b */
function sortProjects(a, b) {
  if ((b.attention_count > 0) !== (a.attention_count > 0)) return b.attention_count > 0 ? 1 : -1;
  if (b.active_count !== a.active_count) return b.active_count - a.active_count;
  if (b.agent_count !== a.agent_count) return b.agent_count - a.agent_count;
  return (a.name || a.directory || '').localeCompare(b.name || b.directory || '');
}

/* ---------- Rendering ---------- */

export function renderMagnus() {
  updateDrawerBadge();
  renderIntentBar();
  if (state.view === 'thread') updateThreadHeader();
  const snap = magnus.snapshot;

  if (magnus.projectFilter && snap.available &&
      !snap.projects.some((p) => p.id === magnus.projectFilter)) {
    magnus.projectFilter = null;
  }

  const projBar = $('magnus-project-filter-bar');
  if (projBar) {
    projBar.textContent = '';
    if (snap.available && magnus.projectFilter) {
      projBar.classList.remove('hidden');
      const pName = projectNameById(magnus.projectFilter) || 'project';
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'magnus-chip active';
      chip.dataset.action = 'clear_project_filter';
      chip.textContent = `Project: ${pName} ✕`;
      chip.setAttribute('aria-label', `Clear project filter ${pName}`);
      chip.addEventListener('click', () => {
        magnus.projectFilter = null;
        renderMagnus();
      });
      projBar.appendChild(chip);
    } else {
      projBar.classList.add('hidden');
    }
  }

  const dndPill = /** @type {HTMLButtonElement | null} */ ($('magnus-dnd-pill'));
  if (dndPill) {
    dndPill.classList.toggle('hidden', !snap.available);
    dndPill.classList.toggle('active', snap.available && !!snap.dnd);
    dndPill.setAttribute('aria-pressed', snap.available && snap.dnd ? 'true' : 'false');
    dndPill.textContent = snap.dnd ? 'DND on' : 'DND';
    dndPill.disabled = magnus.dndSubmitting || !!magnus.inflightIntent;
  }

  const newBtn = /** @type {HTMLButtonElement | null} */ ($('magnus-new-btn'));
  if (newBtn) {
    const canCreate = snap.available && snap.projects.length > 0 && !magnus.inflightIntent;
    newBtn.classList.toggle('hidden', !snap.available);
    newBtn.disabled = !canCreate;
  }

  const attnPill = $('magnus-attn-pill');
  if (attnPill) {
    const showAttn = snap.available && snap.attention_count > 0;
    attnPill.classList.toggle('hidden', !showAttn);
    attnPill.textContent = showAttn ? `! ${snap.attention_count}` : '';
  }

  // Update filter chip counts when available.
  const activeCount = snap.available ? snap.agents.filter(isActiveAgent).length : 0;
  const stoppedCount = snap.available ? snap.agents.filter(isStoppedAgent).length : 0;
  const archivedCount = snap.available ? snap.agents.filter(isArchivedAgent).length : 0;
  const reviewCount = snap.available ? snap.reviews.length : 0;
  const totalCount = snap.available ? snap.agents.length : 0;
  const labels = {
    all: snap.available ? `All (${totalCount})` : 'All',
    active: snap.available ? `Active (${activeCount})` : 'Active',
    stopped: snap.available ? `Stopped (${stoppedCount})` : 'Stopped',
    archived: snap.available ? `Archived (${archivedCount})` : 'Archived',
    reviews: snap.available ? `Reviews (${reviewCount})` : 'Reviews',
  };
  document.querySelectorAll('#magnus-filters .magnus-chip').forEach((chip) => {
    const el = /** @type {HTMLElement} */ (chip);
    const key = el.dataset.filter;
    if (key && key in labels) el.textContent = labels[key];
    const on = key === magnus.filter;
    el.classList.toggle('active', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  const stateBox = $('magnus-state');
  const content = $('magnus-content');
  if (!stateBox || !content) return;
  content.textContent = '';

  if (!magnus.loaded && magnus.loading) {
    stateBox.classList.remove('hidden');
    stateBox.textContent = '';
    const t = document.createElement('p');
    t.className = 'magnus-state-title';
    t.textContent = 'Loading Magnus…';
    stateBox.appendChild(t);
    return;
  }

  if (magnus.fetchError) {
    stateBox.classList.remove('hidden');
    renderStateCard(stateBox, 'Couldn’t reach Bridge', 'Tap Refresh to retry loading Magnus.');
    return;
  }

  if (!snap.available) {
    stateBox.classList.remove('hidden');
    const copy = unavailableCopy(snap.reason);
    renderStateCard(stateBox, copy.title, copy.body);
    return;
  }

  stateBox.classList.add('hidden');
  stateBox.textContent = '';

  const q = magnus.query.trim().toLowerCase();
  const pf = magnus.projectFilter;
  const inProj = (pid) => !pf || pid === pf;
  const active = snap.agents.filter((a) => isActiveAgent(a) && inProj(a.project_id) && matchesAgentQuery(q, a)).sort(sortActiveAgents);
  const stopped = snap.agents.filter((a) => isStoppedAgent(a) && inProj(a.project_id) && matchesAgentQuery(q, a)).sort(sortStoppedAgents);
  const archived = snap.agents.filter((a) => isArchivedAgent(a) && inProj(a.project_id) && matchesAgentQuery(q, a)).sort(sortArchivedAgents);
  const reviews = snap.reviews.filter((r) => inProj(r.project_id) && matchesReviewQuery(q, r)).sort(sortReviews);
  const projects = snap.projects.slice().sort(sortProjects);

  if (magnus.filter === 'active') {
    renderAgentSection(content, 'Active conversations', active, q || pf ? 'No matching active agents.' : 'No active agents.');
    return;
  }
  if (magnus.filter === 'stopped') {
    renderAgentSection(content, 'Stopped conversations', stopped, q || pf ? 'No matching stopped agents.' : 'No stopped agents.');
    return;
  }
  if (magnus.filter === 'archived') {
    renderAgentSection(content, 'Archived conversations', archived, q || pf ? 'No matching archived agents.' : 'No archived agents.');
    return;
  }
  if (magnus.filter === 'reviews') {
    renderReviewSection(content, 'Reviews', reviews, q || pf ? 'No matching reviews.' : 'No reviews yet.');
    return;
  }

  // 'all' view: high-signal working sections first, Projects above Archived,
  // and Archived collapsed by default once >3 cards accumulate.
  if (active.length) renderAgentSection(content, 'Active', active, '');
  if (reviews.length) renderReviewSection(content, 'Reviews', reviews, '');
  if (stopped.length) renderAgentSection(content, 'Stopped', stopped, '');

  if (!q && projects.length) {
    renderProjectSection(content, projects);
  }

  if (archived.length) {
    renderArchivedDisclosure(content, archived, !!q || !!pf);
  }

  if (!content.childNodes.length) {
    const empty = document.createElement('p');
    empty.className = 'magnus-empty';
    empty.textContent = (q || pf) ? 'Nothing matches your filter.' : 'No Magnus conversations yet.';
    content.appendChild(empty);
  }
}

/** @param {HTMLElement} box @param {string} title @param {string} body */
function renderStateCard(box, title, body) {
  box.textContent = '';
  const h = document.createElement('p');
  h.className = 'magnus-state-title';
  h.textContent = title;
  const p = document.createElement('p');
  p.className = 'magnus-state-body';
  p.textContent = body;
  box.appendChild(h);
  box.appendChild(p);
}

/** @param {HTMLElement} root @param {string} heading @param {MagnusAgent[]} agents @param {string} emptyText */
function renderAgentSection(root, heading, agents, emptyText) {
  const sec = document.createElement('section');
  sec.className = 'magnus-section';
  const h = document.createElement('h2');
  h.className = 'magnus-section-title';
  h.textContent = `${heading} (${agents.length})`;
  sec.appendChild(h);

  if (!agents.length) {
    const p = document.createElement('p');
    p.className = 'magnus-empty';
    p.textContent = emptyText;
    sec.appendChild(p);
    root.appendChild(sec);
    return;
  }

  const list = document.createElement('div');
  list.className = 'magnus-cards';
  for (const agent of agents) list.appendChild(makeAgentCard(agent));
  sec.appendChild(list);
  root.appendChild(sec);
}

/** @param {MagnusAgent} agent @returns {'cap' | 'connecting' | null} */
function unbridgedReason(agent) {
  if (!isActiveAgent(agent)) return null;
  if (agent.bridge_contact_id && isValidTarget(agent.bridge_contact_id)) return null;
  const bridgedActive = magnus.snapshot.agents.filter((a) => isActiveAgent(a) && !!a.bridge_contact_id).length;
  return bridgedActive >= 8 ? 'cap' : 'connecting';
}

/** @param {MagnusAgent} agent */
function makeAgentCard(agent) {
  const card = document.createElement('div');
  card.className = 'magnus-card magnus-agent-card';
  card.dataset.agentId = agent.id;
  card.dataset.status = agent.status;

  const canChat = !!(agent.bridge_contact_id && isValidTarget(agent.bridge_contact_id));

  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'magnus-card-main';
  main.addEventListener('click', () => {
    if (canChat && agent.bridge_contact_id) {
      navigateToThread(agent.bridge_contact_id);
    } else {
      openAgentSheet(agent);
    }
  });

  const top = document.createElement('div');
  top.className = 'magnus-card-top';

  const dot = document.createElement('span');
  dot.className = 'magnus-status-dot status-' + agent.status;
  if (agent.attention_count > 0) dot.classList.add('has-attn');
  dot.setAttribute('aria-hidden', 'true');
  top.appendChild(dot);

  const name = document.createElement('span');
  name.className = 'magnus-card-name';
  name.textContent = agent.name;
  top.appendChild(name);

  if (agent.provider) {
    const prov = document.createElement('span');
    prov.className = 'magnus-tag magnus-tag-provider';
    prov.textContent = agent.model ? `${agent.provider} · ${agent.model}` : agent.provider;
    top.appendChild(prov);
  }

  const statusTag = document.createElement('span');
  statusTag.className = 'magnus-tag magnus-tag-status status-' + agent.status;
  statusTag.textContent = agent.status === 'purged' ? 'archived' : agent.status;
  top.appendChild(statusTag);

  if (agent.busy) {
    const busy = document.createElement('span');
    busy.className = 'magnus-tag magnus-tag-busy';
    busy.textContent = 'busy';
    top.appendChild(busy);
  }

  if (agent.attention_count > 0) {
    const attn = document.createElement('span');
    attn.className = 'magnus-tag magnus-tag-attn';
    attn.textContent = `! ${agent.attention_count}`;
    top.appendChild(attn);
  }

  const unbridged = unbridgedReason(agent);
  if (unbridged === 'cap') {
    const capTag = document.createElement('span');
    capTag.className = 'magnus-tag';
    capTag.textContent = '8-agent cap';
    top.appendChild(capTag);
  } else if (unbridged === 'connecting') {
    const connTag = document.createElement('span');
    connTag.className = 'magnus-tag';
    connTag.textContent = 'connecting…';
    top.appendChild(connTag);
  }

  main.appendChild(top);

  const meta = document.createElement('div');
  meta.className = 'magnus-card-meta';
  const parts = [];
  const proj = projectNameById(agent.project_id) || shortDir(agent.directory);
  if (proj) parts.push(proj);
  if (agent.health) parts.push(agent.health);
  const age = relativeAge(agent.status === 'purged' ? agent.purged_at : agent.created_at);
  if (age) parts.push(agent.status === 'purged' ? `archived ${age}` : age);
  meta.textContent = parts.join(' · ');
  main.appendChild(meta);

  if (Array.isArray(agent.expertise) && agent.expertise.length) {
    const tags = document.createElement('div');
    tags.className = 'magnus-expertise';
    for (const exp of agent.expertise.slice(0, 4)) {
      const chip = document.createElement('span');
      chip.className = 'magnus-exp-chip';
      chip.textContent = exp;
      tags.appendChild(chip);
    }
    main.appendChild(tags);
  }

  card.appendChild(main);

  // Secondary info button so users can inspect full metadata even on bridged agents
  // whose main tap jumps straight into chat.
  const infoBtn = document.createElement('button');
  infoBtn.type = 'button';
  infoBtn.className = 'magnus-card-info';
  infoBtn.setAttribute('aria-label', `Details for ${agent.name}`);
  infoBtn.textContent = canChat ? 'ⓘ' : '›';
  infoBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openAgentSheet(agent);
  });
  card.appendChild(infoBtn);

  return card;
}

/** @param {HTMLElement} root @param {string} heading @param {MagnusReviewSummary[]} reviews @param {string} emptyText */
function renderReviewSection(root, heading, reviews, emptyText) {
  const sec = document.createElement('section');
  sec.className = 'magnus-section';
  const h = document.createElement('h2');
  h.className = 'magnus-section-title';
  h.textContent = `${heading} (${reviews.length})`;
  sec.appendChild(h);

  if (!reviews.length) {
    const p = document.createElement('p');
    p.className = 'magnus-empty';
    p.textContent = emptyText;
    sec.appendChild(p);
    root.appendChild(sec);
    return;
  }

  const list = document.createElement('div');
  list.className = 'magnus-cards';
  for (const rev of reviews) list.appendChild(makeReviewCard(rev));
  sec.appendChild(list);
  root.appendChild(sec);
}

/** @param {MagnusReviewSummary} rev */
function makeReviewCard(rev) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'magnus-card magnus-review-card';
  btn.dataset.reviewId = rev.id;
  if (rev.unread) btn.classList.add('unread');
  btn.addEventListener('click', () => openReviewSheet(rev));

  const top = document.createElement('div');
  top.className = 'magnus-card-top';

  if (rev.unread) {
    const dot = document.createElement('span');
    dot.className = 'magnus-unread-dot';
    dot.setAttribute('aria-label', 'Unread review');
    top.appendChild(dot);
  }

  const reviewer = rev.reviewer_name || agentNameById(rev.reviewer_agent_id) || 'Reviewer';
  const author = rev.author_name || agentNameById(rev.author_agent_id);
  const title = document.createElement('span');
  title.className = 'magnus-card-name';
  title.textContent = author ? `${reviewer} → ${author}` : reviewer;
  top.appendChild(title);

  if (rev.reviewer_provider) {
    const prov = document.createElement('span');
    prov.className = 'magnus-tag magnus-tag-provider';
    prov.textContent = rev.reviewer_provider;
    top.appendChild(prov);
  }

  const stateTag = document.createElement('span');
  stateTag.className = 'magnus-tag magnus-tag-review';
  stateTag.textContent = rev.state || 'pending';
  top.appendChild(stateTag);

  btn.appendChild(top);

  if (rev.title) {
    const sub = document.createElement('div');
    sub.className = 'magnus-review-title';
    sub.textContent = rev.title;
    btn.appendChild(sub);
  }

  const meta = document.createElement('div');
  meta.className = 'magnus-card-meta';
  const parts = [];
  if (rev.latest_round > 0) parts.push(`round ${rev.latest_round}`);
  else if (rev.round_count > 0) parts.push(`${rev.round_count} round${rev.round_count === 1 ? '' : 's'}`);
  if (typeof rev.finding_count === 'number') {
    parts.push(`${rev.finding_count} finding${rev.finding_count === 1 ? '' : 's'}`);
  }
  const proj = projectNameById(rev.project_id);
  if (proj) parts.push(proj);
  const age = relativeAge(rev.updated_at);
  if (age) parts.push(age);
  meta.textContent = parts.join(' · ');
  btn.appendChild(meta);

  return btn;
}

/** @param {HTMLElement} root @param {MagnusAgent[]} archived @param {boolean} forceOpen */
function renderArchivedDisclosure(root, archived, forceOpen) {
  const details = document.createElement('details');
  details.className = 'magnus-section magnus-archived-details';
  const shouldOpen = forceOpen || archived.length <= 3 || magnus.archivedExpanded;
  if (shouldOpen) details.setAttribute('open', '');

  const summary = document.createElement('summary');
  summary.className = 'magnus-archived-summary';
  const title = document.createElement('span');
  const recent = archived.slice(0, 3).map((a) => a.name).filter(Boolean).join(', ');
  title.textContent = (!shouldOpen && recent)
    ? `Archived (${archived.length}) · ${recent}${archived.length > 3 ? '…' : ''}`
    : `Archived (${archived.length})`;
  const chev = document.createElement('span');
  chev.className = 'magnus-archived-chevron';
  chev.setAttribute('aria-hidden', 'true');
  chev.textContent = '▸';
  summary.appendChild(title);
  summary.appendChild(chev);
  details.appendChild(summary);

  details.addEventListener('toggle', () => {
    if (!forceOpen && archived.length > 3) {
      magnus.archivedExpanded = details.open;
    }
  });

  const list = document.createElement('div');
  list.className = 'magnus-cards';
  for (const agent of archived) list.appendChild(makeAgentCard(agent));
  details.appendChild(list);
  root.appendChild(details);
}

/** @param {MagnusProject} proj */
function makeProjectCard(proj) {
  const selected = magnus.projectFilter === proj.id;
  const card = document.createElement('div');
  card.className = 'magnus-card magnus-project-card' + (selected ? ' active' : '');
  card.dataset.projectId = proj.id;

  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'magnus-project-main';
  main.setAttribute('aria-pressed', selected ? 'true' : 'false');
  main.addEventListener('click', () => {
    magnus.projectFilter = selected ? null : proj.id;
    renderMagnus();
  });

  const top = document.createElement('div');
  top.className = 'magnus-card-top';
  const name = document.createElement('span');
  name.className = 'magnus-card-name';
  name.textContent = proj.name || shortDir(proj.directory);
  top.appendChild(name);

  const counts = document.createElement('span');
  counts.className = 'magnus-tag';
  counts.textContent = proj.agent_count > 0
    ? `${proj.active_count}/${proj.agent_count} active`
    : '0 agents';
  top.appendChild(counts);

  if (proj.attention_count > 0) {
    const attn = document.createElement('span');
    attn.className = 'magnus-tag magnus-tag-attn';
    attn.textContent = `! ${proj.attention_count}`;
    top.appendChild(attn);
  }
  main.appendChild(top);

  const meta = document.createElement('div');
  meta.className = 'magnus-card-meta';
  const parts = [shortDir(proj.directory)];
  if (proj.coord && proj.coord.available) {
    parts.push(`coord: ${proj.coord.active_work_count} active · ${proj.coord.decision_count} decisions · ${proj.coord.discovery_count} notes`);
  }
  meta.textContent = parts.filter(Boolean).join(' · ');
  main.appendChild(meta);
  card.appendChild(main);

  const actions = document.createElement('div');
  actions.className = 'magnus-project-actions';
  const pNorm = normDir(proj.directory);
  const projRoom = state.rooms.find((r) =>
    r.kind === 'project' && roomFolders(r).some((f) => normDir(f) === pNorm));
  if (projRoom) {
    const chanBtn = document.createElement('button');
    chanBtn.type = 'button';
    chanBtn.className = 'magnus-project-btn';
    chanBtn.dataset.action = 'open_project_channel';
    chanBtn.textContent = projRoom.name;
    chanBtn.setAttribute('aria-label', `Open channel ${projRoom.name}`);
    chanBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      navigateToThread(projRoom.id);
    });
    actions.appendChild(chanBtn);
  }
  const newInProj = document.createElement('button');
  newInProj.type = 'button';
  newInProj.className = 'magnus-project-btn';
  newInProj.dataset.action = 'new_in_project';
  newInProj.textContent = '+ New';
  newInProj.disabled = !!magnus.inflightIntent;
  newInProj.setAttribute('aria-label', `New agent in ${proj.name || shortDir(proj.directory)}`);
  newInProj.addEventListener('click', (e) => {
    e.stopPropagation();
    openCreateSheet(proj.id);
  });
  actions.appendChild(newInProj);
  card.appendChild(actions);

  return card;
}

/** @param {HTMLElement} root @param {MagnusProject[]} projects */
function renderProjectSection(root, projects) {
  const activeProjects = projects.filter((p) => p.agent_count > 0);
  const otherRepos = projects.filter((p) => p.agent_count === 0);

  if (activeProjects.length) {
    const sec = document.createElement('section');
    sec.className = 'magnus-section';
    const h = document.createElement('h2');
    h.className = 'magnus-section-title';
    h.textContent = `Projects (${activeProjects.length})`;
    sec.appendChild(h);

    const list = document.createElement('div');
    list.className = 'magnus-cards';
    for (const proj of activeProjects) list.appendChild(makeProjectCard(proj));
    sec.appendChild(list);
    root.appendChild(sec);
  }

  if (otherRepos.length) {
    const details = document.createElement('details');
    details.className = 'magnus-section magnus-archived-details magnus-repos-details';
    const shouldOpen = activeProjects.length === 0 || magnus.reposExpanded;
    if (shouldOpen) details.setAttribute('open', '');

    const summary = document.createElement('summary');
    summary.className = 'magnus-archived-summary';
    const title = document.createElement('span');
    const sample = otherRepos.slice(0, 3).map((p) => p.name || shortDir(p.directory)).filter(Boolean).join(', ');
    title.textContent = (!shouldOpen && sample)
      ? `Available repos (${otherRepos.length}) · ${sample}${otherRepos.length > 3 ? '…' : ''}`
      : `Available repos (${otherRepos.length})`;
    const chev = document.createElement('span');
    chev.className = 'magnus-archived-chevron';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = '▸';
    summary.appendChild(title);
    summary.appendChild(chev);
    details.appendChild(summary);

    details.addEventListener('toggle', () => {
      if (activeProjects.length > 0) {
        magnus.reposExpanded = details.open;
      }
    });

    const list = document.createElement('div');
    list.className = 'magnus-cards';
    for (const proj of otherRepos) list.appendChild(makeProjectCard(proj));
    details.appendChild(list);
    root.appendChild(details);
  }
}

/* ---------- Agent Detail Sheet ---------- */

/** @param {MagnusAgent} agent */
/** @param {Contact} contact @param {HTMLElement} sheet @returns {HTMLButtonElement} */
function buildCompactButton(contact, sheet) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'magnus-secondary-btn';
  btn.dataset.action = 'compact_context';
  if (isCompacting(contact.id)) {
    btn.textContent = 'Compacting…';
    btn.disabled = true;
  } else if (canCompactContact(contact)) {
    btn.textContent = 'Compact context';
    btn.addEventListener('click', () => {
      closeModal(sheet);
      openCompactConfirm(contact);
    });
  } else {
    btn.textContent = contact.status === 'offline'
      ? 'Compact context (offline)'
      : 'Compact context (busy)';
    btn.disabled = true;
  }
  return btn;
}

/** @param {Contact} contact */
function openStandaloneContactSheet(contact) {
  const sheet = $('magnus-agent-sheet');
  const title = $('magnus-agent-title');
  const body = $('magnus-agent-body');
  if (!sheet || !title || !body) return;

  title.textContent = contact.name || 'agent';
  body.textContent = '';

  const rows = [
    ['Status', contact.status === 'offline' ? 'offline' : 'live'],
    ['Provider', contact.provider || 'claude'],
    ['Host', contact.transport_flavor || contact.transport || 'tmux'],
  ];
  if (contact.directory) rows.push(['Directory', shortDir(contact.directory)]);
  rows.push(['Health', contact.health || '—']);
  if (typeof contact.context_pct === 'number' && isFinite(contact.context_pct)) {
    rows.push(['Context', `${Math.max(0, Math.min(100, Math.round(contact.context_pct)))}%`]);
  }

  const dl = document.createElement('dl');
  dl.className = 'magnus-kv';
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.appendChild(dt);
    dl.appendChild(dd);
  }
  body.appendChild(dl);

  if (contact.status !== 'offline') {
    const actions = document.createElement('div');
    actions.className = 'magnus-agent-actions';
    actions.appendChild(buildCompactButton(contact, sheet));
    body.appendChild(actions);
  } else {
    const note = document.createElement('p');
    note.className = 'magnus-detail-note';
    note.textContent = 'Offline — reconnect this agent to compact context.';
    body.appendChild(note);
  }

  openModal(sheet, $('magnus-agent-close'));
}

function openAgentSheet(agent) {
  const sheet = $('magnus-agent-sheet');
  const title = $('magnus-agent-title');
  const body = $('magnus-agent-body');
  if (!sheet || !title || !body) return;

  const contact = agent.bridge_contact_id
    ? state.contacts.find((c) => c.id === agent.bridge_contact_id) || null
    : null;

  title.textContent = agent.name;
  body.textContent = '';

  const rows = [
    ['Status', agent.status === 'purged' ? 'archived' : agent.status],
    ['Provider', agent.model ? `${agent.provider} (${agent.model})` : agent.provider],
    ['Kind', agent.kind || 'interactive'],
    ['Project', projectNameById(agent.project_id) || shortDir(agent.directory)],
    ['Directory', shortDir(agent.directory)],
    ['Health', agent.health || '—'],
    ['Busy', agent.busy ? 'yes' : 'no'],
    ['Attention', agent.attention_count > 0 ? String(agent.attention_count) : 'none'],
    ['Created', relativeAge(agent.created_at) || '—'],
  ];
  if (contact && typeof contact.context_pct === 'number' && isFinite(contact.context_pct)) {
    rows.push(['Context', `${Math.max(0, Math.min(100, Math.round(contact.context_pct)))}%`]);
  }
  if (agent.purged_at) rows.push(['Archived', relativeAge(agent.purged_at)]);

  const dl = document.createElement('dl');
  dl.className = 'magnus-kv';
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.appendChild(dt);
    dl.appendChild(dd);
  }
  body.appendChild(dl);

  if (Array.isArray(agent.expertise) && agent.expertise.length) {
    const lbl = document.createElement('div');
    lbl.className = 'sheet-label';
    lbl.textContent = 'Expertise';
    body.appendChild(lbl);
    const wrap = document.createElement('div');
    wrap.className = 'magnus-expertise';
    for (const exp of agent.expertise) {
      const chip = document.createElement('span');
      chip.className = 'magnus-exp-chip';
      chip.textContent = exp;
      wrap.appendChild(chip);
    }
    body.appendChild(wrap);
  }

  const canChat = !!(agent.bridge_contact_id && isValidTarget(agent.bridge_contact_id));
  const alreadyInThread = state.view === 'thread' && state.selected === agent.bridge_contact_id;
  if (canChat && agent.bridge_contact_id && !alreadyInThread) {
    const chatBtn = document.createElement('button');
    chatBtn.type = 'button';
    chatBtn.className = 'magnus-primary-btn';
    chatBtn.textContent = 'Open chat thread →';
    const targetId = agent.bridge_contact_id;
    chatBtn.addEventListener('click', () => {
      closeMagnusSheets();
      navigateToThread(targetId);
    });
    body.appendChild(chatBtn);
  } else if (!canChat && isActiveAgent(agent)) {
    const note = document.createElement('p');
    note.className = 'magnus-detail-note';
    note.textContent = unbridgedReason(agent) === 'cap'
      ? 'Active in Emacs, but Bridge’s 8-agent remote transport cap is full — archive an active agent to connect chat.'
      : 'Starting up — waiting for Magnus to capture the provider session ID…';
    body.appendChild(note);
  }

  const actions = document.createElement('div');
  actions.className = 'magnus-agent-actions';

  if (agent.status !== 'purged' && contact && contact.status !== 'offline') {
    actions.appendChild(buildCompactButton(contact, sheet));
  }

  // Phase 2 safe allowlisted lifecycle actions.
  if (magnus.snapshot.available) {
    if (agent.status === 'purged') {
      if (agent.kind === 'headless') {
        const note = document.createElement('p');
        note.className = 'magnus-detail-note';
        note.textContent = 'Archived headless task — cannot be resurrected interactively.';
        body.appendChild(note);
      } else {
        const resBtn = document.createElement('button');
        resBtn.type = 'button';
        resBtn.className = 'magnus-primary-btn';
        resBtn.dataset.action = 'resurrect_agent';
        resBtn.textContent = 'Resurrect agent';
        resBtn.addEventListener('click', () => {
          resBtn.disabled = true;
          void runAgentIntent('resurrect_agent', { agent_id: agent.id }, () => {
            closeModal(sheet);
          }, () => { resBtn.disabled = false; });
        });
        actions.appendChild(resBtn);
      }
    } else {
      // magnus-process-suspend/resume only support Claude (vterm); external
      // providers (codex, agy) explicitly reject suspend/resume.
      if (agent.provider === 'claude' && agent.status === 'running') {
        const suspBtn = document.createElement('button');
        suspBtn.type = 'button';
        suspBtn.className = 'magnus-secondary-btn';
        suspBtn.dataset.action = 'suspend_agent';
        suspBtn.textContent = 'Suspend';
        suspBtn.addEventListener('click', () => {
          suspBtn.disabled = true;
          void runAgentIntent('suspend_agent', { agent_id: agent.id }, () => {
            closeModal(sheet);
          }, () => { suspBtn.disabled = false; });
        });
        actions.appendChild(suspBtn);
      } else if (agent.provider === 'claude' && agent.status === 'suspended') {
        const resumeBtn = document.createElement('button');
        resumeBtn.type = 'button';
        resumeBtn.className = 'magnus-secondary-btn';
        resumeBtn.dataset.action = 'resume_agent';
        resumeBtn.textContent = 'Resume';
        resumeBtn.addEventListener('click', () => {
          resumeBtn.disabled = true;
          void runAgentIntent('resume_agent', { agent_id: agent.id }, () => {
            closeModal(sheet);
          }, () => { resumeBtn.disabled = false; });
        });
        actions.appendChild(resumeBtn);
      }

      // Archive requires a 2-tap inline confirmation so a stray thumb tap
      // never stops a live agent.
      const archWrap = document.createElement('div');
      archWrap.className = 'magnus-archive-wrap';
      const archBtn = document.createElement('button');
      archBtn.type = 'button';
      archBtn.className = 'magnus-danger-btn';
      archBtn.dataset.action = 'archive_agent';
      archBtn.textContent = 'Archive…';
      archBtn.addEventListener('click', () => {
        archWrap.textContent = '';
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'magnus-danger-btn solid';
        confirmBtn.dataset.action = 'confirm_archive';
        confirmBtn.textContent = `Confirm archive ${agent.name}`;
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'magnus-secondary-btn';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          archWrap.textContent = '';
          archWrap.appendChild(archBtn);
        });
        confirmBtn.addEventListener('click', () => {
          confirmBtn.disabled = true;
          cancelBtn.disabled = true;
          void runAgentIntent('archive_agent', { agent_id: agent.id }, () => {
            closeModal(sheet);
          }, () => {
            confirmBtn.disabled = false;
            cancelBtn.disabled = false;
          });
        });
        archWrap.appendChild(confirmBtn);
        archWrap.appendChild(cancelBtn);
      });
      archWrap.appendChild(archBtn);
      actions.appendChild(archWrap);
    }
  } else if (!canChat) {
    const note = document.createElement('p');
    note.className = 'magnus-detail-note';
    note.textContent = agent.status === 'purged'
      ? 'Archived conversation (Magnus offline).'
      : 'Not currently bridged to a live chat thread.';
    body.appendChild(note);
  }

  if (actions.childNodes.length) body.appendChild(actions);

  openModal(sheet, $('magnus-agent-close'));
}

/* ---------- Phase 2 Intents, Receipts, and Create Agent Sheet ---------- */

/** @returns {string} */
function newClientId() {
  const raw = (window.crypto && typeof window.crypto.randomUUID === 'function')
    ? window.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return ('intent-' + raw.replace(/[^A-Za-z0-9_.-]/g, '')).slice(0, 128);
}

/** @param {string} status */
function isTerminalIntentStatus(status) {
  return status === 'applied' || status === 'rejected' ||
    status === 'indeterminate' || status === 'expired';
}

/** @param {string} action */
function intentActionLabel(action) {
  switch (action) {
    case 'create_agent': return 'Create agent';
    case 'archive_agent': return 'Archive agent';
    case 'resurrect_agent': return 'Resurrect agent';
    case 'suspend_agent': return 'Suspend agent';
    case 'resume_agent': return 'Resume agent';
    case 'toggle_dnd': return 'Toggle DND';
    default: return action || 'Action';
  }
}

/** @param {any} raw @returns {MagnusIntentReceipt | null} */
function normalizeReceipt(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const obj = (raw.receipt && typeof raw.receipt === 'object') ? raw.receipt : raw;
  if (typeof obj.intent_id !== 'string' || typeof obj.status !== 'string') return null;
  return {
    intent_id: obj.intent_id,
    client_id: typeof obj.client_id === 'string' ? obj.client_id : '',
    action: typeof obj.action === 'string' ? obj.action : '',
    status: /** @type {MagnusIntentStatus} */ (obj.status),
    created_at: typeof obj.created_at === 'string' ? obj.created_at : null,
    updated_at: typeof obj.updated_at === 'string' ? obj.updated_at : null,
    agent_id: typeof obj.agent_id === 'string' ? obj.agent_id : null,
    error: typeof obj.error === 'string' ? obj.error : null,
  };
}

/** @param {MagnusIntentReceipt} receipt */
function recordReceipt(receipt) {
  const prev = magnus.pendingIntents.get(receipt.intent_id);
  const wasTerminal = prev ? isTerminalIntentStatus(prev.status) : false;
  if (magnus.inflightIntent && magnus.inflightIntent.client_id === receipt.client_id) {
    magnus.inflightIntent = null;
    saveStoredInflightIntent(null);
  }
  if (isTerminalIntentStatus(receipt.status)) {
    magnus.pendingIntents.delete(receipt.intent_id);
  } else {
    magnus.pendingIntents.set(receipt.intent_id, receipt);
  }
  saveStoredPendingIntents(magnus.pendingIntents);
  magnus.activeIntent = receipt;
  magnus.intentErrorText = null;
  renderMagnus();
  if (!wasTerminal && receipt.status === 'applied') {
    void refreshMagnus();
  }
  if (!wasTerminal && receipt.action === 'create_agent' && state.view === 'thread') {
    if (receipt.status === 'applied') {
      flashToast('Agent created — connecting to channel…');
    } else if (receipt.status === 'rejected' || receipt.status === 'expired') {
      flashToast(receipt.error ? `Create agent failed: ${receipt.error}` : `Create agent ${receipt.status}.`);
    } else if (receipt.status === 'indeterminate') {
      flashToast('Create outcome unknown — check Magnus before retrying.');
    }
  }
}

/** Handle named 'magnus_intent' SSE frame. @param {string} rawData */
export function handleMagnusIntentSSE(rawData) {
  let parsed;
  try { parsed = JSON.parse(rawData); } catch (_) { return; }
  const receipt = normalizeReceipt(parsed);
  if (!receipt) return;
  recordReceipt(receipt);
}

/**
 * Recover any persisted ambiguous outbound intent (re-sending the exact same
 * client_id + body so Bridge idempotency deduplicates safely) and rehydrate
 * non-terminal receipts via GET /api/magnus/intents/:id.
 */
export async function rehydratePendingIntents() {
  if (magnus.inflightIntent && !magnus.recoveringInflight) {
    magnus.recoveringInflight = true;
    renderIntentBar();
    try {
      await sendStoredIntent(magnus.inflightIntent);
    } finally {
      magnus.recoveringInflight = false;
      renderMagnus();
    }
  }
  const ids = Array.from(magnus.pendingIntents.keys());
  for (const id of ids) {
    const res = await boundedJSON('/api/magnus/intents/' + encodeURIComponent(id));
    if (!res || !res.response) continue;
    if (res.response.status === 404) {
      magnus.pendingIntents.delete(id);
      saveStoredPendingIntents(magnus.pendingIntents);
      if (magnus.activeIntent && magnus.activeIntent.intent_id === id) {
        magnus.activeIntent = null;
      }
      renderIntentBar();
      continue;
    }
    if (!res.response.ok || !res.data) continue;
    const receipt = normalizeReceipt(res.data);
    if (receipt) recordReceipt(receipt);
  }
}

/**
 * Clear durable inflight state ONLY on a parseable, allowlisted Bridge
 * application error known to reject before persistence. Unstructured, HTML,
 * null, or proxy 4xx/5xx responses (e.g. a tailnet/proxy 503 after origin
 * acceptance) remain ambiguous so recovery reuses the exact client_id.
 * @param {number} status
 * @param {any} data
 */
function isDefinitiveNonPersistingRejection(status, data) {
  if (!data || typeof data !== 'object' || typeof data.error !== 'string') return false;
  const code = data.error;
  switch (status) {
    case 400: return code === 'bad-request' || code === 'bad-body';
    case 401: return code === 'unauthorized' || code === 'unpaired';
    case 403: return code === 'forbidden';
    case 409: return code === 'client-id-conflict' || code === 'invalid-intent';
    case 413: return code === 'too-large';
    case 429: return code === 'rate-limited';
    case 503: return code === 'magnus-unavailable' || code === 'intent-capacity';
    default: return false;
  }
}

/**
 * Send one already-persisted outbound intent payload. Never mints a new
 * client_id. Clears durable inflight state ONLY on a 2xx receipt or a
 * definitive non-persisting Bridge JSON rejection; ambiguous failures keep the
 * exact payload persisted for safe idempotent recovery.
 * @param {StoredOutboundIntent} payload
 * @returns {Promise<{ok: boolean, receipt?: MagnusIntentReceipt, error?: string, status?: number, ambiguous?: boolean}>}
 */
async function sendStoredIntent(payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), INTENT_TIMEOUT_MS);
  try {
    const response = await fetch('/api/magnus/intents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const data = await response.json().catch(() => null);
    if (response.ok) {
      const receipt = normalizeReceipt(data);
      if (receipt) {
        recordReceipt(receipt);
        return { ok: true, receipt, status: response.status };
      }
      return { ok: false, ambiguous: true, error: 'Ambiguous response from Bridge — recovering original request…', status: response.status };
    }
    const detail = (data && (data.detail || data.error)) || '';
    if (isDefinitiveNonPersistingRejection(response.status, data)) {
      if (magnus.inflightIntent && magnus.inflightIntent.client_id === payload.client_id) {
        magnus.inflightIntent = null;
        saveStoredInflightIntent(null);
      }
      if (response.status === 429) {
        return { ok: false, error: detail || 'Rate limit reached — please wait a moment.', status: 429 };
      }
      if (response.status === 409) {
        return { ok: false, error: detail || 'Conflict — agent or request state changed.', status: 409 };
      }
      if (response.status === 503) {
        return { ok: false, error: detail || 'Magnus is unavailable right now.', status: 503 };
      }
      return { ok: false, error: detail || `Request failed (HTTP ${response.status}).`, status: response.status };
    }
    return { ok: false, ambiguous: true, error: detail || `Response uncertain (HTTP ${response.status}) — recovering original request…`, status: response.status };
  } catch (_) {
    return { ok: false, ambiguous: true, error: 'Connection lost before confirmation — recovering original request…' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Persist and submit one allowlisted Phase 2 intent via POST /api/magnus/intents.
 * Enforces a single unresolved outbound intent globally so no subsequent action
 * (DND, archive, etc.) can overwrite or clear an ambiguous create_agent's
 * recovery identity.
 * @param {MagnusIntentAction} action
 * @param {Record<string, any>} args
 * @returns {Promise<{ok: boolean, receipt?: MagnusIntentReceipt, error?: string, status?: number, ambiguous?: boolean}>}
 */
async function submitIntent(action, args) {
  if (magnus.inflightIntent) {
    return {
      ok: false,
      ambiguous: true,
      error: 'An earlier action is awaiting recovery — check its status before starting another.',
    };
  }
  /** @type {StoredOutboundIntent} */
  const payload = {
    schema_version: SCHEMA_VERSION,
    client_id: newClientId(),
    action,
    args,
  };
  const persisted = saveStoredInflightIntent(payload);
  if (!persisted && action === 'create_agent') {
    return {
      ok: false,
      error: 'Local storage is unavailable — cannot safely guarantee at-most-once agent creation.',
    };
  }
  magnus.inflightIntent = payload;
  renderMagnus();
  const result = await sendStoredIntent(payload);
  renderMagnus();
  return result;
}

/**
 * Helper for Agent Detail sheet actions.
 * @param {MagnusIntentAction} action
 * @param {Record<string, any>} args
 * @param {() => void} onAccepted
 * @param {() => void} onError
 */
async function runAgentIntent(action, args, onAccepted, onError) {
  const result = await submitIntent(action, args);
  if (result.ok) {
    onAccepted();
    return;
  }
  if (result.ambiguous) {
    onAccepted();
    return;
  }
  magnus.activeIntent = null;
  magnus.intentErrorText = result.error || 'Action failed.';
  renderIntentBar();
  onError();
}

function renderIntentBar() {
  const bar = $('magnus-intent-bar');
  if (!bar) return;
  bar.textContent = '';

  // Unconfirmed outbound request awaiting safe same-client_id recovery outranks
  // older completed notices so the user never triggers a duplicate create.
  if (magnus.inflightIntent) {
    const inf = magnus.inflightIntent;
    const label = intentActionLabel(inf.action);
    bar.className = 'magnus-intent-bar intent-warn';
    const msg = document.createElement('span');
    msg.className = 'magnus-intent-msg';
    msg.textContent = magnus.recoveringInflight
      ? `${label}: connecting to recover status… (do not retry)`
      : `${label}: response lost — check status with same request (do not retry create)`;
    bar.appendChild(msg);
    const checkBtn = document.createElement('button');
    checkBtn.type = 'button';
    checkBtn.className = 'magnus-intent-open';
    checkBtn.dataset.action = 'recover_intent';
    checkBtn.textContent = 'Check status';
    checkBtn.disabled = magnus.recoveringInflight;
    checkBtn.addEventListener('click', () => { void rehydratePendingIntents(); });
    bar.appendChild(checkBtn);
    return;
  }

  if (magnus.intentErrorText) {
    bar.className = 'magnus-intent-bar intent-error';
    const msg = document.createElement('span');
    msg.className = 'magnus-intent-msg';
    msg.textContent = magnus.intentErrorText;
    bar.appendChild(msg);
    bar.appendChild(makeIntentDismissBtn());
    return;
  }

  const r = magnus.activeIntent;
  if (!r) {
    bar.className = 'magnus-intent-bar hidden';
    return;
  }

  const label = intentActionLabel(r.action);
  const targetAgent = r.agent_id
    ? magnus.snapshot.agents.find((a) => a.id === r.agent_id) || null
    : null;
  const targetBridged = !!(targetAgent && targetAgent.bridge_contact_id &&
    isValidTarget(targetAgent.bridge_contact_id));

  let text = '';
  let tone = 'intent-pending';
  switch (r.status) {
    case 'pending':
    case 'dispatched':
      text = `${label}…`;
      tone = 'intent-pending';
      break;
    case 'applied':
      if (r.action === 'create_agent' && r.agent_id && !targetBridged) {
        text = 'Agent created — connecting to Bridge… (do not retry create)';
        tone = 'intent-pending';
      } else {
        text = `${label} succeeded.`;
        tone = 'intent-ok';
      }
      break;
    case 'indeterminate':
      text = `${label} outcome unknown — check the roster before retrying.`;
      tone = 'intent-warn';
      break;
    case 'rejected':
    case 'expired':
      text = r.error ? `${label} failed: ${r.error}` : `${label} ${r.status}.`;
      tone = 'intent-error';
      break;
    default:
      text = `${label}: ${r.status}`;
  }

  bar.className = 'magnus-intent-bar ' + tone;
  const msg = document.createElement('span');
  msg.className = 'magnus-intent-msg';
  msg.textContent = text;
  bar.appendChild(msg);

  // If create/resurrect succeeded and the agent is now bridged, offer a one-tap jump to chat.
  // If it exists in the Magnus roster but isn't bridged yet (e.g. session capture pending),
  // offer direct inspection rather than prompting a duplicate create.
  if (r.status === 'applied' && targetAgent) {
    if (targetBridged && targetAgent.bridge_contact_id) {
      const targetId = targetAgent.bridge_contact_id;
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'magnus-intent-open';
      openBtn.textContent = 'Open chat →';
      openBtn.addEventListener('click', () => {
        magnus.activeIntent = null;
        renderIntentBar();
        navigateToThread(targetId);
      });
      bar.appendChild(openBtn);
    } else if (r.action === 'create_agent') {
      const inspectBtn = document.createElement('button');
      inspectBtn.type = 'button';
      inspectBtn.className = 'magnus-intent-open';
      inspectBtn.textContent = 'Inspect';
      inspectBtn.addEventListener('click', () => openAgentSheet(targetAgent));
      bar.appendChild(inspectBtn);
    }
  }

  bar.appendChild(makeIntentDismissBtn());
}

function makeIntentDismissBtn() {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'magnus-intent-dismiss';
  btn.setAttribute('aria-label', 'Dismiss status');
  btn.textContent = '✕';
  btn.addEventListener('click', () => {
    magnus.activeIntent = null;
    magnus.intentErrorText = null;
    renderIntentBar();
  });
  return btn;
}

/** @param {MagnusProvider} prov */
function populateCreateModels(prov) {
  const sel = /** @type {HTMLSelectElement | null} */ ($('magnus-create-model'));
  if (!sel) return;
  const modelsMap = magnus.snapshot.models || {};
  const list = Array.isArray(modelsMap[prov]) ? modelsMap[prov] : [];
  const defaultOpt = list.find((m) => m.default) || null;
  const saved = magnus.createModelByProvider[prov] || '';

  sel.textContent = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = defaultOpt ? `Default (${defaultOpt.label})` : 'Default (provider default)';
  sel.appendChild(def);

  for (const m of list) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.default ? `${m.label} ★` : m.label;
    sel.appendChild(opt);
  }
  if (saved && list.some((m) => m.id === saved)) {
    sel.value = saved;
  } else {
    sel.value = '';
    magnus.createModelByProvider[prov] = '';
  }
}

/** @param {MagnusProvider} prov */
function setCreateProvider(prov) {
  magnus.createProvider = prov;
  document.querySelectorAll('#magnus-create-providers .magnus-chip').forEach((el) => {
    const btn = /** @type {HTMLElement} */ (el);
    const on = btn.dataset.provider === prov;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  populateCreateModels(prov);
}

/** @param {string | Event} [preferredProjectId] @param {{allowedProjects?: MagnusProject[], title?: string}} [opts] */
function openCreateSheet(preferredProjectId, opts) {
  const sheet = $('magnus-create-sheet');
  const titleEl = $('magnus-create-title');
  const select = /** @type {HTMLSelectElement | null} */ ($('magnus-create-project'));
  const nameIn = /** @type {HTMLInputElement | null} */ ($('magnus-create-name'));
  const taskIn = /** @type {HTMLTextAreaElement | null} */ ($('magnus-create-task'));
  const errEl = $('magnus-create-error');
  const submitBtn = /** @type {HTMLButtonElement | null} */ ($('magnus-create-submit'));
  if (!sheet || !select || !nameIn || !taskIn || !errEl || !submitBtn) return;

  if (titleEl) {
    titleEl.textContent = (opts && opts.title) ? opts.title : 'New agent';
  }
  select.textContent = '';
  const sourceProjs = (opts && Array.isArray(opts.allowedProjects) && opts.allowedProjects.length)
    ? opts.allowedProjects
    : magnus.snapshot.projects;
  const sortedProjs = sourceProjs.slice().sort(sortProjects);
  for (const proj of sortedProjs) {
    const opt = document.createElement('option');
    opt.value = proj.id;
    opt.textContent = proj.name ? `${proj.name} (${shortDir(proj.directory)})` : shortDir(proj.directory);
    select.appendChild(opt);
  }
  const wantId = typeof preferredProjectId === 'string' ? preferredProjectId : magnus.projectFilter;
  if (wantId && sortedProjs.some((p) => p.id === wantId)) {
    select.value = wantId;
  }
  select.disabled = !!(opts && Array.isArray(opts.allowedProjects) && sortedProjs.length === 1);
  nameIn.value = '';
  taskIn.value = '';
  errEl.textContent = '';
  errEl.classList.add('hidden');
  magnus.createSubmitting = false;
  submitBtn.disabled = sortedProjs.length === 0;
  setCreateProvider(magnus.createProvider || 'claude');
  openModal(sheet, select.disabled ? nameIn : select);
}

function closeCreateSheet() {
  magnus.createSubmitting = false;
  closeModal($('magnus-create-sheet'));
}

/** @param {string} name */
function isSafeAgentName(name) {
  return !name || (name.length <= MAX_AGENT_NAME_CHARS && SAFE_AGENT_NAME_RE.test(name));
}

/** @param {SubmitEvent} e */
async function handleCreateSubmit(e) {
  e.preventDefault();
  if (magnus.createSubmitting) return;
  const select = /** @type {HTMLSelectElement | null} */ ($('magnus-create-project'));
  const nameIn = /** @type {HTMLInputElement | null} */ ($('magnus-create-name'));
  const taskIn = /** @type {HTMLTextAreaElement | null} */ ($('magnus-create-task'));
  const errEl = $('magnus-create-error');
  const submitBtn = /** @type {HTMLButtonElement | null} */ ($('magnus-create-submit'));
  if (!select || !nameIn || !taskIn || !errEl || !submitBtn) return;

  const showErr = (msg) => {
    errEl.textContent = msg;
    errEl.classList.remove('hidden');
  };

  const projectId = select.value;
  if (!projectId) { showErr('Choose a project first.'); return; }
  const name = nameIn.value.trim();
  if (!isSafeAgentName(name)) {
    showErr('Name must start with a letter or digit and use only letters, numbers, and hyphens (max 64 characters).');
    return;
  }
  const task = taskIn.value.trim();
  if (task && new TextEncoder().encode(task).length > MAX_INITIAL_TASK_BYTES) {
    showErr('Initial task exceeds the 8 KB limit.');
    return;
  }

  errEl.textContent = '';
  errEl.classList.add('hidden');
  magnus.createSubmitting = true;
  submitBtn.disabled = true;

  /** @type {Record<string, any>} */
  const args = { project_id: projectId, provider: magnus.createProvider };
  const modelSel = /** @type {HTMLSelectElement | null} */ ($('magnus-create-model'));
  const model = modelSel ? modelSel.value.trim() : '';
  if (model) args.model = model;
  if (name) args.name = name;
  if (task) args.initial_message = task;

  const result = await submitIntent('create_agent', args);
  magnus.createSubmitting = false;
  submitBtn.disabled = false;
  if (result.ok || result.ambiguous) {
    // On ambiguous transport loss, close the form and keep the exact persisted
    // outbound request in the recovery bar so the user cannot accidentally mint
    // a second client_id and duplicate the agent.
    closeCreateSheet();
    if (state.view === 'thread') {
      flashToast(result.ambiguous
        ? 'Agent start response lost — check status in Magnus before retrying'
        : `Starting ${magnus.createProvider} agent…`);
    }
  } else {
    showErr(result.error || 'Couldn’t start agent.');
  }
}

async function handleToggleDnd() {
  if (!magnus.snapshot.available || magnus.dndSubmitting) return;
  magnus.dndSubmitting = true;
  renderMagnus();
  const res = await submitIntent('toggle_dnd', { dnd: !magnus.snapshot.dnd });
  magnus.dndSubmitting = false;
  if (!res.ok) {
    magnus.activeIntent = null;
    magnus.intentErrorText = res.error || 'Couldn’t toggle DND.';
  }
  renderMagnus();
}

/* ---------- On-Demand Review Detail Reader ---------- */

/** @param {MagnusReviewSummary} rev */
function openReviewSheet(rev) {
  const sheet = $('magnus-review-sheet');
  const title = $('magnus-review-title');
  const roundsBar = $('magnus-review-rounds');
  const body = $('magnus-review-body');
  if (!sheet || !title || !roundsBar || !body) return;

  const reviewer = rev.reviewer_name || agentNameById(rev.reviewer_agent_id) || 'Review';
  title.textContent = rev.title ? `${reviewer} — ${rev.title}` : reviewer;
  roundsBar.classList.add('hidden');
  roundsBar.textContent = '';
  body.textContent = '';
  const loading = document.createElement('p');
  loading.className = 'magnus-detail-note';
  loading.textContent = 'Loading review…';
  body.appendChild(loading);

  magnus.openReviewId = rev.id;
  const gen = ++magnus.reviewReqGen;
  openModal(sheet, $('magnus-review-close'));
  void loadReviewDetail(rev.id, rev.latest_round > 0 ? rev.latest_round : null, gen);
}

/** @param {string} reviewId @param {number | null} roundNum @param {number} gen */
async function loadReviewDetail(reviewId, roundNum, gen) {
  const body = $('magnus-review-body');
  const roundsBar = $('magnus-review-rounds');
  const sheet = $('magnus-review-sheet');
  if (!body || !roundsBar || !sheet) return;

  const qs = roundNum ? '?round=' + encodeURIComponent(String(roundNum)) : '';
  const res = await boundedJSON('/api/magnus/reviews/' + encodeURIComponent(reviewId) + qs);
  if (gen !== magnus.reviewReqGen || sheet.classList.contains('hidden')) return;

  body.textContent = '';
  if (!res || !res.response) {
    renderDetailMessage(body, 'Couldn’t load review details.');
    return;
  }
  if (res.response.status === 404) {
    renderDetailMessage(body, 'Review not found.');
    return;
  }
  if (res.response.status === 503 || (res.data && res.data.available === false)) {
    renderDetailMessage(body, 'Magnus is unavailable right now — review details cannot be loaded.');
    return;
  }
  if (!res.response.ok || !res.data) {
    renderDetailMessage(body, 'Couldn’t load review details.');
    return;
  }

  /** @type {MagnusReviewDetail} */
  const detail = res.data;
  const rounds = Array.isArray(detail.rounds) ? detail.rounds : (detail.round ? [detail.round] : []);
  if (!rounds.length) {
    renderDetailMessage(body, 'No completed review rounds yet.');
    return;
  }

  const activeRound = (roundNum && rounds.find((r) => r.number === roundNum)) ||
    detail.round || rounds[rounds.length - 1];

  if (rounds.length > 1) {
    roundsBar.classList.remove('hidden');
    roundsBar.textContent = '';
    for (const r of rounds) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'magnus-chip' + (r.number === activeRound.number ? ' active' : '');
      btn.textContent = `Round ${r.number}`;
      btn.addEventListener('click', () => {
        const nextGen = ++magnus.reviewReqGen;
        void loadReviewDetail(reviewId, r.number, nextGen);
      });
      roundsBar.appendChild(btn);
    }
  } else {
    roundsBar.classList.add('hidden');
  }

  const meta = document.createElement('div');
  meta.className = 'magnus-card-meta';
  const bits = [`Round ${activeRound.number}`];
  if (activeRound.state) bits.push(activeRound.state);
  const age = relativeAge(activeRound.created_at);
  if (age) bits.push(age);
  meta.textContent = bits.join(' · ');
  body.appendChild(meta);

  if (Array.isArray(activeRound.findings) && activeRound.findings.length) {
    const lbl = document.createElement('div');
    lbl.className = 'sheet-label';
    lbl.textContent = `Findings (${activeRound.findings.length})`;
    body.appendChild(lbl);

    const list = document.createElement('div');
    list.className = 'magnus-findings';
    for (const f of activeRound.findings) {
      const card = document.createElement('div');
      card.className = 'magnus-finding';
      const head = document.createElement('div');
      head.className = 'magnus-card-top';
      if (f.severity) {
        const sev = document.createElement('span');
        sev.className = 'magnus-tag magnus-sev-' + String(f.severity).toLowerCase();
        sev.textContent = f.severity;
        head.appendChild(sev);
      }
      const ft = document.createElement('span');
      ft.className = 'magnus-finding-title';
      ft.textContent = f.title || 'Finding';
      head.appendChild(ft);
      if (f.status) {
        const st = document.createElement('span');
        st.className = 'magnus-tag';
        st.textContent = f.status;
        head.appendChild(st);
      }
      card.appendChild(head);
      if (f.body) {
        const fb = document.createElement('div');
        fb.className = 'magnus-finding-body';
        fb.appendChild(structuredMarkdown(f.body));
        card.appendChild(fb);
      }
      list.appendChild(card);
    }
    body.appendChild(list);
  }

  if (activeRound.markdown && activeRound.markdown.trim()) {
    const lbl = document.createElement('div');
    lbl.className = 'sheet-label';
    lbl.textContent = 'Notes';
    body.appendChild(lbl);
    const md = document.createElement('div');
    md.className = 'magnus-review-md';
    md.appendChild(structuredMarkdown(activeRound.markdown));
    body.appendChild(md);
  }
}

/** @param {HTMLElement} root @param {string} msg */
function renderDetailMessage(root, msg) {
  const p = document.createElement('p');
  p.className = 'magnus-detail-note';
  p.textContent = msg;
  root.appendChild(p);
}

export function closeMagnusSheets() {
  magnus.reviewReqGen++;
  magnus.openReviewId = null;
  magnus.createSubmitting = false;
  closeNavDrawer();
  closeModal($('magnus-create-sheet'));
  closeModal($('magnus-agent-sheet'));
  closeModal($('magnus-review-sheet'));
}

/* ---------- Wiring ----------
   Use document.getElementById at eval time (same pattern as settings.js):
   app.js imports this module before its own `export const $` initializes. */

document.getElementById('menu-btn')?.addEventListener('click', openNavDrawer);
document.getElementById('magnus-menu-btn')?.addEventListener('click', openNavDrawer);
document.getElementById('nav-close')?.addEventListener('click', closeNavDrawer);
document.getElementById('nav-backdrop')?.addEventListener('click', closeNavDrawer);

document.getElementById('nav-chats')?.addEventListener('click', () => {
  closeNavDrawer();
  navigateToList();
});

document.getElementById('nav-magnus')?.addEventListener('click', () => {
  closeNavDrawer();
  navigateToMagnus();
});

document.getElementById('tab-chats')?.addEventListener('click', () => {
  navigateToList();
});

document.getElementById('tab-magnus')?.addEventListener('click', () => {
  navigateToMagnus();
});

document.getElementById('thread-magnus-btn')?.addEventListener('click', () => {
  openMagnusAgentForContact(state.selected);
});

document.getElementById('nav-settings')?.addEventListener('click', () => {
  closeNavDrawer();
  document.getElementById('settings-btn')?.click();
});

document.getElementById('magnus-refresh')?.addEventListener('click', () => { void refreshMagnus(); });
document.getElementById('magnus-new-btn')?.addEventListener('click', () => openCreateSheet());
document.getElementById('magnus-dnd-pill')?.addEventListener('click', () => { void handleToggleDnd(); });
document.getElementById('magnus-create-close')?.addEventListener('click', closeCreateSheet);
document.getElementById('magnus-create-backdrop')?.addEventListener('click', closeCreateSheet);
document.getElementById('magnus-create-form')?.addEventListener('submit', (e) => {
  void handleCreateSubmit(/** @type {SubmitEvent} */ (e));
});
document.getElementById('magnus-create-providers')?.addEventListener('click', (e) => {
  const btn = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest('.magnus-chip'));
  if (!btn || !btn.dataset.provider) return;
  setCreateProvider(/** @type {MagnusProvider} */ (btn.dataset.provider));
});
document.getElementById('magnus-create-model')?.addEventListener('change', (e) => {
  const sel = /** @type {HTMLSelectElement} */ (e.target);
  magnus.createModelByProvider[magnus.createProvider] = sel.value || '';
});

document.getElementById('magnus-search')?.addEventListener('input', (e) => {
  magnus.query = /** @type {HTMLInputElement} */ (e.target).value || '';
  renderMagnus();
});

document.getElementById('magnus-filters')?.addEventListener('click', (e) => {
  const btn = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest('.magnus-chip'));
  if (!btn || !btn.dataset.filter) return;
  magnus.filter = /** @type {MagnusFilter} */ (btn.dataset.filter);
  renderMagnus();
});

document.getElementById('magnus-agent-close')?.addEventListener('click', () => closeModal($('magnus-agent-sheet')));
document.getElementById('magnus-agent-backdrop')?.addEventListener('click', () => closeModal($('magnus-agent-sheet')));
document.getElementById('magnus-review-close')?.addEventListener('click', () => {
  magnus.reviewReqGen++;
  magnus.openReviewId = null;
  closeModal($('magnus-review-sheet'));
});
document.getElementById('magnus-review-backdrop')?.addEventListener('click', () => {
  magnus.reviewReqGen++;
  magnus.openReviewId = null;
  closeModal($('magnus-review-sheet'));
});

document.addEventListener('keydown', (e) => {
  if (/** @type {KeyboardEvent} */ (e).key !== 'Escape') return;
  if (!$('magnus-create-sheet')?.classList.contains('hidden')) {
    closeCreateSheet();
  } else if (!$('magnus-review-sheet')?.classList.contains('hidden')) {
    magnus.reviewReqGen++;
    magnus.openReviewId = null;
    closeModal($('magnus-review-sheet'));
  } else if (!$('magnus-agent-sheet')?.classList.contains('hidden')) {
    closeModal($('magnus-agent-sheet'));
  } else if (!$('nav-drawer')?.classList.contains('hidden')) {
    closeNavDrawer();
  }
});
