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

test('explicit project channel builder enforces allowlisted folders, 1:1 assignment, slug validation, and 409 handling', async (t) => {
  let conflictOnce = true;
  const createdChannel = {
    id: 'room:project:aabbcc112233',
    name: '#my-platform',
    slug: 'my-platform',
    folders: ['/Users/hrishikeshs/workspace/options-whisper', '/Users/hrishikeshs/workspace/bridge'],
  };
  const statusState = projectStatus();
  const h = await loadApp({
    status: statusState,
    handlers: {
      '/api/projects': (call) => {
        if (call.method === 'GET') {
          return {
            status: 200,
            body: {
              channels: [
                {
                  id: 'room:project:existing9999',
                  name: '#magnus-core',
                  slug: 'magnus-core',
                  folders: ['/Users/hrishikeshs/workspace/magnus'],
                },
              ],
              candidates: [
                {
                  directory: '/Users/hrishikeshs/workspace/options-whisper',
                  name: 'options-whisper',
                  display: '~/workspace/options-whisper',
                  is_git_repo: true,
                  is_container: false,
                  magnus_project_id: 'proj-ow',
                  active_agents: 2,
                  assigned_channel_id: null,
                  assigned_channel_name: null,
                },
                {
                  directory: '/Users/hrishikeshs/workspace/bridge',
                  name: 'bridge',
                  display: '~/workspace/bridge',
                  is_git_repo: true,
                  is_container: false,
                  magnus_project_id: 'proj-bridge',
                  active_agents: 1,
                  assigned_channel_id: null,
                  assigned_channel_name: null,
                },
                {
                  directory: '/Users/hrishikeshs/workspace/magnus',
                  name: 'magnus',
                  display: '~/workspace/magnus',
                  is_git_repo: true,
                  is_container: false,
                  magnus_project_id: 'proj-mag',
                  active_agents: 0,
                  assigned_channel_id: 'room:project:existing9999',
                  assigned_channel_name: '#magnus-core',
                },
              ],
            },
          };
        }
        if (conflictOnce) {
          conflictOnce = false;
          return {
            status: 409,
            body: { error: 'folder-already-assigned', conflict_channel: '#other-team' },
          };
        }
        const nextRooms = statusState.rooms.concat([{
          id: createdChannel.id,
          name: createdChannel.name,
          kind: 'project',
          directory: createdChannel.folders[0],
          folders: createdChannel.folders,
          members: ['calm-wolf', 'vint', 'wise-deer'],
        }]);
        return {
          status: 200,
          body: { ok: true, channel: createdChannel, channels: [createdChannel], candidates: [], rooms: nextRooms },
        };
      },
    },
  });
  t.after(() => h.teardown());

  // Tap "+ #" button in list header to open explicit project channel builder.
  await h.click('new-channel-btn');
  await h.flush();
  assert.equal(h.$('project-channel-sheet').classList.contains('hidden'), false);
  assert.equal(h.$('project-channel-delete').classList.contains('hidden'), true);
  assert.equal(h.$('project-channel-submit').disabled, true, 'submit disabled until valid name + >=1 folder');

  // Already-assigned folder is strictly disabled (1:1 mapping) with an explicit badge.
  const rows = h.qsa('#project-folder-list .project-folder-row');
  assert.equal(rows.length, 3);
  const magRow = rows.find((r) => r.textContent.includes('magnus'));
  assert.equal(magRow.querySelector('input[type="checkbox"]').disabled, true);
  assert.match(magRow.querySelector('.project-folder-assigned-tag').textContent, /in #magnus-core/);

  // Reserved slug "crew" keeps submit disabled.
  const nameIn = h.$('project-channel-name');
  nameIn.value = 'crew';
  h.dispatch('input', nameIn);
  const owBox = rows.find((r) => r.textContent.includes('options-whisper')).querySelector('input[type="checkbox"]');
  owBox.checked = true;
  h.dispatch('change', owBox);
  assert.equal(h.$('project-channel-submit').disabled, true, 'reserved name #crew cannot be created');

  // Valid slug + 2 allowlisted folders enables submit.
  nameIn.value = '#my-platform';
  h.dispatch('input', nameIn);
  const bridgeBox = rows.find((r) => r.textContent.includes('bridge')).querySelector('input[type="checkbox"]');
  bridgeBox.checked = true;
  h.dispatch('change', bridgeBox);
  assert.equal(h.$('project-folder-count').textContent, '2 selected');
  assert.equal(h.$('project-channel-submit').disabled, false);

  // First submit hits 409 folder-already-assigned -> honest error shown, sheet stays open.
  h.$('project-channel-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
  await h.flush();
  assert.equal(h.$('project-channel-sheet').classList.contains('hidden'), false);
  assert.match(h.$('project-channel-error').textContent, /already belongs to another channel \(#other-team\)/);

  // Second submit succeeds -> sends exact action + allowlisted folders, closes sheet, opens new channel.
  h.$('project-channel-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
  await h.flush();
  const post = h.lastCallTo('/api/projects');
  assert.equal(post.method, 'POST');
  assert.equal(post.body.action, 'create');
  assert.equal(post.body.name, 'my-platform');
  assert.deepEqual(post.body.folders, [
    '/Users/hrishikeshs/workspace/options-whisper',
    '/Users/hrishikeshs/workspace/bridge',
  ]);
  assert.equal(h.$('project-channel-sheet').classList.contains('hidden'), true);
  assert.equal(h.$('thread-view').classList.contains('hidden'), false);
  assert.equal(h.$('thread-name').textContent, '#my-platform');
});

test('editing and 2-tap deleting an explicit channel updates rooms and exits deleted thread cleanly', async (t) => {
  const st = projectStatus();
  st.rooms[1].folders = ['/Users/hrishikeshs/workspace/options-whisper'];
  const h = await loadApp({
    status: st,
    handlers: {
      '/api/projects': (call) => {
        if (call.method === 'GET') {
          return {
            status: 200,
            body: {
              channels: [{
                id: 'room:project:optwhisper12',
                name: '#options-whisper',
                slug: 'options-whisper',
                folders: ['/Users/hrishikeshs/workspace/options-whisper'],
              }],
              candidates: [{
                directory: '/Users/hrishikeshs/workspace/options-whisper',
                name: 'options-whisper',
                display: '~/workspace/options-whisper',
                is_git_repo: true,
                is_container: false,
                magnus_project_id: 'proj-ow',
                active_agents: 2,
                assigned_channel_id: 'room:project:optwhisper12',
                assigned_channel_name: '#options-whisper',
              }],
            },
          };
        }
        return {
          status: 200,
          body: { ok: true, channels: [], candidates: [], rooms: [{ id: 'room:crew', name: '#crew' }] },
        };
      },
    },
  });
  t.after(() => h.teardown());

  // #crew and 1:1 DMs never expose #channel-edit-btn.
  await h.openContact('#crew');
  assert.equal(h.$('channel-edit-btn').classList.contains('hidden'), true);
  await h.click('back-btn');
  await h.openContact('vint');
  assert.equal(h.$('channel-edit-btn').classList.contains('hidden'), true);
  await h.click('back-btn');

  // Inside explicit #options-whisper, edit button opens sheet with channel's own folder checked & editable.
  await h.openContact('#options-whisper');
  assert.equal(h.$('channel-edit-btn').classList.contains('hidden'), false);
  await h.click('channel-edit-btn');
  await h.flush();
  assert.equal(h.$('project-channel-title').textContent, 'Edit #options-whisper');
  assert.equal(h.$('project-channel-delete').classList.contains('hidden'), false);
  const ownBox = h.qs('#project-folder-list input[type="checkbox"]');
  assert.equal(ownBox.checked, true);
  assert.equal(ownBox.disabled, false, 'folders owned by the channel being edited remain toggleable');

  // 2-tap delete: first tap arms confirmation without POSTing; second tap POSTs delete and returns to list.
  const postsBefore = h.callsTo('/api/projects').filter((c) => c.method === 'POST').length;
  await h.click('project-channel-delete');
  assert.equal(h.callsTo('/api/projects').filter((c) => c.method === 'POST').length, postsBefore);
  assert.match(h.$('project-channel-delete').textContent, /Tap again to delete/);

  await h.click('project-channel-delete');
  await h.flush();
  const delCall = h.lastCallTo('/api/projects');
  assert.equal(delCall.method, 'POST');
  assert.deepEqual(delCall.body, { action: 'delete', id: 'room:project:optwhisper12' });
  assert.equal(h.$('project-channel-sheet').classList.contains('hidden'), true);
  assert.equal(h.$('list-view').classList.contains('hidden'), false, 'deleting active channel returns to Chats list');
  assert.equal(h.qs('#contact-list .row[data-contact-id="room:project:optwhisper12"]'), null);
});

test('0-agent explicit project channel stays visible even with empty contacts and refreshes on SSE projects event', async (t) => {
  let statusCalls = 0;
  const h = await loadApp({
    status: {
      contacts: [],
      rooms: [
        { id: 'room:crew', name: '#crew' },
        {
          id: 'room:project:empty0000001',
          name: '#options-whisper',
          kind: 'project',
          directory: '/Users/hrishikeshs/workspace/options-whisper',
          folders: ['/Users/hrishikeshs/workspace/options-whisper'],
          members: [],
        },
      ],
      my_status: '',
      version: 'test',
      started: 1700000000,
      now: 1700000100,
    },
    handlers: {
      '/api/status': () => {
        statusCalls++;
        return {
          status: 200,
          body: {
            contacts: [],
            rooms: [
              { id: 'room:crew', name: '#crew' },
              {
                id: 'room:project:empty0000001',
                name: '#options-whisper',
                kind: 'project',
                directory: '/Users/hrishikeshs/workspace/options-whisper',
                folders: ['/Users/hrishikeshs/workspace/options-whisper'],
                members: [],
              },
            ],
            my_status: '',
            version: 'test',
            started: 1700000000,
            now: 1700000100,
          },
        };
      },
    },
  });
  t.after(() => h.teardown());

  const row = h.qs('#contact-list .row[data-contact-id="room:project:empty0000001"]');
  assert.ok(row, '0-agent explicit project channel renders even when contacts is empty');
  assert.match(row.querySelector('.row-status').textContent, /tap \+ inside to spawn/i);

  await h.openContact('#options-whisper');
  assert.match(h.$('thread-status').textContent, /tap \+ to spawn/i);
  assert.match(h.$('channel-target-label').textContent, /No agents in #options-whisper yet — tap \+ to spawn one/);

  const before = statusCalls;
  await h.sseNamed('projects', { op: 'refresh' });
  assert.ok(statusCalls > before, 'named SSE projects event refreshes /api/status');
});

test('in-channel + button spawns an agent strictly scoped to channel folders and respects Phase 2 inflight lock', async (t) => {
  const st = projectStatus();
  st.rooms = [
    { id: 'room:crew', name: '#crew' },
    {
      id: 'room:project:singlefolder',
      name: '#options-whisper',
      kind: 'project',
      directory: '/Users/hrishikeshs/workspace/options-whisper',
      folders: ['/Users/hrishikeshs/workspace/options-whisper'],
      members: ['calm-wolf', 'wise-deer'],
    },
    {
      id: 'room:project:multifolder1',
      name: '#platform',
      kind: 'project',
      directory: '/Users/hrishikeshs/workspace/options-whisper',
      folders: ['/Users/hrishikeshs/workspace/options-whisper', '/Users/hrishikeshs/workspace/bridge'],
      members: ['calm-wolf', 'vint', 'wise-deer'],
    },
  ];
  let failOnce = false;
  const h = await loadApp({
    status: st,
    handlers: {
      '/api/magnus': () => ({
        status: 200,
        body: {
          schema_version: 1,
          available: true,
          reason: null,
          source_epoch: 'epoch-spawn',
          seq: 1,
          generated_at: '2026-07-10T18:00:00Z',
          lease_age_s: 1,
          dnd: false,
          attention_count: 0,
          agents: [],
          reviews: [],
          projects: [
            { id: 'proj-ow', name: 'options-whisper', directory: '/Users/hrishikeshs/workspace/options-whisper', agent_count: 2, active_count: 2, attention_count: 0 },
            { id: 'proj-br', name: 'bridge', directory: '/Users/hrishikeshs/workspace/bridge', agent_count: 1, active_count: 1, attention_count: 0 },
            { id: 'proj-un', name: 'unrelated', directory: '/Users/hrishikeshs/workspace/unrelated', agent_count: 0, active_count: 0, attention_count: 0 },
          ],
        },
      }),
      '/api/magnus/intents': (call) => {
        if (failOnce) throw new Error('network dropped');
        return {
          status: 200,
          body: {
            intent_id: 'int-chan-spawn-1',
            client_id: call.body.client_id,
            action: 'create_agent',
            status: 'dispatched',
          },
        };
      },
    },
  });
  t.after(() => h.teardown());
  await h.flush();

  // Hidden in #crew and 1:1 DMs.
  await h.openContact('#crew');
  assert.equal(h.$('channel-new-btn').classList.contains('hidden'), true);
  await h.click('back-btn');
  await h.openContact('vint');
  assert.equal(h.$('channel-new-btn').classList.contains('hidden'), true);
  await h.click('back-btn');

  // Single-folder channel: + is visible, locks project selector strictly to proj-ow.
  await h.openContact('#options-whisper');
  assert.equal(h.$('channel-new-btn').classList.contains('hidden'), false);
  await h.click('channel-new-btn');
  assert.equal(h.$('magnus-create-sheet').classList.contains('hidden'), false);
  assert.equal(h.$('magnus-create-title').textContent, 'New agent in #options-whisper');
  const singleOpts = Array.from(h.$('magnus-create-project').options).map((o) => o.value);
  assert.deepEqual(singleOpts, ['proj-ow']);
  assert.equal(h.$('magnus-create-project').disabled, true, 'single-folder channel locks project dropdown');

  // Submit spawns agent via durable Phase 2 intent, closes sheet, toasts in thread.
  await h.click(h.qs('#magnus-create-providers [data-provider="codex"]'));
  h.$('magnus-create-name').value = 'ow-worker';
  h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
  await h.flush();
  const call = h.lastCallTo('/api/magnus/intents');
  assert.equal(call.body.action, 'create_agent');
  assert.deepEqual(call.body.args, { project_id: 'proj-ow', provider: 'codex', name: 'ow-worker' });
  assert.equal(h.$('magnus-create-sheet').classList.contains('hidden'), true);
  assert.match(h.$('app-toast').textContent, /Starting codex agent/);

  // Settled SSE magnus_intent receipt while still in thread view shows completion toast.
  await h.sseNamed('magnus_intent', {
    intent_id: 'int-chan-spawn-1',
    client_id: call.body.client_id,
    action: 'create_agent',
    status: 'applied',
    agent_id: 'mag-ow-1',
  });
  assert.match(h.$('app-toast').textContent, /Agent created — connecting to channel/);

  // Multi-folder channel: selector offers ONLY the channel's 2 folders (never 'unrelated') and is enabled.
  await h.click('back-btn');
  await h.openContact('#platform');
  await h.click('channel-new-btn');
  const multiOpts = Array.from(h.$('magnus-create-project').options).map((o) => o.value).sort();
  assert.deepEqual(multiOpts, ['proj-br', 'proj-ow']);
  assert.equal(h.$('magnus-create-project').disabled, false);

  // Ambiguous transport drop locks #channel-new-btn (Phase 2 B3 guarantee).
  failOnce = true;
  h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
  await h.flush();
  assert.equal(h.$('channel-new-btn').disabled, true, 'in-channel + button disabled while inflight intent awaits recovery');
});
