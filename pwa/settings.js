// @ts-check — type-checked against ./types.d.ts (see tsconfig.json). Dev-only:
// `@ts-check` + JSDoc are comments the browser ignores, so nothing ships changes.
/* bridge — the settings sheet (+ the Focus toggle).
   Peeled out of app.js (round 2 of the ES-module split); behaviour unchanged.

   The gear's slide-up sheet — theme picker, wallpaper picker, "palette follows
   the sun" switch, the notification control, and the "my status" away line — plus
   the list-header Focus toggle. It imports the appearance setters/getters from
   ./appearance.js, the two notification entry points from ./notifications.js, and
   $/state from the core; toggleFocus re-renders the list, so renderList is
   imported back from the core too. renderMyStatus lives here (the sheet owns the
   away line) and is imported by the list module, which calls it from renderList.

   The event listeners (focus-btn / settings-btn / settings-close /
   settings-backdrop / notif-row / mystatus-*) wire at import time, the same
   startup point they occupied in app.js. That runs while the app.js↔settings.js
   ESM cycle is still evaluating — before the core's `$`/`state` bindings are
   live — so the wiring resolves nodes via document.getElementById directly ($ is
   exactly that alias) and the one eager setFocusButton() reads the persisted
   value straight from localStorage; every $/state use inside a handler runs
   later, once the bindings exist. */

'use strict';

import { $, state, renderList, openModal, closeModal, boundedJSON, api } from './app.js';
import {
  THEMES, THEME_INFO, currentTheme, setTheme,
  WALLPAPERS, WALLPAPER_NAMES, currentWallpaper, setWallpaper,
  paletteFollowsSun, setPaletteSun,
} from './appearance.js';
import { updatePushButton, setPushEnabled, pushUserOff } from './notifications.js';

// The gear opens a slide-up sheet: a theme picker (applies + persists on tap)
// and the notification control (state + enable flow, relocated from the gear).
// Focus toggle: filter the list to recent chats (applyFocus). A persisted UI
// preference mirrored on state.focus — the same shape as the theme/wallpaper.
export function setFocusButton() {
  const b = $('focus-btn');
  if (b) {
    b.classList.toggle('active', state.focus);
    b.setAttribute('aria-pressed', state.focus ? 'true' : 'false');
  }
}
export function toggleFocus() {
  state.focus = !state.focus;
  try { localStorage.setItem('focus', state.focus ? '1' : '0'); } catch (_) { /* live preference still works */ }
  setFocusButton();
  renderList();
}
document.getElementById('focus-btn').addEventListener('click', toggleFocus);
// Eager initial paint of the toggle. This fires during the ESM cycle, before the
// core's `state` binding is live, so it reads the persisted flag from
// localStorage directly (identical to state.focus, which the core seeds the same
// way) rather than through setFocusButton()/state.
{
  const b = document.getElementById('focus-btn');
  let active = false;
  try { active = localStorage.getItem('focus') === '1'; } catch (_) { /* storage unavailable */ }
  if (b) {
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}
document.getElementById('settings-btn').addEventListener('click', openSettings);
document.getElementById('settings-close').addEventListener('click', closeSettings);
document.getElementById('settings-backdrop').addEventListener('click', closeSettings);
document.addEventListener('keydown', (e) => {
  if (/** @type {KeyboardEvent} */ (e).key === 'Escape' &&
      !$('settings-sheet').classList.contains('hidden')) closeSettings();
});
document.getElementById('notif-row').addEventListener('click', async () => {
  // The row is a real switch now: flip to the opposite of the current state.
  // From 'default' permission the ON direction runs the iOS permission prompt
  // (which requires a user tap — this click is exactly that tap).
  const granted = ('Notification' in window) && Notification.permission === 'granted';
  await setPushEnabled(!(granted && !pushUserOff()));
  updatePushButton();
  renderNotifState();
});

// My status: the human's away line. 'change' fires on blur/Enter for a text
// input, so an edit saves when you leave the field; Enter blurs to commit it.
// The ✕ clears. Both POST /api/mystatus {text}; the daemon echoes a live
// 'mystatus' event so every open phone (and the next agent to reach out) syncs.
document.getElementById('mystatus-input').addEventListener('change', (e) => saveMyStatus(/** @type {HTMLInputElement} */ (e.target).value));
document.getElementById('mystatus-input').addEventListener('keydown', (e) => {
  if (/** @type {KeyboardEvent} */ (e).key === 'Enter') { e.preventDefault(); /** @type {HTMLInputElement} */ (e.target).blur(); }
});
// preventDefault on mousedown keeps the input focused when ✕ is tapped, so its
// blur doesn't fire a spurious 'change' (old value) that races the clear's POST.
document.getElementById('mystatus-clear').addEventListener('mousedown', (e) => e.preventDefault());
document.getElementById('mystatus-clear').addEventListener('click', () => { /** @type {HTMLInputElement} */ ($('mystatus-input')).value = ''; saveMyStatus(''); });

/** @param {string} text */
async function saveMyStatus(text) {
  // Mirror the daemon's clampAway: one line, capped — so the input and the
  // stored value never disagree (the daemon clamps again authoritatively).
  text = (text || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120);
  state.myStatus = text;
  /** @type {HTMLInputElement} */ ($('mystatus-input')).value = text;
  renderMyStatus();
  try {
    await fetch('/api/mystatus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  } catch (e) { /* offline — the daemon keeps its last value; a later edit retries */ }
}

/** @type {{enabled: boolean, rules: AutoApproveRule[]}} */
let lastAutoApproveState = { enabled: true, rules: [] };

export function openSettings() {
  renderThemeOptions();
  renderWallpaperOptions();
  renderPaletteSun();
  renderNotifState();
  renderAutoApproveSettings(lastAutoApproveState);
  void refreshAutoApproveSettings();
  /** @type {HTMLInputElement} */ ($('mystatus-input')).value = state.myStatus || '';
  openModal($('settings-sheet'), $('settings-close'));
}

async function refreshAutoApproveSettings() {
  const res = await boundedJSON('/api/auto-approve');
  if (!res || !res.response || !res.response.ok || !res.data) return;
  lastAutoApproveState = {
    enabled: res.data.enabled !== false,
    rules: Array.isArray(res.data.rules) ? res.data.rules : [],
  };
  syncRevokedRuleSet(lastAutoApproveState.rules);
  if (!$('settings-sheet').classList.contains('hidden')) {
    renderAutoApproveSettings(lastAutoApproveState);
  }
}

/** @param {AutoApproveRule[]} rules */
function syncRevokedRuleSet(rules) {
  if (!state.revokedRuleIds) state.revokedRuleIds = new Set();
  const activeIds = new Set();
  for (const r of rules) {
    if (r.enabled) {
      activeIds.add(r.id);
      state.revokedRuleIds.delete(r.id);
    } else {
      state.revokedRuleIds.add(r.id);
    }
  }
  for (const e of state.events) {
    if (e.type === 'auto-approved' && e.rule_id && !activeIds.has(e.rule_id)) {
      state.revokedRuleIds.add(e.rule_id);
    }
  }
}

/** @param {any} payload */
async function mutateAutoApprove(payload) {
  const res = await api('/api/auto-approve', payload);
  if (!res || !res.ok) return;
  const data = await res.json().catch(() => null);
  if (!data) return;
  lastAutoApproveState = {
    enabled: data.enabled !== false,
    rules: Array.isArray(data.rules) ? data.rules : [],
  };
  syncRevokedRuleSet(lastAutoApproveState.rules);
  renderAutoApproveSettings(lastAutoApproveState);
}

/** @param {{enabled: boolean, rules: AutoApproveRule[]}} snap */
function renderAutoApproveSettings(snap) {
  const box = $('autoapprove-settings');
  if (!box) return;
  box.innerHTML = '';

  const on = snap.enabled !== false;
  const master = document.createElement('button');
  master.type = 'button';
  master.id = 'autoapprove-master-toggle';
  master.className = 'sheet-row toggle-row';
  master.setAttribute('role', 'switch');
  master.setAttribute('aria-checked', on ? 'true' : 'false');

  const lbl = document.createElement('span');
  lbl.className = 'toggle-label';
  lbl.textContent = 'Auto-approve learned safe prompts';

  const sw = document.createElement('span');
  sw.className = on ? 'toggle on' : 'toggle';
  const knob = document.createElement('span');
  knob.className = 'toggle-knob';
  sw.appendChild(knob);

  master.appendChild(lbl);
  master.appendChild(sw);
  master.onclick = () => {
    void mutateAutoApprove({ action: 'set_enabled', enabled: !on });
  };
  box.appendChild(master);

  const hint = document.createElement('div');
  hint.className = 'aa-settings-hint';
  hint.textContent = 'Learns safe read/test commands per project after 2 approvals (never destructive, network, or chained shell commands).';
  box.appendChild(hint);

  const rules = Array.isArray(snap.rules) ? snap.rules : [];
  if (!rules.length) {
    const empty = document.createElement('div');
    empty.className = 'aa-settings-hint aa-empty';
    empty.textContent = 'No learned rules yet.';
    box.appendChild(empty);
    return;
  }

  const list = document.createElement('div');
  list.className = 'aa-rule-list';
  for (const r of rules) {
    const row = document.createElement('div');
    row.className = 'aa-rule-row' + (r.enabled ? '' : ' paused');

    const info = document.createElement('div');
    info.className = 'aa-rule-info';
    const pat = document.createElement('span');
    pat.className = 'aa-rule-pattern';
    pat.textContent = r.label || r.pattern;
    const meta = document.createElement('span');
    meta.className = 'aa-rule-meta';
    meta.textContent = (r.project_name || 'project') + ' · ' + (r.auto_count || 0) + '× auto' +
      (r.enabled ? '' : ' · paused');
    info.appendChild(pat);
    info.appendChild(meta);
    row.appendChild(info);

    const actions = document.createElement('div');
    actions.className = 'aa-rule-actions';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'aa-rule-btn';
    toggleBtn.dataset.aaToggle = r.id;
    toggleBtn.textContent = r.enabled ? 'Pause' : 'Resume';
    toggleBtn.onclick = () => {
      void mutateAutoApprove({ action: 'toggle_rule', rule_id: r.id });
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'aa-rule-btn';
    delBtn.dataset.aaDelete = r.id;
    delBtn.setAttribute('aria-label', 'Delete rule ' + (r.label || r.pattern));
    delBtn.textContent = '✕';
    delBtn.onclick = () => {
      void mutateAutoApprove({ action: 'delete_rule', rule_id: r.id });
    };

    actions.appendChild(toggleBtn);
    actions.appendChild(delBtn);
    row.appendChild(actions);
    list.appendChild(row);
  }
  box.appendChild(list);

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.id = 'autoapprove-clear-btn';
  clearBtn.className = 'aa-clear-btn';
  clearBtn.textContent = 'Clear all learned rules';
  clearBtn.onclick = () => {
    void mutateAutoApprove({ action: 'clear_all' });
  };
  box.appendChild(clearBtn);
}

function renderWallpaperOptions() {
  const box = $('wallpaper-options');
  const active = currentWallpaper();
  box.innerHTML = '';
  for (const key of WALLPAPERS) {
    const row = document.createElement('button');
    row.className = 'theme-row';
    row.setAttribute('aria-pressed', key === active ? 'true' : 'false');
    const name = document.createElement('span');
    name.className = 'theme-name';
    name.textContent = WALLPAPER_NAMES[key];
    const check = document.createElement('span');
    check.className = 'check';
    check.textContent = key === active ? '✓' : '';
    row.appendChild(name);
    row.appendChild(check);
    row.onclick = () => { setWallpaper(key); renderWallpaperOptions(); };
    box.appendChild(row);
  }
}

// "Palette follows the sun" — a single on/off switch. The drift only touches
// the Golden Hour palette, so the control is shown ONLY under that theme (the
// whole section hides otherwise; the CSS scoping would make it inert there
// anyway). role="switch" + aria-checked so it reads as a toggle to VoiceOver.
function renderPaletteSun() {
  const section = $('palette-sun-section');
  const box = $('palette-sun-options');
  const golden = currentTheme() === 'golden-hour';
  section.classList.toggle('hidden', !golden);
  box.textContent = '';
  if (!golden) return;

  const on = paletteFollowsSun();
  const row = document.createElement('button');
  row.className = 'sheet-row toggle-row';
  row.setAttribute('role', 'switch');
  row.setAttribute('aria-checked', on ? 'true' : 'false');

  const label = document.createElement('span');
  label.className = 'toggle-label';
  label.textContent = 'Palette follows the sun';

  const sw = document.createElement('span');
  sw.className = on ? 'toggle on' : 'toggle';
  const knob = document.createElement('span');
  knob.className = 'toggle-knob';
  sw.appendChild(knob);

  row.appendChild(label);
  row.appendChild(sw);
  row.onclick = () => { setPaletteSun(!paletteFollowsSun()); renderPaletteSun(); };
  box.appendChild(row);
}

function closeSettings() {
  closeModal($('settings-sheet'));
}

function renderThemeOptions() {
  const box = $('theme-options');
  const active = currentTheme();
  box.innerHTML = '';
  for (const key of THEMES) {
    const info = THEME_INFO[key];
    const row = document.createElement('button');
    row.className = 'theme-row';
    row.setAttribute('aria-pressed', key === active ? 'true' : 'false');

    const name = document.createElement('span');
    name.className = 'theme-name';
    name.textContent = info.name;

    const strip = document.createElement('span');
    strip.className = 'swatches';
    for (const c of info.swatches) {
      const sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = c;   // CSSOM write — allowed by the style-src CSP
      strip.appendChild(sw);
    }

    const check = document.createElement('span');
    check.className = 'check';
    check.textContent = key === active ? '✓' : '';

    row.appendChild(name);
    row.appendChild(strip);
    row.appendChild(check);
    // Re-render the palette-sun control too: it appears only under Golden Hour.
    row.onclick = () => { setTheme(key); renderThemeOptions(); renderPaletteSun(); };
    box.appendChild(row);
  }
}

// The notifications row is a live switch (was: enable-once, then inert — the
// one-way flow meant "On" could never become "Off" again). Two states stay
// text-only and disabled because JS genuinely cannot act on them: no push
// support, and an OS-level denial (only iOS Settings can undo that). The
// switch itself mirrors renderPaletteSun's toggle markup.
function renderNotifState() {
  const el = $('notif-state');
  const row = /** @type {HTMLButtonElement} */ ($('notif-row'));
  const supported = 'Notification' in window &&
    'serviceWorker' in navigator && 'PushManager' in window;
  const oldToggle = row.querySelector('.toggle');
  if (oldToggle) oldToggle.remove();
  row.classList.remove('toggle-row');
  row.removeAttribute('role');
  row.removeAttribute('aria-checked');
  if (!supported) {
    el.textContent = 'Notifications · not supported here';
    row.disabled = true;
    return;
  }
  if (Notification.permission === 'denied') {
    el.textContent = 'Notifications · blocked in iOS Settings';
    row.disabled = true;
    return;
  }
  // 'granted' and 'default' both render the switch: ON = granted and not
  // user-disabled; tapping ON from 'default' runs the permission prompt.
  const on = Notification.permission === 'granted' && !pushUserOff();
  el.textContent = 'Notifications';
  row.disabled = false;
  row.classList.add('toggle-row');
  row.setAttribute('role', 'switch');
  row.setAttribute('aria-checked', on ? 'true' : 'false');
  const sw = document.createElement('span');
  sw.className = on ? 'toggle on' : 'toggle';
  const knob = document.createElement('span');
  knob.className = 'toggle-knob';
  sw.appendChild(knob);
  row.appendChild(sw);
}

// The subtle "You: <status>" line under the list header — your own away line,
// shown only when set. It mirrors exactly what an agent hears the moment it
// messages you (the daemon's AIM auto-responder). Rendered from renderList (the
// single hook every roster/status change already flows through) so it stays in
// sync without scattering calls.
export function renderMyStatus() {
  const el = $('my-status');
  if (!el) return;
  const t = state.myStatus || '';
  el.textContent = t ? 'You: ' + t : '';
  el.classList.toggle('hidden', !t);
}
