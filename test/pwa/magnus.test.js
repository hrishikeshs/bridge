'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./harness');

function sampleSnapshot(overrides = {}) {
  return {
    schema_version: 1,
    available: true,
    reason: null,
    source_epoch: 'epoch-a',
    seq: 5,
    generated_at: '2024-07-03T10:12:00Z',
    lease_age_s: 2,
    dnd: true,
    attention_count: 1,
    agents: [
      {
        id: 'mag-1',
        bridge_contact_id: 'vint',
        name: 'Neon',
        directory: '/Users/hrishikeshs/workspace',
        project_id: 'proj-ws',
        provider: 'agy',
        model: null,
        kind: 'interactive',
        status: 'running',
        health: 'healthy',
        expertise: ['bridge', 'pwa'],
        attention_count: 1,
        busy: true,
        created_at: '2024-07-03T09:00:00Z',
        purged_at: null,
      },
      {
        id: 'mag-2',
        bridge_contact_id: null,
        name: 'calm-fox',
        directory: '/Users/hrishikeshs/workspace/magnus',
        project_id: 'proj-mag',
        provider: 'codex',
        model: 'gpt-5',
        kind: 'interactive',
        status: 'stopped',
        health: null,
        expertise: ['elisp'],
        attention_count: 0,
        busy: false,
        created_at: '2024-07-02T12:00:00Z',
        purged_at: null,
      },
      {
        id: 'mag-3',
        bridge_contact_id: null,
        name: 'old-owl',
        directory: '/Users/hrishikeshs/workspace/magnus',
        project_id: 'proj-mag',
        provider: 'claude',
        model: null,
        kind: 'interactive',
        status: 'purged',
        health: null,
        expertise: ['archive-tag'],
        attention_count: 0,
        busy: false,
        created_at: '2024-06-30T12:00:00Z',
        purged_at: '2024-07-01T12:00:00Z',
      },
    ],
    reviews: [
      {
        id: 'rev-1',
        project_id: 'proj-ws',
        author_agent_id: 'mag-1',
        reviewer_agent_id: null,
        author_name: 'Neon',
        reviewer_name: 'wise-wren',
        reviewer_provider: 'codex',
        finding_count: 2,
        title: 'Mobile Magnus Phase 1',
        state: 'changes-requested',
        unread: true,
        round_count: 2,
        latest_round: 2,
        updated_at: '2024-07-03T10:10:00Z',
      },
    ],
    projects: [
      {
        id: 'proj-ws',
        name: 'workspace',
        directory: '/Users/hrishikeshs/workspace',
        agent_count: 1,
        active_count: 1,
        attention_count: 1,
        coord: {
          available: true,
          updated_at: '2024-07-03T10:00:00Z',
          active_work_count: 2,
          decision_count: 1,
          discovery_count: 3,
        },
      },
    ],
    ...overrides,
  };
}

test('Hamburger drawer navigates between Chats, Magnus, and Settings cleanly', async () => {
  const h = await loadApp({
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
    },
  });
  try {
    assert.equal(h.$('nav-drawer').classList.contains('hidden'), true);
    assert.equal(h.$('magnus-view').classList.contains('hidden'), true);

    await h.click('menu-btn');
    assert.equal(h.$('nav-drawer').classList.contains('hidden'), false);
    assert.equal(h.$('menu-btn').getAttribute('aria-expanded'), 'true');

    // Escape closes drawer and restores aria-expanded
    h.document.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await h.flush();
    assert.equal(h.$('nav-drawer').classList.contains('hidden'), true);
    assert.equal(h.$('menu-btn').getAttribute('aria-expanded'), 'false');

    // Open drawer -> Magnus
    await h.click('menu-btn');
    await h.click('nav-magnus');
    await h.flush();

    assert.equal(h.$('magnus-view').classList.contains('hidden'), false);
    assert.equal(h.$('list-view').classList.contains('hidden'), true);
    assert.equal(h.win.location.hash, '#/magnus');
    assert.equal(h.document.documentElement.getAttribute('data-view'), 'magnus');

    // Drawer from Magnus view -> back to Chats
    await h.click('magnus-menu-btn');
    await h.click('nav-chats');
    await h.flush();
    assert.equal(h.$('list-view').classList.contains('hidden'), false);
    assert.equal(h.$('magnus-view').classList.contains('hidden'), true);
    assert.equal(h.win.location.hash, '#/');

    // Drawer -> Settings opens existing Settings sheet
    await h.click('menu-btn');
    await h.click('nav-settings');
    await h.flush();
    assert.equal(h.$('settings-sheet').classList.contains('hidden'), false);
  } finally {
    h.teardown();
  }
});

test('Cold deep-link to #/magnus opens Magnus view and populates full roster, badges, search, and filters', async () => {
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
    },
  });
  try {
    await h.flush();
    assert.equal(h.$('magnus-view').classList.contains('hidden'), false);
    assert.equal(h.$('magnus-dnd-pill').classList.contains('hidden'), false);
    assert.equal(h.$('magnus-attn-pill').textContent, '! 1');

    // All three statuses + review + project rendered in All view
    const text = h.$('magnus-content').textContent;
    assert.match(text, /Neon/);
    assert.match(text, /calm-fox/);
    assert.match(text, /old-owl/);
    assert.match(text, /wise-wren → Neon/);
    assert.match(text, /2 findings/);
    assert.match(text, /coord: 2 active · 1 decisions · 3 notes/);

    // Filter: Archived shows only old-owl
    const archivedChip = h.qs('#magnus-filters [data-filter="archived"]');
    await h.click(archivedChip);
    assert.equal(h.qsa('.magnus-agent-card').length, 1);
    assert.equal(h.qs('.magnus-agent-card').dataset.agentId, 'mag-3');

    // Filter: Reviews shows only review card
    const revChip = h.qs('#magnus-filters [data-filter="reviews"]');
    await h.click(revChip);
    assert.equal(h.qsa('.magnus-review-card').length, 1);
    assert.equal(h.qsa('.magnus-agent-card').length, 0);

    // Filter: All + search by expertise
    await h.click(h.qs('#magnus-filters [data-filter="all"]'));
    const search = h.$('magnus-search');
    search.value = 'elisp';
    search.dispatchEvent(new h.win.Event('input', { bubbles: true }));
    await h.flush();
    assert.equal(h.qsa('.magnus-agent-card').length, 1);
    assert.equal(h.qs('.magnus-agent-card').dataset.agentId, 'mag-2');
  } finally {
    h.teardown();
  }
});

test('Bridged agent card navigates to chat thread; info button & unbridged/archived agents open detail sheet', async () => {
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
    },
  });
  try {
    await h.flush();

    // Tapping archived interactive agent card opens Agent Detail sheet with Resurrect
    const archivedMain = h.qs('.magnus-agent-card[data-agent-id="mag-3"] .magnus-card-main');
    await h.click(archivedMain);
    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), false);
    assert.equal(h.$('magnus-agent-title').textContent, 'old-owl');
    assert.ok(h.qs('#magnus-agent-body [data-action="resurrect_agent"]'), 'Resurrect button present for archived interactive agent');
    await h.click('magnus-agent-close');
    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), true);

    // Tapping info button on bridged agent opens detail sheet with "Open chat thread"
    const neonInfo = h.qs('.magnus-agent-card[data-agent-id="mag-1"] .magnus-card-info');
    await h.click(neonInfo);
    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), false);
    const openChatBtn = h.qs('#magnus-agent-body .magnus-primary-btn');
    assert.ok(openChatBtn, 'Open chat button present for bridged agent');
    await h.click(openChatBtn);
    await h.flush();
    assert.equal(h.$('thread-view').classList.contains('hidden'), false);
    assert.equal(h.win.location.hash, '#/c/vint');
  } finally {
    h.teardown();
  }
});

test('SSE magnus enforces source_epoch + monotonic seq, clears on unavailable, and rehydrates on reconnect', async () => {
  let getCount = 0;
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => {
        getCount++;
        return { status: 200, body: sampleSnapshot({ source_epoch: 'epoch-1', seq: 10 }) };
      },
    },
  });
  try {
    await h.flush();
    assert.equal(getCount, 1);
    assert.match(h.$('magnus-content').textContent, /Neon/);

    // Stale seq (9 <= 10) in same epoch MUST be ignored
    await h.sseNamed('magnus', {
      schema_version: 1,
      source_epoch: 'epoch-1',
      seq: 9,
      op: 'replace',
      snapshot: sampleSnapshot({
        source_epoch: 'epoch-1',
        seq: 9,
        agents: [{ ...sampleSnapshot().agents[0], name: 'STALE-AGENT' }],
      }),
    });
    assert.doesNotMatch(h.$('magnus-content').textContent, /STALE-AGENT/);
    assert.match(h.$('magnus-content').textContent, /Neon/);

    // Higher seq (11 > 10) in same epoch MUST apply
    await h.sseNamed('magnus', {
      schema_version: 1,
      source_epoch: 'epoch-1',
      seq: 11,
      op: 'replace',
      snapshot: sampleSnapshot({
        source_epoch: 'epoch-1',
        seq: 11,
        agents: [{ ...sampleSnapshot().agents[0], name: 'Neon-Updated' }],
      }),
    });
    assert.match(h.$('magnus-content').textContent, /Neon-Updated/);

    // New source_epoch resets seq tracking (seq: 1 accepted)
    await h.sseNamed('magnus', {
      schema_version: 1,
      source_epoch: 'epoch-2',
      seq: 1,
      op: 'replace',
      snapshot: sampleSnapshot({
        source_epoch: 'epoch-2',
        seq: 1,
        agents: [{ ...sampleSnapshot().agents[0], name: 'Epoch2-Agent' }],
      }),
    });
    assert.match(h.$('magnus-content').textContent, /Epoch2-Agent/);

    // op: 'unavailable' clears roster immediately and shows honest state
    await h.sseNamed('magnus', {
      schema_version: 1,
      source_epoch: null,
      seq: 0,
      op: 'unavailable',
      reason: 'no-magnus-lease',
    });
    assert.equal(h.$('magnus-content').textContent, '');
    assert.equal(h.$('magnus-state').classList.contains('hidden'), false);
    assert.match(h.$('magnus-state').textContent, /Magnus isn’t connected/);

    // SSE reconnect rehydrates via GET /api/magnus when on Magnus view
    h.es().emitOpen();
    await h.flush();
    assert.equal(getCount, 2);
    assert.match(h.$('magnus-content').textContent, /Neon/);
  } finally {
    h.teardown();
  }
});

test('Schema mismatch degrades honestly without showing stale agents', async () => {
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: { schema_version: 99, available: true, agents: [] } }),
    },
  });
  try {
    await h.flush();
    assert.equal(h.$('magnus-state').classList.contains('hidden'), false);
    assert.match(h.$('magnus-state').textContent, /version mismatch/i);
    assert.equal(h.qsa('.magnus-agent-card').length, 0);
  } finally {
    h.teardown();
  }
});

test('On-demand review reader loads rounds, switches rounds, handles 503, and ignores stale fetches', async () => {
  let resolveSlow;
  let slowMode = false;
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
      '/api/magnus/reviews/rev-1': (call) => {
        if (slowMode) return new Promise((r) => { resolveSlow = r; });
        const round2 = !call.url.includes('round=1');
        return {
          status: 200,
          body: {
            schema_version: 1,
            available: true,
            id: 'rev-1',
            rounds: [
              {
                number: 1,
                state: 'changes-requested',
                created_at: '2024-07-03T09:30:00Z',
                markdown: 'Round one summary',
                findings: [{ id: 'f1', severity: 'high', title: 'Missing auth check', body: 'Check token.', status: 'fixed' }],
              },
              {
                number: 2,
                state: 'approve',
                created_at: '2024-07-03T10:10:00Z',
                markdown: 'Round two looks great',
                findings: [{ id: 'f2', severity: 'low', title: 'Minor polish', body: 'Rename helper.', status: 'open' }],
              },
            ],
            round: round2
              ? { number: 2, state: 'approve', created_at: '2024-07-03T10:10:00Z', markdown: 'Round two looks great', findings: [{ id: 'f2', severity: 'low', title: 'Minor polish', body: 'Rename helper.', status: 'open' }] }
              : { number: 1, state: 'changes-requested', created_at: '2024-07-03T09:30:00Z', markdown: 'Round one summary', findings: [{ id: 'f1', severity: 'high', title: 'Missing auth check', body: 'Check token.', status: 'fixed' }] },
          },
        };
      },
    },
  });
  try {
    await h.flush();
    await h.click(h.qs('.magnus-review-card[data-review-id="rev-1"]'));
    await h.flush();

    assert.equal(h.$('magnus-review-sheet').classList.contains('hidden'), false);
    assert.match(h.$('magnus-review-body').textContent, /Minor polish/);
    assert.match(h.$('magnus-review-body').textContent, /Round two looks great/);

    // Switch to Round 1
    const r1Btn = h.qsa('#magnus-review-rounds .magnus-chip').find((b) => b.textContent === 'Round 1');
    assert.ok(r1Btn, 'Round 1 button rendered');
    await h.click(r1Btn);
    await h.flush();
    assert.match(h.$('magnus-review-body').textContent, /Missing auth check/);
    assert.match(h.$('magnus-review-body').textContent, /Round one summary/);

    // Close and verify stale slow fetch does not overwrite
    await h.click('magnus-review-close');
    slowMode = true;
    await h.click(h.qs('.magnus-review-card[data-review-id="rev-1"]'));
    await h.click('magnus-review-close');
    resolveSlow({ status: 200, body: { id: 'rev-1', rounds: [{ number: 2, markdown: 'STALE REVIEW' }] } });
    await h.flush();
    assert.equal(h.$('magnus-review-sheet').classList.contains('hidden'), true);
    assert.doesNotMatch(h.$('magnus-review-body').textContent, /STALE REVIEW/);

    // 503 unavailable review detail renders honest message
    slowMode = false;
    h.handlers['/api/magnus/reviews/rev-1'] = () => ({ status: 503, body: { available: false, reason: 'no-magnus-lease' } });
    await h.click(h.qs('.magnus-review-card[data-review-id="rev-1"]'));
    await h.flush();
    assert.match(h.$('magnus-review-body').textContent, /Magnus is unavailable right now/);
  } finally {
    h.teardown();
  }
});

test('Phase 2: Create agent sheet validates input, posts create_agent intent, and tracks SSE receipt lifecycle', async () => {
  let snapSeq = 5;
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot({ seq: snapSeq }) }),
      '/api/magnus/intents': (call) => ({
        status: 202,
        body: {
          intent_id: 'int-create-1',
          client_id: call.body.client_id,
          action: call.body.action,
          status: 'pending',
          created_at: '2024-07-03T10:15:00Z',
          updated_at: '2024-07-03T10:15:00Z',
        },
      }),
    },
  });
  try {
    await h.flush();
    assert.equal(h.$('magnus-new-btn').classList.contains('hidden'), false);
    await h.click('magnus-new-btn');
    assert.equal(h.$('magnus-create-sheet').classList.contains('hidden'), false);

    // Choose Antigravity provider
    await h.click(h.qs('#magnus-create-providers [data-provider="agy"]'));
    h.$('magnus-create-name').value = 'bad/name';
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();
    assert.equal(h.callsTo('/api/magnus/intents').length, 0, 'invalid name blocked client-side');
    assert.equal(h.$('magnus-create-error').classList.contains('hidden'), false);

    // Oversized >8192 byte task blocked client-side
    h.$('magnus-create-name').value = 'spark';
    h.$('magnus-create-task').value = 'x'.repeat(8200);
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();
    assert.equal(h.callsTo('/api/magnus/intents').length, 0, 'oversized task blocked client-side');

    // Valid submit posts create_agent with chosen provider and allowlisted project_id
    h.$('magnus-create-task').value = 'Check recent logs';
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();

    const call = h.lastCallTo('/api/magnus/intents');
    assert.ok(call, 'POST /api/magnus/intents fired');
    assert.equal(call.method, 'POST');
    assert.equal(call.body.schema_version, 1);
    assert.match(call.body.client_id, /^[A-Za-z0-9_.-]{1,128}$/);
    assert.equal(call.body.action, 'create_agent');
    assert.deepEqual(call.body.args, {
      project_id: 'proj-ws',
      provider: 'agy',
      name: 'spark',
      initial_message: 'Check recent logs',
    });
    assert.equal(h.$('magnus-create-sheet').classList.contains('hidden'), true);
    assert.match(h.$('magnus-intent-bar').textContent, /Create agent…/);

    // SSE magnus_intent transitions to applied and offers Open chat when agent is bridged
    snapSeq = 6;
    await h.sseNamed('magnus_intent', {
      intent_id: 'int-create-1',
      client_id: call.body.client_id,
      action: 'create_agent',
      status: 'applied',
      agent_id: 'mag-1',
    });
    assert.match(h.$('magnus-intent-bar').textContent, /Create agent succeeded/);
    assert.ok(h.qs('#magnus-intent-bar .magnus-intent-open'), 'Open chat jump shown for bridged created agent');

    // SSE indeterminate shows honest warning (never auto-retries create)
    await h.sseNamed('magnus_intent', {
      intent_id: 'int-create-2',
      client_id: 'cid-2',
      action: 'create_agent',
      status: 'indeterminate',
    });
    assert.match(h.$('magnus-intent-bar').textContent, /outcome unknown/i);
  } finally {
    h.teardown();
  }
});

test('Phase 2: Archive requires 2-tap confirm, Resurrect/Suspend/DND post allowlisted intents, and rate limit shows error', async () => {
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
      '/api/magnus/intents': (call) => ({
        status: 202,
        body: {
          intent_id: 'int-' + call.body.action,
          client_id: call.body.client_id,
          action: call.body.action,
          status: 'pending',
        },
      }),
    },
  });
  try {
    await h.flush();

    // 1. DND toggle sends explicit inverse boolean (sampleSnapshot has dnd: true -> false)
    await h.click('magnus-dnd-pill');
    await h.flush();
    let call = h.lastCallTo('/api/magnus/intents');
    assert.equal(call.body.action, 'toggle_dnd');
    assert.deepEqual(call.body.args, { dnd: false });

    // 2. Archive requires 2-tap confirm
    await h.click(h.qs('.magnus-agent-card[data-agent-id="mag-1"] .magnus-card-info'));
    const beforeArchive = h.callsTo('/api/magnus/intents').length;
    await h.click(h.qs('#magnus-agent-body [data-action="archive_agent"]'));
    assert.equal(h.callsTo('/api/magnus/intents').length, beforeArchive, 'first tap only asks for confirmation');
    await h.click(h.qs('#magnus-agent-body [data-action="confirm_archive"]'));
    await h.flush();
    call = h.lastCallTo('/api/magnus/intents');
    assert.equal(call.body.action, 'archive_agent');
    assert.deepEqual(call.body.args, { agent_id: 'mag-1' });
    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), true);

    // 3. Resurrect archived interactive agent
    await h.click(h.qs('.magnus-agent-card[data-agent-id="mag-3"] .magnus-card-main'));
    await h.click(h.qs('#magnus-agent-body [data-action="resurrect_agent"]'));
    await h.flush();
    call = h.lastCallTo('/api/magnus/intents');
    assert.equal(call.body.action, 'resurrect_agent');
    assert.deepEqual(call.body.args, { agent_id: 'mag-3' });

    // 4. Reconnect rehydrates non-terminal pending intents via GET /api/magnus/intents/:id
    h.handlers['/api/magnus/intents/int-resurrect_agent'] = () => ({
      status: 200,
      body: { intent_id: 'int-resurrect_agent', client_id: call.body.client_id, action: 'resurrect_agent', status: 'applied', agent_id: 'mag-3' },
    });
    h.es().emitOpen();
    await h.flush();
    assert.ok(h.callsTo('/api/magnus/intents/int-resurrect_agent').length >= 1, 'pending intent rehydrated on reconnect');
    assert.match(h.$('magnus-intent-bar').textContent, /Resurrect agent succeeded/);

    // 5. 429 rate-limit surfaces honest error inside Create sheet
    h.handlers['/api/magnus/intents'] = () => ({ status: 429, body: { error: 'rate-limited', detail: 'Too many creates — try again later.' } });
    await h.click('magnus-new-btn');
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();
    assert.equal(h.$('magnus-create-sheet').classList.contains('hidden'), false);
    assert.match(h.$('magnus-create-error').textContent, /Too many creates/);
  } finally {
    h.teardown();
  }
});

test('Phase 2: Suspend/Resume are Claude-only and unbridged created agent shows Connecting state', async () => {
  const snap = sampleSnapshot({
    agents: [
      ...sampleSnapshot().agents,
      {
        id: 'mag-claude-run',
        bridge_contact_id: null,
        name: 'swift-claude',
        directory: '/Users/hrishikeshs/workspace',
        project_id: 'proj-ws',
        provider: 'claude',
        model: null,
        kind: 'interactive',
        status: 'running',
        health: 'ok',
        expertise: [],
        attention_count: 0,
        busy: false,
        created_at: '2024-07-03T10:00:00Z',
        purged_at: null,
      },
      {
        id: 'mag-unbridged-codex',
        bridge_contact_id: null,
        name: 'keen-lynx',
        directory: '/Users/hrishikeshs/workspace',
        project_id: 'proj-ws',
        provider: 'codex',
        model: null,
        kind: 'interactive',
        status: 'running',
        health: 'ok',
        expertise: [],
        attention_count: 0,
        busy: false,
        created_at: '2024-07-03T10:15:00Z',
        purged_at: null,
      },
    ],
  });
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: snap }),
    },
  });
  try {
    await h.flush();

    // Agy running agent (mag-1) MUST NOT show Suspend
    await h.click(h.qs('.magnus-agent-card[data-agent-id="mag-1"] .magnus-card-info'));
    assert.equal(h.qs('#magnus-agent-body [data-action="suspend_agent"]'), null, 'agy must not expose Suspend');
    await h.click('magnus-agent-close');

    // Codex running agent (mag-unbridged-codex) MUST NOT show Suspend
    await h.click(h.qs('.magnus-agent-card[data-agent-id="mag-unbridged-codex"] .magnus-card-main'));
    assert.equal(h.qs('#magnus-agent-body [data-action="suspend_agent"]'), null, 'codex must not expose Suspend');
    await h.click('magnus-agent-close');

    // Claude running agent (mag-claude-run) DOES expose Suspend
    await h.click(h.qs('.magnus-agent-card[data-agent-id="mag-claude-run"] .magnus-card-main'));
    assert.ok(h.qs('#magnus-agent-body [data-action="suspend_agent"]'), 'claude exposes Suspend');
    await h.click('magnus-agent-close');

    // Applied create_agent for unbridged keen-lynx shows Connecting + Inspect (not Open chat, not retry)
    await h.sseNamed('magnus_intent', {
      intent_id: 'int-keen',
      client_id: 'cid-keen',
      action: 'create_agent',
      status: 'applied',
      agent_id: 'mag-unbridged-codex',
    });
    assert.match(h.$('magnus-intent-bar').textContent, /connecting to Bridge/i);
    assert.match(h.$('magnus-intent-bar').textContent, /do not retry create/i);
    const inspectBtn = h.qs('#magnus-intent-bar .magnus-intent-open');
    assert.ok(inspectBtn, 'Inspect button shown for unbridged created agent');
    assert.equal(inspectBtn.textContent, 'Inspect');
  } finally {
    h.teardown();
  }
});

test('Phase 2 B2: Agent name validation matches backend ^[A-Za-z0-9][A-Za-z0-9-]*$ (<=64)', async () => {
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
      '/api/magnus/intents': (call) => ({
        status: 202,
        body: { intent_id: 'int-name', client_id: call.body.client_id, action: 'create_agent', status: 'pending' },
      }),
    },
  });
  try {
    await h.flush();
    await h.click('magnus-new-btn');

    for (const bad of ['has space', 'under_score', '-leading-dash', 'dot.name', 'a'.repeat(65)]) {
      h.$('magnus-create-name').value = bad;
      h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
      await h.flush();
      assert.equal(h.callsTo('/api/magnus/intents').length, 0, `rejected invalid name ${JSON.stringify(bad)}`);
      assert.equal(h.$('magnus-create-error').classList.contains('hidden'), false);
    }

    h.$('magnus-create-name').value = 'spark-2';
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();
    assert.equal(h.callsTo('/api/magnus/intents').length, 1, 'accepted valid ^[A-Za-z0-9][A-Za-z0-9-]*$ name');
    assert.equal(h.lastCallTo('/api/magnus/intents').body.args.name, 'spark-2');
  } finally {
    h.teardown();
  }
});

test('Phase 2 B1: Lost POST response persists exact client_id, blocks duplicate create, and recovers idempotently', async () => {
  let attempt = 0;
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
      '/api/magnus/intents': (call) => {
        attempt++;
        if (attempt === 1) throw new Error('network dropped after server received POST');
        return {
          status: 200,
          body: {
            intent_id: 'int-recovered-1',
            client_id: call.body.client_id,
            action: call.body.action,
            status: 'pending',
          },
        };
      },
    },
  });
  try {
    await h.flush();
    await h.click('magnus-new-btn');
    await h.click(h.qs('#magnus-create-providers [data-provider="codex"]'));
    h.$('magnus-create-name').value = 'nova-1';
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();

    const firstCall = h.callsTo('/api/magnus/intents')[0];
    assert.ok(firstCall, 'initial POST attempted');
    const savedRaw = h.win.localStorage.getItem('magnusInflightIntent');
    assert.ok(savedRaw, 'exact outbound payload persisted in localStorage');
    const saved = JSON.parse(savedRaw);
    assert.equal(saved.client_id, firstCall.body.client_id);
    assert.deepEqual(saved.args, firstCall.body.args);

    // + New button is disabled while ambiguous create is unresolved (no duplicate client_id!)
    assert.equal(h.$('magnus-new-btn').disabled, true, 'create button locked during ambiguous recovery');
    assert.match(h.$('magnus-intent-bar').textContent, /do not retry create/i);

    // Clicking Check status re-POSTs the EXACT SAME client_id + body
    await h.click(h.qs('#magnus-intent-bar [data-action="recover_intent"]'));
    await h.flush();
    const calls = h.callsTo('/api/magnus/intents');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.client_id, firstCall.body.client_id, 'recovery reused exact client_id');
    assert.deepEqual(calls[1].body.args, firstCall.body.args, 'recovery reused exact args');

    // Inflight cleared; non-terminal receipt persisted for reload survival; create unlocked
    assert.equal(h.win.localStorage.getItem('magnusInflightIntent'), null);
    const pendingSaved = JSON.parse(h.win.localStorage.getItem('magnusPendingIntents'));
    assert.equal(pendingSaved.length, 1);
    assert.equal(pendingSaved[0].intent_id, 'int-recovered-1');
    assert.equal(h.$('magnus-new-btn').disabled, false);
  } finally {
    h.teardown();
  }
});

test('Phase 2 B1: PWA reload rehydrates persisted pending receipts and ambiguous inflight create', async () => {
  // Part A: Cold reload with persisted non-terminal receipt rehydrates via GET /api/magnus/intents/:id
  const h1 = await loadApp({
    url: 'http://localhost/#/magnus',
    localStorage: {
      magnusPendingIntents: JSON.stringify([{
        intent_id: 'int-survive-reload',
        client_id: 'intent-abc',
        action: 'create_agent',
        status: 'dispatched',
      }]),
    },
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
      '/api/magnus/intents/int-survive-reload': () => ({
        status: 200,
        body: {
          intent_id: 'int-survive-reload',
          client_id: 'intent-abc',
          action: 'create_agent',
          status: 'applied',
          agent_id: 'mag-1',
        },
      }),
    },
  });
  try {
    await h1.flush();
    assert.ok(h1.callsTo('/api/magnus/intents/int-survive-reload').length >= 1, 'persisted intent polled after reload');
    assert.match(h1.$('magnus-intent-bar').textContent, /Create agent succeeded/);
    assert.equal(h1.win.localStorage.getItem('magnusPendingIntents'), null, 'terminal receipt cleared from storage');
  } finally {
    h1.teardown();
  }

  // Part B: Cold reload with persisted ambiguous inflight create recovers with exact same client_id
  const inflight = {
    schema_version: 1,
    client_id: 'intent-exact-reload-id',
    action: 'create_agent',
    args: { project_id: 'proj-ws', provider: 'agy', name: 'reloaded-1' },
  };
  const h2 = await loadApp({
    url: 'http://localhost/#/magnus',
    localStorage: {
      magnusInflightIntent: JSON.stringify(inflight),
    },
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
      '/api/magnus/intents': (call) => ({
        status: 200,
        body: {
          intent_id: 'int-from-reload',
          client_id: call.body.client_id,
          action: call.body.action,
          status: 'applied',
          agent_id: 'mag-1',
        },
      }),
    },
  });
  try {
    await h2.flush();
    const post = h2.lastCallTo('/api/magnus/intents');
    assert.ok(post, 'persisted inflight intent recovered automatically on reload');
    assert.equal(post.body.client_id, 'intent-exact-reload-id', 'reload recovery used exact persisted client_id');
    assert.deepEqual(post.body.args, inflight.args);
    assert.equal(h2.win.localStorage.getItem('magnusInflightIntent'), null);
    assert.match(h2.$('magnus-intent-bar').textContent, /Create agent succeeded/);
  } finally {
    h2.teardown();
  }
});

test('Phase 2 B3: Lifecycle actions cannot overwrite or clear an unresolved ambiguous create_agent', async () => {
  let attempt = 0;
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
      '/api/magnus/intents': (call) => {
        attempt++;
        if (attempt === 1) throw new Error('dropped create response');
        return {
          status: 200,
          body: { intent_id: 'int-create-safe', client_id: call.body.client_id, action: call.body.action, status: 'applied', agent_id: 'mag-1' },
        };
      },
    },
  });
  try {
    await h.flush();
    await h.click('magnus-new-btn');
    h.$('magnus-create-name').value = 'safe-1';
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();

    const createCall = h.callsTo('/api/magnus/intents')[0];
    assert.ok(createCall, 'create attempted');
    assert.equal(h.$('magnus-dnd-pill').disabled, true, 'DND disabled while inflight create unresolved');

    // Attempt an Archive action from Agent Detail while create is unresolved
    await h.click(h.qs('.magnus-agent-card[data-agent-id="mag-1"] .magnus-card-info'));
    await h.click(h.qs('#magnus-agent-body [data-action="archive_agent"]'));
    await h.click(h.qs('#magnus-agent-body [data-action="confirm_archive"]'));
    await h.flush();

    // No archive POST was sent, stored create payload is untouched, and + New remains locked
    assert.equal(h.callsTo('/api/magnus/intents').length, 1, 'archive blocked from overwriting inflight create');
    const saved = JSON.parse(h.win.localStorage.getItem('magnusInflightIntent'));
    assert.equal(saved.client_id, createCall.body.client_id);
    assert.equal(saved.action, 'create_agent');
    assert.equal(h.$('magnus-new-btn').disabled, true);

    // Recovery uses exact original create_agent payload
    await h.click(h.qs('#magnus-intent-bar [data-action="recover_intent"]'));
    await h.flush();
    const calls = h.callsTo('/api/magnus/intents');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.client_id, createCall.body.client_id);
    assert.equal(calls[1].body.action, 'create_agent');
    assert.equal(calls[1].body.args.name, 'safe-1');
    assert.equal(h.win.localStorage.getItem('magnusInflightIntent'), null);
  } finally {
    h.teardown();
  }
});

test('Phase 2 B4: Unstructured proxy 503 preserves create recovery, while Bridge JSON magnus-unavailable clears it', async () => {
  let mode = 'html-503';
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
      '/api/magnus/intents': (call) => {
        if (mode === 'html-503') {
          // Simulate a reverse-proxy/tailnet 503 HTML error page (non-JSON body)
          return {
            ok: false,
            status: 503,
            async json() { throw new SyntaxError('Unexpected token < in JSON'); },
            async text() { return '<html>503 Service Unavailable</html>'; },
            headers: { get() { return 'text/html'; } },
          };
        }
        if (mode === 'bridge-503') {
          return {
            status: 503,
            body: { error: 'magnus-unavailable', detail: 'Magnus is unavailable right now.' },
          };
        }
        return {
          status: 200,
          body: { intent_id: 'int-after-503', client_id: call.body.client_id, action: call.body.action, status: 'applied', agent_id: 'mag-1' },
        };
      },
    },
  });
  try {
    await h.flush();

    // 1. HTML/proxy 503 MUST treat create as ambiguous and keep exact payload persisted
    await h.click('magnus-new-btn');
    h.$('magnus-create-name').value = 'proxy-1';
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();

    const first = h.callsTo('/api/magnus/intents')[0];
    assert.ok(h.win.localStorage.getItem('magnusInflightIntent'), 'HTML 503 preserved inflight create');
    assert.equal(h.$('magnus-new-btn').disabled, true, 'HTML 503 kept create locked');

    // Recover with exact same client_id once Bridge is reachable
    mode = 'ok';
    await h.click(h.qs('#magnus-intent-bar [data-action="recover_intent"]'));
    await h.flush();
    assert.equal(h.callsTo('/api/magnus/intents')[1].body.client_id, first.body.client_id);
    assert.equal(h.win.localStorage.getItem('magnusInflightIntent'), null);

    // 2. Known Bridge JSON 503 (magnus-unavailable) definitively clears inflight and surfaces error
    mode = 'bridge-503';
    await h.click('magnus-new-btn');
    h.$('magnus-create-name').value = 'bridge-503-test';
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();
    assert.equal(h.win.localStorage.getItem('magnusInflightIntent'), null, 'known Bridge 503 cleared inflight');
    assert.equal(h.$('magnus-new-btn').disabled, false, 'known Bridge 503 left create unlocked');
    assert.equal(h.$('magnus-create-sheet').classList.contains('hidden'), false);
    assert.match(h.$('magnus-create-error').textContent, /Magnus is unavailable/);
  } finally {
    h.teardown();
  }
});

test('Pass 1: bottom thumb-zone tabs, badges, thread Magnus inspector, and [end-response] cleanup', async () => {
  const h = await loadApp({
    handlers: {
      '/api/magnus': () => ({ status: 200, body: sampleSnapshot() }),
    },
  });
  try {
    await h.flush();
    // Background Magnus load lights up tab badge and menu attention dot immediately
    assert.equal(h.$('tab-chats').classList.contains('active'), true);
    assert.equal(h.$('tab-magnus-badge').classList.contains('hidden'), false);
    assert.match(h.$('tab-magnus-badge').textContent, /^!\s*2$/); // 1 attn + 1 unread review
    assert.equal(h.$('menu-attn-dot').classList.contains('hidden'), false);

    // Unread reply strips [end-response] from bubble and list preview, and updates Chats tab badge
    await h.sse({
      id: 901,
      type: 'reply',
      agent: 'vint',
      name: 'vint',
      text: '[thinking]checking layout[end-thinking][response]All mobile targets are 44px+[end-response]',
      ts: '2026-12-13T00:10:00Z',
    });
    assert.equal(h.$('tab-chats-badge').textContent, '1');
    const vintRow = h.qsa('#contact-list .row').find((r) => r.dataset.contactId === 'vint');
    assert.doesNotMatch(vintRow.querySelector('.row-preview').textContent, /\[end-response\]/);

    // Switch to Magnus via bottom tab
    await h.click('tab-magnus');
    await h.flush();
    assert.equal(h.win.location.hash, '#/magnus');
    assert.equal(h.$('tab-magnus').classList.contains('active'), true);
    assert.equal(h.$('tab-chats').classList.contains('active'), false);

    // Open bridged agent thread -> thread header shows Magnus inspector button (🧭)
    await h.click('tab-chats');
    await h.flush();
    await h.openContact('vint');
    assert.equal(h.$('thread-magnus-btn').classList.contains('hidden'), false);
    const feedText = h.$('feed').textContent;
    assert.match(feedText, /All mobile targets are 44px\+/);
    assert.doesNotMatch(feedText, /\[end-response\]/);

    await h.click('thread-magnus-btn');
    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), false);
    assert.equal(h.$('magnus-agent-title').textContent, 'Neon');
    // Already in vint's thread -> no redundant "Open chat thread ->" button
    const btns = h.qsa('#magnus-agent-body button').map((b) => b.textContent);
    assert.ok(!btns.some((t) => /Open chat thread/.test(t)), 'omits Open chat thread when already in that thread');
  } finally {
    h.teardown();
  }
});

test('Pass 1: smart roster sorting, >3 archived collapse, interactive project filter, and structured review markdown', async () => {
  const snap = sampleSnapshot({
    agents: [
      { id: 'z-idle', bridge_contact_id: null, name: 'zeta', directory: '/Users/hrishikeshs/workspace', project_id: 'proj-ws', provider: 'claude', model: null, kind: 'interactive', status: 'running', health: 'ok', expertise: [], attention_count: 0, busy: false, created_at: '2024-07-01T00:00:00Z', purged_at: null },
      { id: 'a-attn', bridge_contact_id: 'vint', name: 'alpha', directory: '/Users/hrishikeshs/workspace', project_id: 'proj-ws', provider: 'agy', model: null, kind: 'interactive', status: 'running', health: 'healthy', expertise: [], attention_count: 1, busy: false, created_at: '2024-07-02T00:00:00Z', purged_at: null },
      { id: 'arch-1', bridge_contact_id: null, name: 'arch-old', directory: '/Users/hrishikeshs/workspace', project_id: 'proj-ws', provider: 'claude', model: null, kind: 'interactive', status: 'purged', health: null, expertise: [], attention_count: 0, busy: false, created_at: '2024-06-01T00:00:00Z', purged_at: '2024-06-02T00:00:00Z' },
      { id: 'arch-2', bridge_contact_id: null, name: 'arch-mid1', directory: '/Users/hrishikeshs/workspace/magnus', project_id: 'proj-mag', provider: 'claude', model: null, kind: 'interactive', status: 'purged', health: null, expertise: [], attention_count: 0, busy: false, created_at: '2024-06-03T00:00:00Z', purged_at: '2024-06-04T00:00:00Z' },
      { id: 'arch-3', bridge_contact_id: null, name: 'arch-mid2', directory: '/Users/hrishikeshs/workspace/magnus', project_id: 'proj-mag', provider: 'claude', model: null, kind: 'interactive', status: 'purged', health: null, expertise: [], attention_count: 0, busy: false, created_at: '2024-06-05T00:00:00Z', purged_at: '2024-06-06T00:00:00Z' },
      { id: 'arch-4', bridge_contact_id: null, name: 'arch-newest', directory: '/Users/hrishikeshs/workspace/magnus', project_id: 'proj-mag', provider: 'codex', model: null, kind: 'interactive', status: 'purged', health: null, expertise: [], attention_count: 0, busy: false, created_at: '2024-06-07T00:00:00Z', purged_at: '2024-06-10T00:00:00Z' },
    ],
    projects: [
      { id: 'proj-mag', name: 'magnus', directory: '/Users/hrishikeshs/workspace/magnus', agent_count: 3, active_count: 0, attention_count: 0, coord: { available: false, updated_at: null, active_work_count: 0, decision_count: 0, discovery_count: 0 } },
      { id: 'proj-ws', name: 'workspace', directory: '/Users/hrishikeshs/workspace', agent_count: 3, active_count: 2, attention_count: 1, coord: { available: true, updated_at: null, active_work_count: 1, decision_count: 1, discovery_count: 1 } },
    ],
  });
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: snap }),
      '/api/magnus/reviews/rev-1': () => ({
        status: 200,
        body: {
          schema_version: 1,
          available: true,
          id: 'rev-1',
          rounds: [{
            number: 2,
            state: 'changes-requested',
            created_at: '2024-07-03T10:10:00Z',
            markdown: '## Summary\n- Checked layout\n- Verified contrast\n\n```js\nconst touchMin = 44;\n```',
            findings: [{ id: 'f1', severity: 'high', title: 'Header overflow', body: '> Quote block\n\nFix `.magnus-header`.', status: 'open' }],
          }],
        },
      }),
    },
  });
  try {
    await h.flush();
    // Active sorted with attention first (alpha before zeta)
    const activeNames = h.qsa('.magnus-section:first-child .magnus-agent-card .magnus-card-name').map((n) => n.textContent);
    assert.deepEqual(activeNames, ['alpha', 'zeta']);

    // >3 archived collapses by default and sorts newest purged_at first
    const details = h.qs('.magnus-archived-details');
    assert.ok(details, 'archived disclosure rendered');
    assert.equal(details.hasAttribute('open'), false, '>3 archived collapsed by default');
    const archivedNames = Array.from(details.querySelectorAll('.magnus-agent-card .magnus-card-name')).map((n) => n.textContent);
    assert.equal(archivedNames[0], 'arch-newest');

    // Interactive project card: tap main filters to proj-mag; tap + New preselects proj-mag
    const magProjCard = h.qs('.magnus-project-card[data-project-id="proj-mag"]');
    await h.click(magProjCard.querySelector('[data-action="new_in_project"]'));
    assert.equal(h.$('magnus-create-sheet').classList.contains('hidden'), false);
    assert.equal(h.$('magnus-create-project').value, 'proj-mag');
    await h.click('magnus-create-close');

    await h.click(magProjCard.querySelector('.magnus-project-main'));
    assert.equal(h.$('magnus-project-filter-bar').classList.contains('hidden'), false);
    assert.match(h.$('magnus-project-filter-bar').textContent, /Project: magnus/);
    await h.click(h.qs('[data-action="clear_project_filter"]'));
    assert.equal(h.$('magnus-project-filter-bar').classList.contains('hidden'), true);

    // Structured review markdown renders headings, lists, blockquotes, and fenced code blocks
    await h.click(h.qs('.magnus-review-card[data-review-id="rev-1"]'));
    await h.flush();
    assert.ok(h.qs('#magnus-review-body .md-heading'), 'renders markdown heading');
    assert.equal(h.qsa('#magnus-review-body .md-list li').length, 2, 'renders markdown list items');
    assert.ok(h.qs('#magnus-review-body .md-pre code'), 'renders fenced code block');
    assert.ok(h.qs('#magnus-review-body .md-quote'), 'renders markdown blockquote');
    await h.click('magnus-review-close');

    // Pass 2: unbridged active agent displays explicit "connecting…" reason (and "8-agent cap" when 8 are bridged)
    const zetaCard = h.qs('.magnus-agent-card[data-agent-id="z-idle"]');
    assert.match(zetaCard.textContent, /connecting…/);
    await h.click(zetaCard.querySelector('.magnus-card-main'));
    assert.match(h.$('magnus-agent-body').textContent, /waiting for Magnus to capture the provider session ID/);
    await h.click('magnus-agent-close');
  } finally {
    h.teardown();
  }
});

test('Explicit channels: Magnus tab splits active Projects from collapsible Available repos and matches multi-folder channel jumps', async () => {
  const snap = sampleSnapshot({
    projects: [
      { id: 'proj-ow', name: 'options-whisper', directory: '/Users/hrishikeshs/workspace/options-whisper', agent_count: 2, active_count: 2, attention_count: 0, coord: { available: false, updated_at: null, active_work_count: 0, decision_count: 0, discovery_count: 0 } },
      { id: 'proj-zero-1', name: 'bridge', directory: '/Users/hrishikeshs/workspace/bridge', agent_count: 0, active_count: 0, attention_count: 0, coord: { available: false, updated_at: null, active_work_count: 0, decision_count: 0, discovery_count: 0 } },
      { id: 'proj-zero-2', name: 'magnus', directory: '/Users/hrishikeshs/workspace/magnus', agent_count: 0, active_count: 0, attention_count: 0, coord: { available: false, updated_at: null, active_work_count: 0, decision_count: 0, discovery_count: 0 } },
    ],
  });
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    status: {
      contacts: [],
      rooms: [
        { id: 'room:crew', name: '#crew' },
        {
          id: 'room:project:multi1234567',
          name: '#infra',
          kind: 'project',
          directory: '/Users/hrishikeshs/workspace/options-whisper',
          folders: ['/Users/hrishikeshs/workspace/options-whisper', '/Users/hrishikeshs/workspace/bridge'],
          members: [],
        },
      ],
      my_status: '',
      version: 'test',
      started: 1700000000,
      now: 1700000100,
    },
    handlers: {
      '/api/magnus': () => ({ status: 200, body: snap }),
    },
  });
  try {
    await h.flush();
    // Active projects render in "Projects (1)" section; 0-agent repos tuck into collapsed "Available repos (2)".
    const titles = h.qsa('#magnus-content .magnus-section-title').map((el) => el.textContent);
    assert.ok(titles.includes('Projects (1)'), 'active project renders in Projects section');

    const reposDetails = h.qs('#magnus-content .magnus-repos-details');
    assert.ok(reposDetails, '0-agent repos render in collapsible Available repos section');
    assert.equal(reposDetails.hasAttribute('open'), false, 'Available repos collapsed by default when active projects exist');
    assert.match(reposDetails.querySelector('summary').textContent, /Available repos \(2\)/);

    // Multi-folder channel jump button matches the second folder (bridge) inside Available repos too!
    const bridgeCard = reposDetails.querySelector('.magnus-project-card[data-project-id="proj-zero-1"]');
    const jumpBtn = bridgeCard.querySelector('[data-action="open_project_channel"]');
    assert.ok(jumpBtn, 'second folder in multi-folder channel links to #infra');
    assert.equal(jumpBtn.textContent, '#infra');

    // Unassigned repo (magnus) has no channel jump button, only + New.
    const magCard = reposDetails.querySelector('.magnus-project-card[data-project-id="proj-zero-2"]');
    assert.equal(magCard.querySelector('[data-action="open_project_channel"]'), null);
    assert.ok(magCard.querySelector('[data-action="new_in_project"]'));
  } finally {
    h.teardown();
  }
});

test('Model picker: populates per-provider models, omits model on Default, and sends chosen args.model', async () => {
  const snap = sampleSnapshot({
    models: {
      claude: [
        { id: 'claude-opus-5', label: 'claude-opus-5', default: true },
        { id: 'sonnet', label: 'Claude Sonnet', default: false },
      ],
      codex: [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', default: false },
        { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', default: true },
      ],
      agy: [
        { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', default: false },
        { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)', default: true },
      ],
    },
  });
  const h = await loadApp({
    url: 'http://localhost/#/magnus',
    handlers: {
      '/api/magnus': () => ({ status: 200, body: snap }),
      '/api/magnus/intents': (call) => ({
        status: 202,
        body: {
          receipt: {
            intent_id: 'int-model-' + Math.random().toString(36).slice(2, 6),
            client_id: call.body.client_id,
            action: call.body.action,
            status: 'applied',
            agent_id: 'mag-1',
          },
        },
      }),
    },
  });
  try {
    await h.flush();
    await h.click('magnus-new-btn');

    // Starts on Claude: Default shows configured Claude default, plus discovered Claude options.
    const modelSel = h.$('magnus-create-model');
    assert.equal(modelSel.value, '');
    assert.match(modelSel.options[0].textContent, /Default \(claude-opus-5\)/);
    assert.deepEqual(
      Array.from(modelSel.options).map((o) => o.value),
      ['', 'claude-opus-5', 'sonnet'],
    );

    // Submitting with Default omits args.model.
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();
    const defaultCall = h.lastCallTo('/api/magnus/intents');
    assert.equal(defaultCall.body.args.provider, 'claude');
    assert.equal('model' in defaultCall.body.args, false, 'Default omits args.model');

    // Reopen, switch to Antigravity, choose Gemini Neon (High), submit -> sends exact args.model.
    await h.click('magnus-new-btn');
    await h.click(h.qs('#magnus-create-providers [data-provider="agy"]'));
    assert.match(modelSel.options[0].textContent, /Default \(Gemini Carbon \(High\)\)/);
    assert.deepEqual(
      Array.from(modelSel.options).map((o) => o.value),
      ['', 'gemini-4-neon-high', 'gemini-4-carbon-high'],
    );
    modelSel.value = 'gemini-4-neon-high';
    h.dispatch('change', modelSel);
    h.$('magnus-create-form').dispatchEvent(new h.win.Event('submit', { bubbles: true, cancelable: true }));
    await h.flush();
    const agyCall = h.lastCallTo('/api/magnus/intents');
    assert.equal(agyCall.body.args.provider, 'agy');
    assert.equal(agyCall.body.args.model, 'gemini-4-neon-high');
  } finally {
    h.teardown();
  }
});

test('Agent detail sheet: Magnus agent offers Compact context above Archive at any % and disables while busy', async () => {
  const snap = sampleSnapshot({
    agents: [
      { id: 'mag-neon', bridge_contact_id: 'c-neon', name: 'Neon', directory: '/Users/hrishikeshs/workspace', project_id: 'proj-ws', provider: 'agy', model: null, kind: 'interactive', status: 'running', health: 'ok', expertise: [], attention_count: 0, busy: false, created_at: '2024-07-01T00:00:00Z', purged_at: null },
      { id: 'mag-busy', bridge_contact_id: 'c-busy', name: 'BusyBee', directory: '/Users/hrishikeshs/workspace', project_id: 'proj-ws', provider: 'claude', model: null, kind: 'interactive', status: 'running', health: 'working', expertise: [], attention_count: 0, busy: true, created_at: '2024-07-01T00:00:00Z', purged_at: null },
    ],
  });
  const h = await loadApp({
    status: {
      contacts: [
        { id: 'c-neon', name: 'Neon', directory: '/Users/hrishikeshs/workspace', status: 'live', health: 'ok', provider: 'agy', transport: 'remote', transport_flavor: 'emacs', attention: false },
        { id: 'c-busy', name: 'BusyBee', directory: '/Users/hrishikeshs/workspace', status: 'live', health: 'working', provider: 'claude', transport: 'remote', transport_flavor: 'emacs', attention: false },
      ],
      rooms: [{ id: 'room:crew', name: '#crew' }],
      my_status: '',
      version: 'test',
      started: 1700000000,
      now: 1700000100,
    },
    handlers: {
      '/api/magnus': () => ({ status: 200, body: snap }),
      '/api/compact': () => ({ status: 200, body: { ok: true } }),
    },
  });
  try {
    await h.flush();
    await h.openContact('Neon');
    // No >=70% header gauge, yet Agent Detail sheet still offers Compact context.
    assert.equal(h.$('ctx-gauge'), null);
    await h.click('thread-magnus-btn');
    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), false);

    const actionBtns = h.qsa('#magnus-agent-body .magnus-agent-actions button');
    assert.equal(actionBtns[0].dataset.action, 'compact_context');
    assert.equal(actionBtns[0].textContent, 'Compact context');
    assert.equal(actionBtns[0].disabled, false);
    assert.equal(actionBtns[actionBtns.length - 1].dataset.action, 'archive_agent');

    // Tapping Compact closes detail sheet, opens confirm sheet, and POSTs /api/compact {agent}.
    await h.click(actionBtns[0]);
    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), true);
    assert.equal(h.$('ctx-confirm').classList.contains('hidden'), false);
    assert.match(h.$('ctx-confirm-msg').textContent, /Compact Neon/);

    await h.click('ctx-confirm-ok');
    await h.flush();
    const call = h.lastCallTo('/api/compact');
    assert.ok(call, '/api/compact was called');
    assert.deepEqual(call.body, { agent: 'c-neon' });
    assert.match(h.$('ctx-toast').textContent, /Compacting Neon/);

    // Reopening while in-flight shows disabled "Compacting…".
    await h.click('thread-magnus-btn');
    const inFlightBtn = h.qs('#magnus-agent-body [data-action="compact_context"]');
    assert.equal(inFlightBtn.disabled, true);
    assert.equal(inFlightBtn.textContent, 'Compacting…');
    await h.click('magnus-agent-close');

    // Busy agent disables Compact button cleanly.
    await h.click('back-btn');
    await h.openContact('BusyBee');
    await h.click('thread-magnus-btn');
    const busyBtn = h.qs('#magnus-agent-body [data-action="compact_context"]');
    assert.equal(busyBtn.disabled, true);
    assert.match(busyBtn.textContent, /busy/i);
  } finally {
    h.teardown();
  }
});

test('Agent detail sheet: standalone tmux agy contact opens detail card and compacts cleanly', async () => {
  const h = await loadApp({
    status: {
      contacts: [
        { id: 'c-aria', name: 'aria', directory: '/Users/hrishikeshs/workspace/games', status: 'live', health: 'ok', provider: 'agy', context_pct: 42, attention: false },
      ],
      rooms: [{ id: 'room:crew', name: '#crew' }],
      my_status: '',
      version: 'test',
      started: 1700000000,
      now: 1700000100,
    },
    handlers: {
      '/api/magnus': () => ({ status: 200, body: { schema_version: 1, available: false, reason: 'offline', agents: [], reviews: [], projects: [] } }),
      '/api/compact': () => ({ status: 200, body: { ok: true } }),
    },
  });
  try {
    await h.flush();
    await h.openContact('aria');
    assert.equal(h.$('thread-magnus-btn').classList.contains('hidden'), false, 'detail button visible for standalone contact');
    await h.click('thread-magnus-btn');

    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), false);
    assert.equal(h.$('magnus-agent-title').textContent, 'aria');
    const bodyText = h.$('magnus-agent-body').textContent;
    assert.match(bodyText, /agy/);
    assert.match(bodyText, /tmux/);
    assert.match(bodyText, /42%/);
    assert.equal(h.qs('#magnus-agent-body [data-action="archive_agent"]'), null, 'no Magnus-only Archive button');

    const compactBtn = h.qs('#magnus-agent-body [data-action="compact_context"]');
    assert.ok(compactBtn && !compactBtn.disabled);
    await h.click(compactBtn);
    await h.click('ctx-confirm-ok');
    await h.flush();
    const call = h.lastCallTo('/api/compact');
    assert.deepEqual(call.body, { agent: 'c-aria' });
  } finally {
    h.teardown();
  }
});
