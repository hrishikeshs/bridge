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
} from './app.js';
import { richText } from './textformat.js';

const SCHEMA_VERSION = 1;

/** @typedef {'all' | 'active' | 'stopped' | 'archived' | 'reviews'} MagnusFilter */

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
  reviewReqGen: 0,
  /** @type {string | null} */
  openReviewId: null,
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
  };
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
  if (chats) {
    const onChats = state.view === 'list' || state.view === 'thread';
    chats.classList.toggle('active', onChats);
    if (onChats) chats.setAttribute('aria-current', 'page');
    else chats.removeAttribute('aria-current');
  }
  if (mag) {
    const onMagnus = state.view === 'magnus';
    mag.classList.toggle('active', onMagnus);
    if (onMagnus) mag.setAttribute('aria-current', 'page');
    else mag.removeAttribute('aria-current');
  }
  updateDrawerBadge();
}

function updateDrawerBadge() {
  const badge = $('nav-magnus-badge');
  const meta = $('nav-magnus-meta');
  const snap = magnus.snapshot;
  if (badge) {
    if (!magnus.loaded || !snap.available) {
      badge.classList.add('hidden');
      badge.textContent = '';
      badge.classList.remove('attn');
    } else if (snap.attention_count > 0) {
      badge.textContent = '! ' + snap.attention_count;
      badge.classList.add('attn');
      badge.classList.remove('hidden');
    } else {
      const activeCount = snap.agents.filter(isActiveAgent).length;
      if (activeCount > 0) {
        badge.textContent = String(activeCount);
        badge.classList.remove('attn', 'hidden');
      } else {
        badge.classList.add('hidden');
        badge.textContent = '';
      }
    }
  }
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

/* ---------- Rendering ---------- */

export function renderMagnus() {
  updateDrawerBadge();
  const snap = magnus.snapshot;

  const dndPill = $('magnus-dnd-pill');
  if (dndPill) dndPill.classList.toggle('hidden', !snap.available || !snap.dnd);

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
  const active = snap.agents.filter((a) => isActiveAgent(a) && matchesAgentQuery(q, a));
  const stopped = snap.agents.filter((a) => isStoppedAgent(a) && matchesAgentQuery(q, a));
  const archived = snap.agents.filter((a) => isArchivedAgent(a) && matchesAgentQuery(q, a));
  const reviews = snap.reviews.filter((r) => matchesReviewQuery(q, r));

  if (magnus.filter === 'active') {
    renderAgentSection(content, 'Active conversations', active, q ? 'No matching active agents.' : 'No active agents.');
    return;
  }
  if (magnus.filter === 'stopped') {
    renderAgentSection(content, 'Stopped conversations', stopped, q ? 'No matching stopped agents.' : 'No stopped agents.');
    return;
  }
  if (magnus.filter === 'archived') {
    renderAgentSection(content, 'Archived conversations', archived, q ? 'No matching archived agents.' : 'No archived agents.');
    return;
  }
  if (magnus.filter === 'reviews') {
    renderReviewSection(content, 'Reviews', reviews, q ? 'No matching reviews.' : 'No reviews yet.');
    return;
  }

  // 'all' view: scannable stacked sections mirroring *magnus*
  if (active.length) renderAgentSection(content, 'Active', active, '');
  if (stopped.length) renderAgentSection(content, 'Stopped', stopped, '');
  if (reviews.length) renderReviewSection(content, 'Reviews', reviews, '');
  if (archived.length) renderAgentSection(content, 'Archived', archived, '');

  if (!q && snap.projects.length) {
    renderProjectSection(content, snap.projects);
  }

  if (!content.childNodes.length) {
    const empty = document.createElement('p');
    empty.className = 'magnus-empty';
    empty.textContent = q ? 'Nothing matches your search.' : 'No Magnus conversations yet.';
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

/** @param {HTMLElement} root @param {MagnusProject[]} projects */
function renderProjectSection(root, projects) {
  const sec = document.createElement('section');
  sec.className = 'magnus-section';
  const h = document.createElement('h2');
  h.className = 'magnus-section-title';
  h.textContent = `Projects (${projects.length})`;
  sec.appendChild(h);

  const list = document.createElement('div');
  list.className = 'magnus-cards';
  for (const proj of projects) {
    const card = document.createElement('div');
    card.className = 'magnus-card magnus-project-card';

    const top = document.createElement('div');
    top.className = 'magnus-card-top';
    const name = document.createElement('span');
    name.className = 'magnus-card-name';
    name.textContent = proj.name || shortDir(proj.directory);
    top.appendChild(name);

    const counts = document.createElement('span');
    counts.className = 'magnus-tag';
    counts.textContent = `${proj.active_count}/${proj.agent_count} active`;
    top.appendChild(counts);

    if (proj.attention_count > 0) {
      const attn = document.createElement('span');
      attn.className = 'magnus-tag magnus-tag-attn';
      attn.textContent = `! ${proj.attention_count}`;
      top.appendChild(attn);
    }
    card.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'magnus-card-meta';
    const parts = [shortDir(proj.directory)];
    if (proj.coord && proj.coord.available) {
      parts.push(`coord: ${proj.coord.active_work_count} active · ${proj.coord.decision_count} decisions · ${proj.coord.discovery_count} notes`);
    }
    meta.textContent = parts.filter(Boolean).join(' · ');
    card.appendChild(meta);
    list.appendChild(card);
  }
  sec.appendChild(list);
  root.appendChild(sec);
}

/* ---------- Agent Detail Sheet ---------- */

/** @param {MagnusAgent} agent */
function openAgentSheet(agent) {
  const sheet = $('magnus-agent-sheet');
  const title = $('magnus-agent-title');
  const body = $('magnus-agent-body');
  if (!sheet || !title || !body) return;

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
  if (canChat && agent.bridge_contact_id) {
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
  } else {
    const note = document.createElement('p');
    note.className = 'magnus-detail-note';
    note.textContent = agent.status === 'purged'
      ? 'Archived conversation (read-only in Phase 1). Resurrect & lifecycle actions arrive in Phase 2.'
      : 'Not currently bridged to a live chat thread.';
    body.appendChild(note);
  }

  openModal(sheet, $('magnus-agent-close'));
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
        fb.appendChild(richText(f.body));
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
    md.appendChild(richText(activeRound.markdown));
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
  closeNavDrawer();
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

document.getElementById('nav-settings')?.addEventListener('click', () => {
  closeNavDrawer();
  document.getElementById('settings-btn')?.click();
});

document.getElementById('magnus-refresh')?.addEventListener('click', () => { void refreshMagnus(); });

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
  if (!$('magnus-review-sheet')?.classList.contains('hidden')) {
    magnus.reviewReqGen++;
    magnus.openReviewId = null;
    closeModal($('magnus-review-sheet'));
  } else if (!$('magnus-agent-sheet')?.classList.contains('hidden')) {
    closeModal($('magnus-agent-sheet'));
  } else if (!$('nav-drawer')?.classList.contains('hidden')) {
    closeNavDrawer();
  }
});
