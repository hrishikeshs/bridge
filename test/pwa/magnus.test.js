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

    // Tapping archived agent card opens Agent Detail sheet (read-only)
    const archivedMain = h.qs('.magnus-agent-card[data-agent-id="mag-3"] .magnus-card-main');
    await h.click(archivedMain);
    assert.equal(h.$('magnus-agent-sheet').classList.contains('hidden'), false);
    assert.equal(h.$('magnus-agent-title').textContent, 'old-owl');
    assert.match(h.$('magnus-agent-body').textContent, /Archived conversation/);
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
