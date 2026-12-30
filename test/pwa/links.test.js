'use strict';
/* Clickable URLs in bubbles: bare http(s) URLs, backtick-wrapped inline code
   URLs (including URLs inside inline commands), markdown [label](https://...)
   links, balanced parentheses, and strict XSS / non-http(s) scheme guards. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./harness');

test('URLs in inline code spans, markdown links, and plain text render as safe clickable links', async (t) => {
  const h = await loadApp({
    history: [
      {
        id: 1,
        type: 'reply',
        agent: 'vint',
        name: 'vint',
        text: [
          'Open `https://hrishikeshs-mac-mini.tail5a5193.ts.net/` or run `curl http://100.112.158.6:3000/status?ok=1`.',
          'Docs: [Bridge Repo](https://github.com/hrishikeshs/bridge) and https://en.wikipedia.org/wiki/Foo_(bar).',
          'Code mention stays plain: `npm install @scope/pkg`.',
          'Unsafe schemes stay plain: `javascript:alert(1)` [xss](javascript:alert(1)) [local](file:///etc/passwd).',
        ].join('\n'),
        ts: '2026-12-29T16:55:00Z',
      },
    ],
  });
  t.after(() => h.teardown());
  await h.openContact('vint');

  const links = h.qsa('#feed .msg.reply a');
  const got = links.map((a) => ({
    href: a.getAttribute('href'),
    text: a.textContent,
    target: a.getAttribute('target'),
    rel: a.getAttribute('rel'),
    inCode: !!a.closest('code.md-code'),
  }));

  assert.deepEqual(got, [
    {
      href: 'https://hrishikeshs-mac-mini.tail5a5193.ts.net/',
      text: 'https://hrishikeshs-mac-mini.tail5a5193.ts.net/',
      target: '_blank',
      rel: 'noopener noreferrer',
      inCode: true,
    },
    {
      href: 'http://100.112.158.6:3000/status?ok=1',
      text: 'http://100.112.158.6:3000/status?ok=1',
      target: '_blank',
      rel: 'noopener noreferrer',
      inCode: true,
    },
    {
      href: 'https://github.com/hrishikeshs/bridge',
      text: 'Bridge Repo',
      target: '_blank',
      rel: 'noopener noreferrer',
      inCode: false,
    },
    {
      href: 'https://en.wikipedia.org/wiki/Foo_(bar)',
      text: 'https://en.wikipedia.org/wiki/Foo_(bar)',
      target: '_blank',
      rel: 'noopener noreferrer',
      inCode: false,
    },
  ]);

  // Inline code `@scope/pkg` must NOT become an @mention chip.
  assert.equal(h.qsa('#feed .msg.reply code.md-code .md-mention').length, 0);
  // No javascript: or file: links anywhere.
  assert.equal(h.qsa('#feed a[href^="javascript:"], #feed a[href^="file:"]').length, 0);
});
