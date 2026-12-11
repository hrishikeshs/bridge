'use strict';
/* Behaviour #3 — SSE handling.
   Injecting an 'attention' frame raises the card; 'approved'/'attention-clear'
   resolves it; a resolved card re-expands on tap; 'reply' appends a bubble;
   'reaction'/'status' FOLD (no bubble). The reconnect/heartbeat path loads
   without throwing. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./harness');

const PROMPT = 'Claude wants to run a command\n❯ 1. Yes\n  3. No, and tell Claude what to do differently';

test('explicit agent activity lasts for the turn and stops immediately', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  await h.sse({ type: 'typing', agent: 'vint', name: 'vint', active: true });
  assert.ok(h.qs('#feed .msg.typing'), 'animated activity bubble appears');
  assert.match(h.$('thread-status').textContent, /working/);

  await h.tick(8000); // legacy one-shot indicators expired after six seconds
  assert.ok(h.qs('#feed .msg.typing'), 'explicit turn activity survives the legacy pulse timeout');

  await h.sse({ id: 100, type: 'reply', agent: 'vint', name: 'vint', text: 'still checking', ts: '2026-07-07T10:00:00Z' });
  assert.ok(h.qs('#feed .msg.typing'), 'intermediate Codex commentary does not end the turn');

  await h.sse({ type: 'typing', agent: 'vint', name: 'vint', active: false });
  assert.equal(h.qs('#feed .msg.typing'), null, 'stop frame removes the indicator immediately');
  assert.doesNotMatch(h.$('thread-status').textContent, /working/);
});

test('roster working state restores activity after a PWA reconnect', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('ludwig'); // default roster: health=working

  assert.ok(h.qs('#feed .msg.typing'), 'authoritative roster restored the working bubble');
  assert.match(h.$('thread-status').textContent, /working/);
});

test('approval UI outranks activity and activity resumes after resolution', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  await h.sse({ type: 'typing', agent: 'vint', name: 'vint', active: true });
  await h.sse({ id: 100, type: 'attention', agent: 'vint', name: 'vint', text: PROMPT });
  assert.equal(h.qs('#feed .msg.typing'), null, 'working dots do not compete with approval');
  assert.match(h.$('thread-status').textContent, /waiting on you/);

  await h.sse({ id: 101, type: 'attention-clear', agent: 'vint', name: 'vint', text: '' });
  assert.ok(h.qs('#feed .msg.typing'), 'same active turn becomes visible after approval resolves');
  assert.match(h.$('thread-status').textContent, /working/);
});

test("'attention' frame raises the live approval card", async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  await h.sse({ id: 100, type: 'attention', agent: 'vint', name: 'vint', text: PROMPT });

  const card = h.qs('#feed .attention');
  assert.ok(card, 'attention card rendered');
  assert.equal(card.classList.contains('resolved'), false, 'live, not resolved');
  assert.ok(h.qs('#feed .keys .key-opt'), 'approval buttons present');
});

test("'approved' resolves the card (Approved from phone)", async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  await h.sse({ id: 100, type: 'attention', agent: 'vint', name: 'vint', text: PROMPT });
  await h.sse({ id: 101, type: 'approved', agent: 'vint', name: 'vint', text: '1' });

  const card = h.qs('#feed .attention');
  assert.equal(card.classList.contains('resolved'), true, 'card collapsed');
  assert.match(h.qs('#feed .attn-resolved').textContent, /Approved from phone/);
  assert.equal(h.qs('#feed .keys'), null, 'no live buttons once resolved');
  assert.doesNotMatch(h.$('thread-status').textContent, /waiting on you/, 'header clears immediately');
});

test("'attention-clear' resolves the card (Resolved)", async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  await h.sse({ id: 100, type: 'attention', agent: 'vint', name: 'vint', text: PROMPT });
  await h.sse({ id: 101, type: 'attention-clear', agent: 'vint', name: 'vint', text: '' });

  const card = h.qs('#feed .attention');
  assert.equal(card.classList.contains('resolved'), true);
  assert.match(h.qs('#feed .attn-resolved').textContent, /Resolved/);
  assert.doesNotMatch(h.$('thread-status').textContent, /waiting on you/, 'header clears immediately');
});

test('dedicated attention state outranks stale health and can re-raise', async (t) => {
  const h = await loadApp({
    status: {
      contacts: [
        { id: 'vint', name: 'vint', status: 'live', health: 'prompt', attention: false },
        { id: 'ludwig', name: 'ludwig', status: 'live', health: 'ok', attention: true },
      ],
      rooms: [], my_status: '', now: 1720000000, started: 1720000000,
    },
  });
  t.after(() => h.teardown());

  const ludwig = h.qsa('#contact-list .row').find((row) => row.textContent.includes('ludwig'));
  assert.match(ludwig.textContent, /needs your approval/, 'attention=true is visible even with health=ok');

  await h.openContact('vint');
  assert.doesNotMatch(h.$('thread-status').textContent, /waiting on you/,
    'stale health=prompt alone is not approval authority');

  await h.sse({ id: 100, type: 'attention', agent: 'vint', name: 'vint', text: PROMPT });
  await h.sse({ id: 101, type: 'approved', agent: 'vint', name: 'vint', text: '1' });
  await h.sse({ id: 102, type: 'attention', agent: 'vint', name: 'vint', text: PROMPT + '\nnew request' });
  assert.match(h.$('thread-status').textContent, /waiting on you/,
    'a genuinely new attention re-raises');
});

test('a resolved card re-expands on tap and shows the captured prompt', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  await h.sse({ id: 100, type: 'attention', agent: 'vint', name: 'vint', text: PROMPT });
  await h.sse({ id: 101, type: 'approved', agent: 'vint', name: 'vint', text: '1' });

  const card = h.qs('#feed .attention.resolved');
  assert.equal(card.classList.contains('expandable'), true, 'resolved card is expandable');
  const detail = h.qs('#feed .attn-detail');
  assert.equal(detail.classList.contains('hidden'), true, 'detail starts hidden');

  card.click();
  await h.flush();
  assert.equal(detail.classList.contains('hidden'), false, 'tap reveals the prompt snapshot');
  assert.match(detail.querySelector('.attn-detail-prompt').textContent, /wants to run a command/);

  card.click(); // tap again re-collapses
  await h.flush();
  assert.equal(detail.classList.contains('hidden'), true, 'tap again hides');
});

test("'reply' appends a message bubble", async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  const before = h.qsa('#feed .msg.reply').length;
  await h.sse({ id: 100, type: 'reply', agent: 'vint', name: 'vint', text: 'on it — pushing now', ts: '2026-07-07T10:00:00Z' });
  const after = h.qsa('#feed .msg.reply');
  assert.equal(after.length, before + 1, 'one reply bubble added');
  assert.match(after[after.length - 1].textContent, /on it — pushing now/);
});

test("terminal agent status stops activity and renders a human outcome", async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  await h.sse({ type: 'typing', agent: 'vint', name: 'vint', active: true });
  await h.sse({ id: 100, type: 'agent-status', agent: 'vint', name: 'vint', text: 'failed', ts: '2026-07-07T10:00:00Z' });

  assert.equal(h.qs('#feed .msg.typing'), null);
  assert.match(h.qs('#feed .agent-status').textContent, /turn failed/);
  assert.doesNotMatch(h.$('thread-status').textContent, /working/);
});

test("'reaction' folds onto the target bubble — no new message", async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  await h.sse({ id: 100, type: 'reply', agent: 'vint', name: 'vint', text: 'shipped', ts: '2026-07-07T10:00:00Z' });
  const msgsBefore = h.qsa('#feed .msg').length;

  await h.sse({ id: 101, type: 'reaction', agent: 'vint', target: 100, text: '👍' });

  assert.equal(h.qsa('#feed .msg').length, msgsBefore, 'reaction created no bubble');
  const badges = h.qsa('#feed .reactions .reaction').map((r) => r.textContent);
  assert.deepEqual(badges, ['👍'], 'reaction folded onto the bubble as a badge');
});

test("'status' folds into the header — no bubble", async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  const msgsBefore = h.qsa('#feed .msg').length;
  await h.sse({ id: 100, type: 'status', agent: 'vint', name: 'vint', text: 'brb lunch' });

  assert.equal(h.qsa('#feed .msg').length, msgsBefore, 'status created no bubble');
  assert.match(h.$('thread-status').textContent, /brb lunch/, 'away line folded into header');
});

test('a malformed SSE frame is ignored without poisoning later messages', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  h.es().emitMessage('{not-json');
  await h.flush();
  await h.sse({ id: 100, type: 'reply', agent: 'vint', name: 'vint', text: 'still alive' });
  assert.match(h.qs('#feed .msg.reply').textContent, /still alive/);
});

test('heartbeat marks connected; error triggers a reconnect that creates a new stream', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());

  const first = h.esInstances.length;
  await h.sseNamed('hb');
  assert.ok(h.qsa('.dot.on').length >= 1, 'hb keeps the connection dot lit');

  h.es().emitError();
  await h.flush();
  assert.equal(h.qsa('.dot.on').length, 0, 'error drops the connection dot');

  await h.tick(1000); // capped-backoff reconnect timer
  assert.equal(h.esInstances.length, first + 1, 'reconnect opened a fresh EventSource');
});
