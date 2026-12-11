'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./harness');

test('Live Terminal Peek button is visible only for live direct contacts', async () => {
  const h = await loadApp();
  try {
    // Live contact -> button shown
    await h.openContact('vint');
    assert.equal(h.$('term-btn').classList.contains('hidden'), false);

    // Back to list -> open offline contact -> button hidden
    await h.click('back-btn');
    await h.openContact('marvin');
    assert.equal(h.$('term-btn').classList.contains('hidden'), true);

    // Back to list -> open room -> button hidden
    await h.click('back-btn');
    await h.openContact('#crew');
    assert.equal(h.$('term-btn').classList.contains('hidden'), true);
  } finally {
    h.teardown();
  }
});

test('Live Terminal Peek opens sheet, loads /api/screen, refreshes, and closes cleanly', async () => {
  let fetches = 0;
  const h = await loadApp({
    handlers: {
      '/api/screen': (call) => {
        fetches++;
        assert.match(call.url, /agent=vint/);
        return {
          status: 200,
          body: {
            agent: 'vint',
            name: 'vint',
            status: 'live',
            provider: 'agy',
            screen: fetches === 1 ? 'line 1\nline 2' : 'line 1\nline 2\nline 3 (refreshed)',
          },
        };
      },
    },
  });
  try {
    await h.openContact('vint');
    await h.click('term-btn');
    await h.flush();

    assert.equal(h.$('term-sheet').classList.contains('hidden'), false);
    assert.equal(h.$('term-title').textContent, 'vint · agy');
    assert.equal(h.$('term-output').textContent, 'line 1\nline 2');
    assert.equal(fetches, 1);

    // Refresh re-fetches /api/screen
    await h.click('term-refresh');
    await h.flush();
    assert.equal(fetches, 2);
    assert.equal(h.$('term-output').textContent, 'line 1\nline 2\nline 3 (refreshed)');

    // Escape closes the sheet
    h.document.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await h.flush();
    assert.equal(h.$('term-sheet').classList.contains('hidden'), true);
  } finally {
    h.teardown();
  }
});

test('Live Terminal Peek ignores stale screen response after sheet closes', async () => {
  let resolveFirst;
  const firstPromise = new Promise((r) => { resolveFirst = r; });
  const h = await loadApp({
    handlers: {
      '/api/screen': () => firstPromise,
    },
  });
  try {
    await h.openContact('vint');
    await h.click('term-btn');
    assert.equal(h.$('term-sheet').classList.contains('hidden'), false);
    assert.equal(h.$('term-output').textContent, 'Loading terminal…');

    // Close before response resolves
    await h.click('term-close');
    assert.equal(h.$('term-sheet').classList.contains('hidden'), true);

    resolveFirst({ status: 200, body: { agent: 'vint', name: 'vint', status: 'live', screen: 'STALE OUTPUT' } });
    await h.flush();

    // Sheet remains closed and output was not overwritten with stale data
    assert.equal(h.$('term-sheet').classList.contains('hidden'), true);
    assert.notEqual(h.$('term-output').textContent, 'STALE OUTPUT');
  } finally {
    h.teardown();
  }
});
