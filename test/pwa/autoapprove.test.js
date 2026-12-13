'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./harness');

test('safe prompts offer 1-tap Approve & always allow while unsafe/smuggled prompts never do', async (t) => {
  const h = await loadApp({
    handlers: {
      '/api/approve': () => ({
        status: 200,
        body: {
          ok: true,
          learned_rule: {
            id: 'aa-gotest1',
            project_name: 'bridge',
            pattern: 'go test',
            label: 'go test',
          },
        },
      }),
    },
  });
  t.after(() => h.teardown());

  await h.openContact('vint');

  // 1. Safe prompt: offers 1-tap learn button and keeps .key-opt list untouched.
  const safePrompt = [
    '⏺ Bash(go test ./internal/router/...)',
    '  ⎿  Running…',
    '',
    'Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
  ].join('\n');
  await h.sse({ id: 10, type: 'attention', agent: 'vint', name: 'vint', text: safePrompt, ts: '2026-07-10T18:00:00Z' });

  const learnBtn = h.qs('#feed .attention .autoapprove-learn-btn');
  assert.ok(learnBtn, 'safe go test prompt renders 1-tap learn button');
  assert.equal(learnBtn.textContent, '⚡ Approve & always allow “go test”');

  await h.click(learnBtn);
  assert.deepEqual(h.lastCallTo('/api/approve').body, {
    agent: 'vint',
    key: '1',
    learn: true,
  });
  assert.match(h.$('app-toast').textContent, /Auto-approving “go test” in bridge/);

  // Resolve prompt #10, then raise unsafe / smuggled prompts and verify NO learn button renders.
  await h.sse({ id: 11, type: 'approved', agent: 'vint', name: 'vint', text: '1', ts: '2026-07-10T18:00:02Z' });

  const smuggledPrompt = [
    'Would you like to run the following command?',
    '',
    '  $ go test ./...',
    '  && rm -rf /tmp/build',
    '',
    '› 1. Yes, proceed (y)',
    '  2. No (esc)',
  ].join('\n');
  await h.sse({ id: 12, type: 'attention', agent: 'vint', name: 'vint', text: smuggledPrompt, ts: '2026-07-10T18:00:10Z' });
  assert.equal(h.qs('#feed .attention:not(.resolved) .autoapprove-learn-btn'), null,
    'wrapped shell-chain smuggling is rejected on client preview too');
});

test('auto-approved events render quiet collapsed chip with 1-tap Revoke', async (t) => {
  const h = await loadApp({
    handlers: {
      '/api/auto-approve': () => ({
        status: 200,
        body: { enabled: true, threshold: 2, rules: [] },
      }),
    },
  });
  t.after(() => h.teardown());

  await h.openContact('vint');
  await h.sse({
    id: 40,
    type: 'auto-approved',
    agent: 'vint',
    name: 'vint',
    text: 'Bash(go test ./pkg/alpha)',
    rule_id: 'aa-gotest1',
    rule_pattern: 'go test',
    ts: '2026-07-10T18:01:00Z',
  });

  const chip = h.qs('#feed .msg.auto-approved-chip');
  assert.ok(chip, 'quiet auto-approved chip is rendered in feed');
  assert.match(chip.textContent, /⚡ Auto-approved/);
  assert.match(chip.textContent, /Bash\(go test \.\/pkg\/alpha\)/);
  assert.match(chip.textContent, /\(go test\)/);

  const revokeBtn = chip.querySelector('.auto-approved-revoke');
  assert.ok(revokeBtn);
  assert.equal(revokeBtn.textContent, 'Revoke');

  await h.click(revokeBtn);
  assert.deepEqual(h.lastCallTo('/api/auto-approve').body, {
    action: 'revoke_rule',
    rule_id: 'aa-gotest1',
  });
  const afterBtn = h.qs('#feed .msg.auto-approved-chip .auto-approved-revoke');
  assert.equal(afterBtn.textContent, 'Revoked');
  assert.equal(afterBtn.disabled, true);
});

test('Settings Smart Auto-Approve section manages master toggle and per-project learned rules', async (t) => {
  let stateSnap = {
    enabled: true,
    threshold: 2,
    rules: [
      {
        id: 'aa-1',
        project_dir: '/workspace/options-whisper',
        project_name: 'options-whisper',
        kind: 'cmd',
        pattern: 'go test',
        label: 'go test',
        approvals: 2,
        threshold: 2,
        auto_count: 4,
        enabled: true,
        graduated: true,
        created_at: '2026-07-10T18:00:00Z',
      },
    ],
  };

  const h = await loadApp({
    handlers: {
      '/api/auto-approve': (req) => {
        if (req.method === 'POST') {
          const b = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
          if (b.action === 'set_enabled') stateSnap.enabled = b.enabled;
          else if (b.action === 'toggle_rule') {
            const r = stateSnap.rules.find((x) => x.id === b.rule_id);
            if (r) r.enabled = !r.enabled;
          } else if (b.action === 'clear_all') {
            stateSnap.rules = [];
          }
        }
        return { status: 200, body: stateSnap };
      },
    },
  });
  t.after(() => h.teardown());

  await h.click('settings-btn');
  await h.tick(20);

  const master = h.$('autoapprove-master-toggle');
  assert.ok(master);
  assert.equal(master.getAttribute('role'), 'switch');
  assert.equal(master.getAttribute('aria-checked'), 'true');

  const row = h.qs('#autoapprove-settings .aa-rule-row');
  assert.ok(row, 'learned rule row rendered in Settings');
  assert.match(row.textContent, /go test/);
  assert.match(row.textContent, /options-whisper · 4× auto/);

  // Pause rule -> updates UI to Resume + paused state.
  await h.click(row.querySelector('[data-aa-toggle="aa-1"]'));
  await h.flush();
  assert.equal(h.qs('#autoapprove-settings [data-aa-toggle="aa-1"]').textContent, 'Resume');
  assert.match(h.qs('#autoapprove-settings .aa-rule-meta').textContent, /paused/);

  // Toggle master switch off -> aria-checked becomes false.
  await h.click('autoapprove-master-toggle');
  await h.flush();
  assert.equal(h.$('autoapprove-master-toggle').getAttribute('aria-checked'), 'false');

  // Clear all rules -> shows empty hint.
  await h.click('autoapprove-clear-btn');
  await h.flush();
  assert.ok(h.qs('#autoapprove-settings .aa-empty'));
});
