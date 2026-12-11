'use strict';
/* Behaviour #4 — permission card.
   promptOptions parses the dialog's numbered options; each approve button sends
   the correct BARE key to /api/approve; the deny path points the composer at
   the guidance ("what to do differently") input. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./harness');

const PROMPT = [
  'Claude wants to run: rm -rf /tmp/x',
  'Do you want to proceed?',
  '❯ 1. Yes',
  "  2. Yes, and don't ask again this session",
  '  3. No, and tell Claude what to do differently',
].join('\n');

function keyButton(h, prefix) {
  return h.qsa('#feed .keys .key-opt').find((b) => b.textContent.startsWith(prefix));
}

async function raiseCard(h) {
  await h.openContact('vint');
  await h.sse({ id: 100, type: 'attention', agent: 'vint', name: 'vint', text: PROMPT });
}

test('parses the dialog options into labelled buttons plus Esc', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await raiseCard(h);

  const labels = h.qsa('#feed .keys .key-opt').map((b) => b.textContent);
  assert.deepEqual(labels, [
    '1. Yes',
    "2. Yes, and don't ask again this session",
    '3. No, and tell Claude what to do differently',
    '⎋ Esc',
  ]);
  // the "No…" option carries the deny styling hook
  assert.equal(keyButton(h, '3.').classList.contains('deny'), true);
});

test('approve buttons POST the correct bare key', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await raiseCard(h);

  await h.click(keyButton(h, '1.'));
  assert.deepEqual(h.lastCallTo('/api/approve').body, { agent: 'vint', key: '1' });

  await h.click(keyButton(h, '2.'));
  assert.deepEqual(h.lastCallTo('/api/approve').body, { agent: 'vint', key: '2' });

  await h.click(h.qs('#feed .keys .key-opt.esc'));
  assert.deepEqual(h.lastCallTo('/api/approve').body, { agent: 'vint', key: 'esc' });
});

test('the deny path sends key 3 AND opens the guidance composer', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await raiseCard(h);

  await h.click(keyButton(h, '3.'));
  assert.deepEqual(h.lastCallTo('/api/approve').body, { agent: 'vint', key: '3' }, 'bare key on the wire is still 3');
  assert.match(h.$('msg-input').placeholder, /what to do differently/i, 'composer redirected to guidance');
});

test('fallback: an unparseable prompt still offers Yes/No/Esc with the canonical keys', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  await h.sse({ id: 100, type: 'attention', agent: 'vint', name: 'vint', text: 'A prompt with no numbered options at all.' });

  const labels = h.qsa('#feed .keys .key-opt').map((b) => b.textContent);
  assert.deepEqual(labels, ['1. Yes', '3. No', '⎋ Esc']);

  await h.click(keyButton(h, '1.'));
  assert.equal(h.lastCallTo('/api/approve').body.key, '1');
});

test('parses Codex › cursor options including option 1', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  const codexPrompt = [
    '  $ brew install node',
    '',
    '› 1. Yes, proceed (y)',
    '  2. Yes, and don\'t ask again for commands that start with `brew install node` (p)',
    '  3. No, and tell Codex what to do differently (esc)',
    '',
    '  Press enter to confirm or esc to cancel',
  ].join('\n');
  await h.sse({ id: 101, type: 'attention', agent: 'vint', name: 'vint', text: codexPrompt });

  const labels = h.qsa('#feed .keys .key-opt').map((b) => b.textContent);
  assert.deepEqual(labels, [
    '1. Yes, proceed (y)',
    '2. Yes, and don\'t ask again for commands that start with `brew install node` (p)',
    '3. No, and tell Codex what to do differently (esc)',
    '⎋ Esc',
  ]);
  await h.click(keyButton(h, '1.'));
  assert.deepEqual(h.lastCallTo('/api/approve').body, { agent: 'vint', key: '1' });
});

test('parses Antigravity > cursor 4-option command prompt and sends key 4 on deny', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  const agyPrompt = [
    'Earlier plan in scrollback:',
    '  1. Inspect logs',
    '  2. Patch prompt parser',
    '',
    'Requesting permission for:',
    '   echo hello_prompt_test',
    '',
    'Run this command?',
    '> 1. Yes, run command',
    "  2. Yes, and always allow in this conversation for commands that start with 'echo'",
    "  3. Yes, and always allow for commands that start with 'echo' (Persist to settings.json)",
    '  4. No, cancel',
    '',
    '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command',
    '   ',
    '   ',
  ].join('\n');
  await h.sse({ id: 102, type: 'attention', agent: 'vint', name: 'vint', text: agyPrompt });

  const labels = h.qsa('#feed .keys .key-opt').map((b) => b.textContent);
  assert.deepEqual(labels, [
    '1. Yes, run command',
    "2. Yes, and always allow in this conversation for commands that start with 'echo'",
    "3. Yes, and always allow for commands that start with 'echo' (Persist to settings.json)",
    '4. No, cancel',
    '⎋ Esc',
  ]);
  assert.equal(keyButton(h, '4.').classList.contains('deny'), true);
  await h.click(keyButton(h, '4.'));
  assert.deepEqual(h.lastCallTo('/api/approve').body, { agent: 'vint', key: '4' });
});

test('parses Antigravity unnumbered folder-trust prompt', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  const agyTrust = [
    'Do you trust the contents of this project?',
    '> Yes, I trust this folder',
    '  No, exit',
    '  ↑/↓ Navigate · enter Confirm',
  ].join('\n');
  await h.sse({ id: 103, type: 'attention', agent: 'vint', name: 'vint', text: agyTrust });

  const labels = h.qsa('#feed .keys .key-opt').map((b) => b.textContent);
  assert.deepEqual(labels, ['Yes, I trust this folder', 'No, exit', '⎋ Esc']);
  await h.click(keyButton(h, 'Yes,'));
  assert.deepEqual(h.lastCallTo('/api/approve').body, { agent: 'vint', key: 'y' });
});
