'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp, defaultStatus } = require('./harness');

function cachedRoster() {
  const status = defaultStatus();
  return JSON.stringify({
    contacts: status.contacts,
    rooms: status.rooms,
    events: [],
    reactions: [],
    lastEventId: 0,
  });
}

test('malformed persisted state is quarantined and cannot brick startup', async (t) => {
  const h = await loadApp({
    localStorage: {
      lastSeen: '{truncated',
      eventCache: '[]',
      outbox: '{"not":"an array"}',
    },
  });
  t.after(() => h.teardown());

  assert.equal(h.$('app').classList.contains('hidden'), false, 'app became visible');
  assert.ok(h.qsa('#contact-list .row').length > 0, 'live roster still rendered');
  assert.equal(h.win.localStorage.getItem('lastSeen'), null, 'bad cursor quarantined');
  const repairedCache = JSON.parse(h.win.localStorage.getItem('eventCache'));
  assert.equal(Array.isArray(repairedCache), false, 'bad cache was replaced with a valid snapshot');
  assert.equal(h.win.localStorage.getItem('outbox'), null, 'bad outbox quarantined');
});

test('unavailable localStorage cannot brick startup or normal navigation', async (t) => {
  const h = await loadApp({ storageThrows: true });
  t.after(() => h.teardown());

  assert.equal(h.$('app').classList.contains('hidden'), false, 'app still became visible');
  await h.openContact('vint');
  assert.equal(h.$('thread-name').textContent, 'vint', 'conversation remains usable in memory');
});

test('failed or malformed initial status paints an honest offline UI', async (t) => {
  for (const handler of [
    () => { throw new Error('tailnet unreachable'); },
    () => ({ status: 503, body: { error: 'unavailable' } }),
    () => ({ status: 200, body: null }),
  ]) {
    const h = await loadApp({
      localStorage: { eventCache: cachedRoster() },
      handlers: { '/api/status': handler },
    });
    t.after(() => h.teardown());
    assert.equal(h.$('app').classList.contains('hidden'), false, 'cached app is visible');
    assert.match(h.$('conn-banner').textContent, /Mac unreachable/, 'not falsely connected');
    assert.ok(h.qsa('#contact-list .row').length > 0, 'cached conversations remain readable');
  }
});

test('a black-holed status request times out into the cached offline UI', async (t) => {
  const h = await loadApp({
    localStorage: { eventCache: cachedRoster() },
    initialTickMs: 10001,
    handlers: {
      '/api/status': (call) => new Promise((resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    },
  });
  t.after(() => h.teardown());

  assert.equal(h.$('app').classList.contains('hidden'), false, 'timeout painted the cached app');
  assert.match(h.$('conn-banner').textContent, /Mac unreachable/);
});

test('a stalled status JSON body is covered by the same startup timeout', async (t) => {
  const h = await loadApp({
    localStorage: { eventCache: cachedRoster() },
    initialTickMs: 10001,
    handlers: {
      '/api/status': () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }),
    },
  });
  t.after(() => h.teardown());
  assert.match(h.$('conn-banner').textContent, /Mac unreachable/);
  assert.ok(h.qsa('#contact-list .row').length > 0);
});

test('a black-holed history request times out before the app reports fully ready', async (t) => {
  const h = await loadApp({
    initialTickMs: 10001,
    handlers: {
      '/api/history': (call) => new Promise((resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    },
  });
  t.after(() => h.teardown());

  assert.equal(h.callsTo('/api/history').length, 1);
  assert.equal(h.esInstances.length, 1, 'ready wait included history completion and stream wiring');
  assert.equal(h.$('app').classList.contains('hidden'), false);
});

test('a stalled history JSON body cannot prevent stream wiring forever', async (t) => {
  const h = await loadApp({
    initialTickMs: 10001,
    handlers: {
      '/api/history': () => ({ ok: true, status: 200, json: () => new Promise(() => {}) }),
    },
  });
  t.after(() => h.teardown());
  assert.equal(h.esInstances.length, 1);
  assert.equal(h.$('app').classList.contains('hidden'), false);
});

test('a warm cache paints before a black-holed status request times out', async (t) => {
  const h = await loadApp({
    readyMode: 'visible',
    localStorage: { eventCache: cachedRoster() },
    handlers: { '/api/status': () => new Promise(() => {}) },
  });
  t.after(() => h.teardown());

  assert.equal(h.$('app').classList.contains('hidden'), false, 'cached shell painted immediately');
  assert.ok(h.qsa('#contact-list .row').length > 0, 'cached roster is readable while status is pending');
  assert.equal(h.esInstances.length, 0, 'network bootstrap is still pending in the background');
});

test('offline retries preserve the open cached thread and its URL', async (t) => {
  const h = await loadApp({
    localStorage: { eventCache: cachedRoster() },
    handlers: { '/api/status': () => { throw new Error('still offline'); } },
  });
  t.after(() => h.teardown());

  await h.openContact('vint');
  const before = h.win.location.hash;
  assert.equal(h.$('thread-view').classList.contains('hidden'), false, 'thread opened offline');

  await h.tick(5000); // showOffline's retry calls init and fails again
  assert.equal(h.$('thread-view').classList.contains('hidden'), false, 'retry did not eject thread');
  assert.equal(h.win.location.hash, before, 'route stayed on the same conversation');
  assert.equal(h.$('thread-name').textContent, 'vint');
});

test('successful recovery preserves the cached thread route and one Back returns to the list', async (t) => {
  let online = false;
  const h = await loadApp({
    localStorage: { eventCache: cachedRoster() },
    handlers: {
      '/api/status': () => online
        ? { status: 200, body: defaultStatus() }
        : Promise.reject(new Error('offline')),
    },
  });
  t.after(() => h.teardown());

  await h.openContact('vint');
  assert.equal(h.win.location.hash, '#/c/vint');
  online = true;
  await h.tick(5000);
  await h.waitUntil(() => h.esInstances.length > 0);
  assert.equal(h.win.location.hash, '#/c/vint', 'retry did not rewrite the visible thread to #/');
  assert.equal(h.$('thread-name').textContent, 'vint');

  h.win.history.back();
  await h.tick(0);
  assert.equal(h.$('list-view').classList.contains('hidden'), false, 'one Back returns to the list');
});

test('warm-cache routing is provisional until the live roster arrives', async (t) => {
  const retained = await loadApp({
    url: 'http://localhost/#/c/vint',
    localStorage: { eventCache: cachedRoster() },
    status: defaultStatus(),
  });
  t.after(() => retained.teardown());
  assert.equal(retained.win.location.hash, '#/c/vint');
  assert.equal(retained.$('thread-name').textContent, 'vint');
  retained.win.history.back();
  await retained.tick(0);
  assert.equal(retained.win.location.hash, '#/');
  assert.equal(retained.$('list-view').classList.contains('hidden'), false,
    'one Back returns from a cache-and-live deep link to the list');

  const live = defaultStatus();
  live.contacts.push({ id: 'new', name: 'new', status: 'live', health: 'ok' });
  const added = await loadApp({
    url: 'http://localhost/#/c/new',
    localStorage: { eventCache: cachedRoster() },
    status: live,
  });
  t.after(() => added.teardown());
  assert.equal(added.win.location.hash, '#/c/new');
  assert.equal(added.$('thread-name').textContent, 'new', 'live-only target was not consumed by stale cache');

  const removedStatus = defaultStatus();
  removedStatus.contacts = removedStatus.contacts.filter((c) => c.id !== 'vint');
  const removed = await loadApp({
    url: 'http://localhost/#/c/vint',
    localStorage: { eventCache: cachedRoster() },
    status: removedStatus,
  });
  t.after(() => removed.teardown());
  assert.equal(removed.win.location.hash, '#/');
  assert.equal(removed.$('list-view').classList.contains('hidden'), false, 'removed cached target was revalidated away');
});

test('oversized UTF-8 messages stay editable and never enter the send path', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  for (const body of ['x'.repeat(4001), '🦌'.repeat(1001)]) {
    h.$('msg-input').value = body;
    await h.click('send-btn');
    assert.equal(h.$('msg-input').value, body, 'composer retained the rejected body');
    assert.equal(h.callsTo('/api/send').length, 0, 'no impossible request was attempted');
    assert.match(h.$('app-toast').textContent, /4,000 bytes/, 'actionable byte-limit message');
  }
});

test('offline storage failure keeps the message in the composer', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  h.es().emitError();
  await h.flush();

  const proto = Object.getPrototypeOf(h.win.localStorage);
  const original = proto.setItem;
  proto.setItem = function (key, value) {
    if (key === 'outbox') throw new h.win.DOMException('quota', 'QuotaExceededError');
    return original.call(this, key, value);
  };
  t.after(() => { proto.setItem = original; });

  h.$('msg-input').value = 'do not lose me';
  await h.click('send-btn');
  assert.equal(h.$('msg-input').value, 'do not lose me', 'live composer remains authoritative');
  assert.equal(h.callsTo('/api/send').length, 0, 'volatile offline message was not pretended queued');
  assert.match(h.$('app-toast').textContent, /kept in composer/, 'failure is explicit');
});

test('online storage failure also keeps the message in the composer', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');
  const proto = Object.getPrototypeOf(h.win.localStorage);
  const original = proto.setItem;
  proto.setItem = function (key, value) {
    if (key === 'outbox') throw new h.win.DOMException('quota', 'QuotaExceededError');
    return original.call(this, key, value);
  };
  t.after(() => { proto.setItem = original; });

  h.$('msg-input').value = 'retain me even while online';
  await h.click('send-btn');
  assert.equal(h.$('msg-input').value, 'retain me even while online');
  assert.equal(h.callsTo('/api/send').length, 0, 'no volatile send escaped the durable outbox');
  assert.match(h.$('app-toast').textContent, /kept in composer/);
});

test('outgoing delivery state is named instead of shown as a mystery glyph', async (t) => {
  const h = await loadApp({ handlers: { '/api/send': { status: 409, body: { error: 'offline' } } } });
  t.after(() => h.teardown());
  await h.openContact('vint');

  h.$('msg-input').value = 'hold this for later';
  await h.click('send-btn');
  const state = h.qs('#feed .msg.pending.queued .mstate');
  assert.ok(state);
  assert.match(state.textContent, /waiting/);
});

test('composer focus preserves keyboard access to every primary control', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  h.$('msg-input').focus();
  for (const id of ['attach-btn', 'send-btn', 'back-btn', 'stop-btn']) {
    assert.ok(h.$(id).tabIndex >= 0, id + ' remains in the tab order');
  }
});

test('an attachment is cleared when navigation changes conversations', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  h.win.URL.createObjectURL = () => 'blob:test';
  h.win.URL.revokeObjectURL = () => {};
  h.win.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
  h.win.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,cGhvdG8=';
  h.win.Image = class FakeImage {
    constructor() { this.width = 10; this.height = 10; this.onload = null; }
    set src(_) { if (this.onload) this.onload(); }
  };
  const file = new h.win.File(['x'], 'photo.jpg', { type: 'image/jpeg' });
  Object.defineProperty(h.$('attach-input'), 'files', { configurable: true, value: [file] });
  h.$('attach-input').dispatchEvent(new h.win.Event('change', { bubbles: true }));
  await h.flush();
  assert.equal(h.$('attach-preview').classList.contains('hidden'), false, 'photo selected in vint');

  h.win.history.pushState({}, '', '#/c/ludwig');
  h.win.dispatchEvent(new h.win.PopStateEvent('popstate'));
  await h.flush();
  assert.equal(h.$('thread-name').textContent, 'ludwig');
  assert.equal(h.$('attach-preview').classList.contains('hidden'), true, 'photo did not cross threads');

  h.$('msg-input').value = 'text only';
  await h.click('send-btn');
  assert.equal(h.callsTo('/api/upload').length, 0, 'new thread did not inherit the upload');
  assert.equal(h.lastCallTo('/api/send').body.text, 'text only');
});

test('a delayed attachment decode cannot cross into a newly opened thread', async (t) => {
  const h = await loadApp();
  t.after(() => h.teardown());
  await h.openContact('vint');

  let image;
  let revoked = 0;
  h.win.URL.createObjectURL = () => 'blob:delayed';
  h.win.URL.revokeObjectURL = () => { revoked++; };
  h.win.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
  h.win.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,b2xk';
  h.win.Image = class FakeImage {
    constructor() { image = this; this.width = 10; this.height = 10; this.onload = null; }
    set src(_) {}
  };
  const file = new h.win.File(['x'], 'old.jpg', { type: 'image/jpeg' });
  Object.defineProperty(h.$('attach-input'), 'files', { configurable: true, value: [file] });
  h.$('attach-input').dispatchEvent(new h.win.Event('change', { bubbles: true }));
  await h.flush();

  h.win.history.pushState({}, '', '#/c/ludwig');
  h.win.dispatchEvent(new h.win.PopStateEvent('popstate'));
  image.onload();
  await h.flush();
  assert.equal(h.$('thread-name').textContent, 'ludwig');
  assert.equal(h.$('attach-preview').classList.contains('hidden'), true, 'old decode was discarded');
  assert.equal(revoked, 1, 'temporary object URL was released');
});

test('pairing bootstrap is single-flight and arms only one retry', async (t) => {
  let statuses = 0;
  const h = await loadApp({
    handlers: {
      '/api/status': (call) => {
        statuses++;
        if (statuses === 1) return { status: 401, body: { error: 'pair' } };
        return new Promise((resolve, reject) => call.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      },
      '/api/pair': { status: 200, body: { ok: true } },
    },
  });
  t.after(() => h.teardown());

  h.$('pair-code').value = '123456';
  h.$('pair-btn').click();
  h.$('pair-btn').click();
  await h.flush();
  assert.equal(h.callsTo('/api/pair').length, 1, 'disabled pairing control rejected the double tap');
  assert.equal(statuses, 2, 'only one bootstrap status request is in flight');
  assert.equal(h.$('pair-btn').disabled, true, 'pairing stays busy through bootstrap');

  await h.tick(10001);
  await h.tick(5000);
  assert.equal(statuses, 3, 'one offline retry was armed');
});
