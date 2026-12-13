'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./harness');

function projectStatus() {
  return {
    contacts: [
      {
        id: 'wise-deer',
        name: 'wise-deer',
        directory: '~/workspace/options-whisper',
        status: 'live',
        health: 'ok',
        attention: false,
        transport: 'remote',
        transport_flavor: 'magnus',
        provider: 'codex',
      },
      {
        id: 'calm-wolf',
        name: 'calm-wolf',
        directory: '~/workspace/options-whisper',
        status: 'live',
        health: 'ok',
        attention: false,
        transport: 'remote',
        transport_flavor: 'magnus',
        provider: 'agy',
      },
      {
        id: 'vint',
        name: 'vint',
        directory: '~/workspace/bridge',
        status: 'live',
        health: 'ok',
        attention: false,
        transport: 'remote',
        transport_flavor: 'emacs',
      },
    ],
    rooms: [
      { id: 'room:crew', name: '#crew' },
      {
        id: 'room:project:optwhisper12',
        name: '#options-whisper',
        kind: 'project',
        directory: '~/workspace/options-whisper',
        members: ['calm-wolf', 'wise-deer'],
      },
    ],
    my_status: '',
    version: 'test',
    started: 1700000000,
    now: 1700000100,
  };
}

test('project channel renders unified feed across project agents with independent approvals and typing', async (t) => {
  const h = await loadApp({ status: projectStatus() });
  t.after(() => h.teardown());

  const projRow = h.qs('#contact-list .row.project-room');
  assert.ok(projRow, '#options-whisper project channel row is rendered');
  assert.equal(projRow.querySelector('.row-name').textContent, '#options-whisper');
  assert.match(projRow.querySelector('.transport-badge').textContent, /2 live/);
  assert.match(projRow.querySelector('.row-status').textContent, /calm-wolf, wise-deer/);

  await h.openContact('#options-whisper');
  assert.equal(h.$('thread-name').textContent, '#options-whisper');
  assert.equal(h.$('thread-status').textContent, '2 live · calm-wolf, wise-deer');
  assert.equal(h.$('channel-target-bar').classList.contains('hidden'), false);
  assert.equal(h.$('channel-target-label').textContent, 'To: all 2 live in #options-whisper');

  // Messages from both project members + peer switchboard chatter merge into one feed,
  // while an unrelated contact (vint) does not leak into #options-whisper.
  await h.sse({ id: 10, type: 'reply', agent: 'wise-deer', name: 'wise-deer', text: 'Scanning options flow', ts: '2026-07-10T18:00:00Z' });
  await h.sse({ id: 11, type: 'peer', agent: 'calm-wolf', name: 'wise-deer', text: 'Passing IV surface to calm-wolf', ts: '2026-07-10T18:00:10Z' });
  await h.sse({ id: 12, type: 'reply', agent: 'calm-wolf', name: 'calm-wolf', text: 'IV surface parsed cleanly', ts: '2026-07-10T18:00:20Z' });
  await h.sse({ id: 13, type: 'reply', agent: 'vint', name: 'vint', text: 'Unrelated bridge note', ts: '2026-07-10T18:00:30Z' });

  const feedTexts = h.qsa('#feed .msg').map((el) => el.textContent);
  assert.equal(feedTexts.length, 3, 'only project member events appear in #options-whisper');
  assert.ok(feedTexts.some((s) => s.includes('Scanning options flow')));
  assert.ok(feedTexts.some((s) => s.includes('wise-deer → calm-wolf') && s.includes('Passing IV surface')));
  assert.ok(feedTexts.some((s) => s.includes('IV surface parsed cleanly')));
  assert.ok(!feedTexts.some((s) => s.includes('Unrelated bridge note')));

  // Multi-agent typing indicators show both working project members simultaneously.
  await h.sse({ type: 'typing', agent: 'wise-deer', name: 'wise-deer', active: true });
  await h.sse({ type: 'typing', agent: 'calm-wolf', name: 'calm-wolf', active: true });
  assert.equal(h.qsa('#feed .msg.typing').length, 2, 'both working project agents show typing bubbles');

  // Simultaneous prompts from two agents resolve independently without clobbering each other.
  await h.sse({ id: 20, type: 'attention', agent: 'wise-deer', name: 'wise-deer', text: 'Run pytest?\n1. Yes\n2. No', ts: '2026-07-10T18:01:00Z' });
  await h.sse({ id: 21, type: 'attention', agent: 'calm-wolf', name: 'calm-wolf', text: 'Run go test?\n1. Yes\n2. No', ts: '2026-07-10T18:01:05Z' });

  assert.equal(h.qsa('#feed .attention:not(.resolved)').length, 2, 'both concurrent agent prompts remain live');
  assert.equal(h.$('attn-banner').classList.contains('hidden'), true, 'in-channel prompts do not raise redundant cross-thread banner');

  // Approving wise-deer collapses ONLY wise-deer's card while calm-wolf's stays live.
  await h.sse({ id: 22, type: 'approved', agent: 'wise-deer', name: 'wise-deer', text: '1', ts: '2026-07-10T18:01:10Z' });
  assert.equal(h.qsa('#feed .attention.resolved').length, 1, 'wise-deer card resolved');
  assert.equal(h.qsa('#feed .attention:not(.resolved)').length, 1, 'calm-wolf card remains live and actionable');
});

test('@-mention autocomplete inserts handles, updates target bar, and styles inline @mention chips', async (t) => {
  const h = await loadApp({ status: projectStatus() });
  t.after(() => h.teardown());

  await h.openContact('#options-whisper');
  const input = h.$('msg-input');

  // Tapping "@ Mention" inserts '@' and pops the autocomplete chips for the project's members + @all.
  await h.click('channel-mention-btn');
  assert.equal(input.value, '@');
  assert.equal(h.$('mention-bar').classList.contains('hidden'), false);
  const handles = h.qsa('#mention-bar .mention-chip').map((el) => el.dataset.mention);
  assert.deepEqual(handles, ['calm-wolf', 'wise-deer', 'all']);

  // Typing "@w" ranks prefix match wise-deer ahead of word-segment match calm-wolf;
  // typing "@wi" narrows strictly to wise-deer.
  input.value = 'Hey @w';
  input.selectionStart = input.value.length;
  input.selectionEnd = input.value.length;
  h.dispatch('input', input);
  await h.flush();
  assert.deepEqual(
    h.qsa('#mention-bar .mention-chip').map((el) => el.dataset.mention),
    ['wise-deer', 'calm-wolf'],
  );

  input.value = 'Hey @wi';
  input.selectionStart = input.value.length;
  input.selectionEnd = input.value.length;
  h.dispatch('input', input);
  await h.flush();

  const narrowed = h.qsa('#mention-bar .mention-chip');
  assert.equal(narrowed.length, 1);
  assert.equal(narrowed[0].dataset.mention, 'wise-deer');

  // Tapping the suggestion inserts "@wise-deer " and switches routing label to targeted mode.
  await h.click(narrowed[0]);
  assert.equal(input.value, 'Hey @wise-deer ');
  assert.equal(h.$('mention-bar').classList.contains('hidden'), true);
  assert.equal(h.$('channel-target-label').textContent, 'To: @wise-deer only');

  input.value = 'Hey @wise-deer check latency';
  h.dispatch('input', input);
  await h.click('send-btn');

  const sentCall = h.lastCallTo('/api/send');
  assert.equal(sentCall.body.agent, 'room:project:optwhisper12');
  assert.equal(sentCall.body.text, 'Hey @wise-deer check latency');

  // Server echo with resolved mentions renders inline .md-mention pill and resets composer target bar.
  await h.sse({
    id: 50,
    type: 'sent',
    agent: 'room:project:optwhisper12',
    name: '#options-whisper',
    text: 'Hey @wise-deer check latency',
    client_id: sentCall.body.client_id,
    mentions: ['wise-deer'],
    ts: '2026-07-10T18:02:00Z',
  });
  assert.equal(h.$('channel-target-label').textContent, 'To: all 2 live in #options-whisper');
  const mentionChip = h.qs('#feed .msg.sent .md-mention');
  assert.ok(mentionChip, 'inline @mention renders as a styled .md-mention chip');
  assert.equal(mentionChip.textContent, '@wise-deer');
  assert.match(h.qs('#feed .msg.sent .who').textContent, /you → #options-whisper \(@wise-deer\)/);
});

test('Slack-style threaded replies tuck under root summary pill and support Also send to channel', async (t) => {
  const h = await loadApp({ status: projectStatus() });
  t.after(() => h.teardown());

  await h.openContact('#options-whisper');
  await h.sse({
    id: 100,
    type: 'reply',
    agent: 'wise-deer',
    name: 'wise-deer',
    text: 'Proposed greeks cache layout',
    ts: '2026-07-10T18:05:00Z',
  });

  // Long-press / right-click root bubble -> "Reply in thread" opens #reply-thread-sheet.
  const rootBubble = h.qs('#feed .msg.reply');
  h.dispatch('contextmenu', rootBubble);
  await h.flush();
  assert.equal(h.$('action-thread').classList.contains('hidden'), false, 'Reply in thread action is visible');
  await h.click('action-thread');
  await h.tick(20);

  const sheet = h.$('reply-thread-sheet');
  assert.equal(sheet.classList.contains('hidden'), false, 'reply thread drawer opened');
  assert.equal(sheet.getAttribute('role'), 'dialog');
  assert.equal(sheet.getAttribute('aria-modal'), 'true');
  assert.equal(h.$('reply-thread-title').textContent, 'Thread in #options-whisper');
  assert.equal(h.$('thread-also-channel-label').textContent, 'Also send to #options-whisper');

  // Send a tucked reply inside the thread drawer.
  const tInput = h.$('thread-reply-input');
  tInput.value = 'Looks good — @calm-wolf can you benchmark it?';
  h.dispatch('input', tInput);
  await h.click('thread-reply-send');

  const call1 = h.lastCallTo('/api/send');
  assert.equal(call1.body.agent, 'room:project:optwhisper12');
  assert.equal(call1.body.thread_id, 100);
  assert.equal(call1.body.also_channel, undefined);

  // Server echoes both the human thread reply and calm-wolf's thread-bound reply.
  await h.sse({
    id: 101,
    type: 'sent',
    agent: 'room:project:optwhisper12',
    name: '#options-whisper',
    text: 'Looks good — @calm-wolf can you benchmark it?',
    client_id: call1.body.client_id,
    thread_id: 100,
    mentions: ['calm-wolf'],
    ts: '2026-07-10T18:05:20Z',
  });
  await h.sse({
    id: 102,
    type: 'reply',
    agent: 'calm-wolf',
    name: 'calm-wolf',
    text: 'Benchmarked at 0.4ms p99',
    thread_id: 100,
    ts: '2026-07-10T18:05:40Z',
  });

  // Inside the open thread drawer, root + 2 replies are all rendered.
  assert.equal(h.qsa('#reply-thread-body .msg').length, 3, 'thread drawer displays root + 2 replies');
  assert.equal(h.$('reply-thread-subtitle').textContent, '2 replies');

  // Close drawer: main channel feed stays uncluttered (only root bubble + summary pill!).
  await h.click('reply-thread-close');
  assert.equal(sheet.classList.contains('hidden'), true);
  assert.equal(h.qsa('#feed .msg').length, 1, 'threaded replies stay tucked out of main channel stream');
  const pill = h.qs('#feed .thread-summary-pill');
  assert.ok(pill, 'root message wears a thread summary pill');
  assert.match(pill.textContent, /💬 2 replies/);
  assert.match(pill.textContent, /calm-wolf/);

  // Tapping the summary pill reopens the thread drawer, and checking "Also send to #options-whisper" echoes to main feed.
  await h.click(pill);
  assert.equal(sheet.classList.contains('hidden'), false);
  h.$('thread-also-channel').checked = true;
  tInput.value = 'Shipping this cache layout!';
  h.dispatch('input', tInput);
  await h.click('thread-reply-send');

  const call2 = h.lastCallTo('/api/send');
  assert.equal(call2.body.thread_id, 100);
  assert.equal(call2.body.also_channel, true);

  await h.sse({
    id: 103,
    type: 'sent',
    agent: 'room:project:optwhisper12',
    name: '#options-whisper',
    text: 'Shipping this cache layout!',
    client_id: call2.body.client_id,
    thread_id: 100,
    also_channel: true,
    ts: '2026-07-10T18:06:00Z',
  });
  await h.click('reply-thread-close');

  assert.equal(h.qsa('#feed .msg').length, 2, 'also_channel reply echoes into the main channel stream');
  assert.ok(h.qs('#feed .also-channel-tag'), 'echoed thread reply carries a jump-to-thread tag');
  assert.match(h.qs('#feed .thread-summary-pill').textContent, /💬 3 replies/);
});

test('Magnus project card offers one-tap jump into its #project channel', async (t) => {
  const h = await loadApp({
    status: projectStatus(),
    handlers: {
      '/api/magnus': () => ({
        status: 200,
        body: {
          schema_version: 1,
          available: true,
          reason: null,
          source_epoch: 'epoch-ow',
          seq: 1,
          generated_at: '2026-07-10T18:00:00Z',
          lease_age_s: 1,
          dnd: false,
          attention_count: 0,
          agents: [],
          reviews: [],
          projects: [
            {
              id: 'proj-ow',
              name: 'options-whisper',
              directory: '~/workspace/options-whisper',
              agent_count: 2,
              active_count: 2,
              attention_count: 0,
            },
          ],
        },
      }),
    },
  });
  t.after(() => h.teardown());

  await h.click('tab-magnus');
  await h.flush();

  const chanBtn = h.qs('#magnus-content [data-action="open_project_channel"]');
  assert.ok(chanBtn, 'Magnus project card renders #options-whisper channel jump button');
  assert.equal(chanBtn.textContent, '#options-whisper');

  await h.click(chanBtn);
  assert.equal(h.$('thread-view').classList.contains('hidden'), false);
  assert.equal(h.$('thread-name').textContent, '#options-whisper');
});

test('bidirectional unread sync between #project channel and member 1:1 DMs (N-B1)', async (t) => {
  const h = await loadApp({ status: projectStatus() });
  t.after(() => h.teardown());

  // Inbound reply from wise-deer raises unread on BOTH #options-whisper and wise-deer's 1:1 row,
  // while total unread in title/tab-badge counts it once (1, not 2).
  await h.sse({ id: 201, type: 'reply', agent: 'wise-deer', name: 'wise-deer', text: 'New IV surface', ts: '2026-07-10T18:10:00Z' });
  assert.equal(h.document.title, '(1) bridge');
  assert.equal(h.$('tab-chats-badge').textContent, '1');
  assert.ok(h.qs('#contact-list .row[data-contact-id="room:project:optwhisper12"] .row-badge'), '#options-whisper shows unread badge');
  assert.ok(h.qs('#contact-list .row[data-contact-id="wise-deer"] .row-badge'), 'wise-deer DM row shows unread badge');

  // Reading inside #options-whisper clears BOTH #options-whisper AND wise-deer's 1:1 unread cursor.
  await h.openContact('#options-whisper');
  h.win.history.replaceState({}, '', '#/');
  h.win.dispatchEvent(new h.win.PopStateEvent('popstate'));
  await h.tick(20);
  assert.equal(h.document.title, 'bridge');
  assert.equal(h.$('tab-chats-badge').classList.contains('hidden'), true);
  assert.equal(h.qs('#contact-list .row[data-contact-id="room:project:optwhisper12"] .row-badge'), null);
  assert.equal(h.qs('#contact-list .row[data-contact-id="wise-deer"] .row-badge'), null);

  // Symmetrically, reading a new calm-wolf reply in calm-wolf's 1:1 DM clears #options-whisper's unread badge too.
  await h.sse({ id: 202, type: 'reply', agent: 'calm-wolf', name: 'calm-wolf', text: 'Direct reply', ts: '2026-07-10T18:11:00Z' });
  assert.ok(h.qs('#contact-list .row[data-contact-id="room:project:optwhisper12"] .row-badge'));
  await h.openContact('calm-wolf');
  h.win.history.replaceState({}, '', '#/');
  h.win.dispatchEvent(new h.win.PopStateEvent('popstate'));
  await h.tick(20);
  assert.equal(h.document.title, 'bridge');
  assert.equal(h.qs('#contact-list .row[data-contact-id="room:project:optwhisper12"] .row-badge'), null);
});

test('Focus mode keeps alerting #project channel visible even when messages are quiet (N-B2)', async (t) => {
  const st = projectStatus();
  st.contacts[0].attention = true; // wise-deer needs approval
  // Add active messages on two OTHER rows so FOCUS_FLOOR (2) is already satisfied without #options-whisper.
  const nowIso = new Date().toISOString();
  const history = [
    { id: 1, type: 'reply', agent: 'vint', name: 'vint', text: 'recent 1', ts: nowIso },
    { id: 2, type: 'peer', agent: 'room:crew', name: 'vint', text: 'recent 2', ts: nowIso },
  ];
  const h = await loadApp({ status: st, history });
  t.after(() => h.teardown());

  await h.click('focus-btn');
  const visibleIds = h.qsa('#contact-list .row').map((el) => el.dataset.contactId);
  assert.ok(visibleIds.includes('room:project:optwhisper12'), 'alerting #options-whisper row stays visible under Focus');
});

test('bubble gestures inside #reply-thread-sheet restore the thread drawer on Copy/React/Escape and exit cleanly on Quote (N-B3)', async (t) => {
  const h = await loadApp({ status: projectStatus() });
  t.after(() => h.teardown());

  await h.openContact('#options-whisper');
  await h.sse({ id: 300, type: 'reply', agent: 'wise-deer', name: 'wise-deer', text: 'Root thread msg', ts: '2026-07-10T18:20:00Z' });

  // Open reply thread drawer on event 300.
  h.dispatch('contextmenu', h.qs('#feed .msg.reply'));
  await h.flush();
  await h.click('action-thread');
  await h.tick(20);
  assert.equal(h.$('reply-thread-sheet').classList.contains('hidden'), false);

  // Double-click root bubble INSIDE #reply-thread-sheet -> react -> thread drawer stays restored!
  const inDrawerBubble = h.qs('#reply-thread-body .msg.reply');
  h.dispatch('dblclick', inDrawerBubble);
  await h.flush();
  const thumbs = h.qsa('#action-reactions .action-reaction').find((b) => b.textContent === '👍');
  await h.click(thumbs);
  await h.tick(20);
  assert.equal(h.$('action-sheet').classList.contains('hidden'), true);
  assert.equal(h.$('reply-thread-sheet').classList.contains('hidden'), false, 'thread drawer restored after reaction');

  // Right-click inside #reply-thread-sheet -> Escape closes action-sheet and restores thread drawer!
  h.dispatch('contextmenu', h.qs('#reply-thread-body .msg.reply'));
  await h.flush();
  assert.equal(h.$('action-thread').classList.contains('hidden'), true, 'nested Reply in thread hidden inside drawer');
  h.document.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await h.tick(20);
  assert.equal(h.$('action-sheet').classList.contains('hidden'), true);
  assert.equal(h.$('reply-thread-sheet').classList.contains('hidden'), false, 'Escape on action-sheet restores thread drawer');

  // Right-click inside #reply-thread-sheet -> Quote transitions cleanly to main composer and closes thread drawer.
  h.dispatch('contextmenu', h.qs('#reply-thread-body .msg.reply'));
  await h.flush();
  await h.click('action-quote');
  await h.tick(20);
  assert.equal(h.$('reply-thread-sheet').classList.contains('hidden'), true);
  assert.equal(h.$('quote-chip').classList.contains('hidden'), false);
});

test('tapping No on an approval card inside #project pre-seeds @agent and preserves guidance placeholder (N-B4)', async (t) => {
  const h = await loadApp({ status: projectStatus() });
  t.after(() => h.teardown());

  await h.openContact('#options-whisper');
  await h.sse({
    id: 400,
    type: 'attention',
    agent: 'wise-deer',
    name: 'wise-deer',
    text: 'Run deployment?\n❯ 1. Yes\n  3. No, and tell Claude what to do differently',
    ts: '2026-07-10T18:25:00Z',
  });

  const denyBtn = h.qsa('#feed .keys .key-opt').find((b) => b.classList.contains('deny'));
  await h.click(denyBtn);
  await h.flush();

  assert.equal(h.$('msg-input').value, '@wise-deer ');
  assert.equal(h.$('channel-target-label').textContent, 'To: @wise-deer only');
  assert.match(h.$('msg-input').placeholder, /Tell wise-deer what to do differently/);

  // Incoming SSE re-render does NOT wipe the guidance placeholder while active.
  await h.sse({ id: 401, type: 'attention-clear', agent: 'wise-deer', name: 'wise-deer', text: '', ts: '2026-07-10T18:25:02Z' });
  assert.match(h.$('msg-input').placeholder, /Tell wise-deer what to do differently/);
});
