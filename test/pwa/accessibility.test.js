'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, defaultStatus } = require('./harness');

test('primary controls, status regions, and dialogs expose accessible semantics', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());

  for (const id of ['pair-code', 'settings-btn', 'back-btn', 'stop-btn',
    'attach-remove', 'attach-btn', 'msg-input', 'send-btn', 'mystatus-input',
    'mystatus-clear']) {
    assert.ok(h.$(id).getAttribute('aria-label'), id + ' has an accessible name');
  }
  for (const id of ['conn-banner', 'thread-status', 'select-count']) {
    assert.equal(h.$(id).getAttribute('aria-live'), 'polite', id + ' announces changes');
  }
  for (const id of ['action-sheet', 'forward-sheet', 'settings-sheet']) {
    assert.equal(h.$(id).getAttribute('role'), 'dialog', id + ' is identified as a dialog');
    assert.equal(h.$(id).getAttribute('aria-modal'), 'true');
  }
});

test('Focus exposes pressed state and Settings restores focus after Escape', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());

  assert.equal(h.$('focus-btn').getAttribute('aria-pressed'), 'false');
  await h.click('focus-btn');
  assert.equal(h.$('focus-btn').getAttribute('aria-pressed'), 'true');

  h.$('settings-btn').focus();
  await h.click('settings-btn');
  await h.tick(20);
  assert.equal(h.document.activeElement, h.$('settings-close'), 'dialog receives initial focus');
  const esc = new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
  h.document.dispatchEvent(esc);
  await h.flush();
  assert.equal(h.$('settings-sheet').classList.contains('hidden'), true, 'Escape closes Settings');
  assert.equal(h.document.activeElement, h.$('settings-btn'), 'focus returns to the trigger');
});

test('connection dots expose live connected state without relying on color', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  assert.equal(h.$('conn-dot').getAttribute('aria-label'), 'Connected');
  h.es().emitError();
  await h.flush();
  assert.equal(h.$('conn-dot').getAttribute('aria-label'), 'Disconnected');
  assert.equal(h.$('conn-dot2').getAttribute('aria-label'), 'Disconnected');
});

test('modal focus is trapped and background views are inert', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.click('settings-btn');
  await h.tick(20);
  assert.equal(h.$('list-view').inert, true);
  assert.equal(h.$('thread-view').inert, true);
  assert.equal(h.$('enable-push').inert, true, 'shared push affordance is also outside the modal tree');

  const controls = h.qsa('#settings-sheet button:not(:disabled), #settings-sheet input:not(:disabled)')
    .filter((el) => !el.closest('.hidden'));
  controls.at(-1).focus();
  h.document.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  assert.equal(h.document.activeElement, controls[0], 'Tab wraps inside the dialog');
  h.document.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
  assert.equal(h.document.activeElement, controls.at(-1), 'Shift-Tab wraps inside the dialog');

  await h.click('settings-close');
  assert.equal(h.$('list-view').inert, false);
  assert.equal(h.$('enable-push').inert, false);
});

test('compact confirmation focuses an action and Escape restores the gauge', async (t) => {
  const status = defaultStatus();
  status.contacts[0].context_pct = 82;
  const h = await loadApp({ status });
  t.after(() => h.teardown());
  await h.openContact('vint');
  h.$('ctx-gauge').focus();
  await h.click('ctx-gauge');
  await h.tick(20);
  assert.equal(h.document.activeElement, h.$('ctx-confirm-ok'));
  h.document.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await h.flush();
  assert.equal(h.$('ctx-confirm').classList.contains('hidden'), true);
  assert.equal(h.document.activeElement, h.$('ctx-gauge'));
});

test('thread navigation moves focus to the heading and restores the originating row', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  assert.equal(h.document.activeElement, h.$('thread-name'));

  h.win.history.replaceState({}, '', '#/');
  h.win.dispatchEvent(new h.win.PopStateEvent('popstate'));
  await h.tick(20);
  assert.equal(h.document.activeElement.dataset.contactId, 'vint');
});

test('selection mode exposes keyboard checkbox semantics', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  await h.sse({ id: 501, type: 'reply', agent: 'vint', name: 'vint', text: 'select me', ts: '2026-07-10T18:00:00Z' });
  let bubble = h.qs('#feed .msg.reply');
  h.dispatch('contextmenu', bubble);
  await h.flush();
  await h.click('action-select');
  await h.tick(0);
  bubble = h.qs('#feed .msg.reply');
  assert.equal(bubble.getAttribute('role'), 'checkbox');
  assert.equal(bubble.getAttribute('aria-checked'), 'true');
  assert.equal(h.document.activeElement, bubble, 'selection entry focuses the seeded checkbox');
  bubble.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  await h.flush();
  await h.tick(0);
  bubble = h.qs('#feed .msg.reply');
  assert.equal(bubble.getAttribute('aria-checked'), 'false');
  assert.equal(h.document.activeElement, bubble, 'replacement checkbox retains keyboard focus');
});

test('compact confirmation closes through browser and service-worker navigation', async (t) => {
  const status = defaultStatus();
  status.contacts[0].context_pct = 82;
  const h = await loadApp({ status });
  t.after(() => h.teardown());
  await h.openContact('vint');
  await h.click('ctx-gauge');
  assert.equal(h.$('ctx-confirm').classList.contains('hidden'), false);
  h.win.history.replaceState({}, '', '#/');
  h.win.dispatchEvent(new h.win.PopStateEvent('popstate'));
  await h.tick(20);
  assert.equal(h.$('ctx-confirm').classList.contains('hidden'), true);
  assert.equal(h.$('list-view').inert, false);

  await h.openContact('vint');
  await h.click('ctx-gauge');
  await h.swMessage({ type: 'open-contact', contact: 'ludwig' });
  assert.equal(h.$('ctx-confirm').classList.contains('hidden'), true);
  assert.equal(h.$('thread-name').textContent, 'ludwig');
  assert.equal(h.$('thread-view').inert, false);
});

test('one live inbound reply is announced, while initial history is silent', async (t) => {
  const history = [{ id: 500, type: 'reply', agent: 'vint', name: 'vint', text: 'old history', ts: '2026-07-10T17:00:00Z' }];
  const h = await loadApp({ history });
  t.after(() => h.teardown());
  await h.openContact('vint');
  assert.equal(h.$('message-announcer').textContent, '', 'history render did not announce');
  await h.sse({ id: 501, type: 'reply', agent: 'vint', name: 'vint', text: 'new live reply', ts: '2026-07-10T18:00:00Z' });
  assert.equal(h.$('message-announcer').textContent, 'vint: new live reply');
});

test('unchanged thread status is not rewritten on every event', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  let mutations = 0;
  const observer = new h.win.MutationObserver(() => { mutations++; });
  observer.observe(h.$('thread-status'), { childList: true, characterData: true, subtree: true });
  await h.sse({ id: 600, type: 'status', agent: 'vint', text: 'brb', ts: '2026-07-10T18:00:00Z' });
  mutations = 0;
  await h.sse({ id: 601, type: 'status', agent: 'vint', text: 'brb', ts: '2026-07-10T18:01:00Z' });
  assert.equal(mutations, 0, 'identical live-region text was not assigned again');
  observer.disconnect();
});
