const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/app.js', 'utf8');
const code = source.slice(source.indexOf('  var sidebarRequest = 0;'), source.indexOf('  // 仅在索引版本改变时刷新'));
const flush = () => new Promise(resolve => setImmediate(resolve));

// 刻意混入多级路径：最近更新必须平铺，不得按目录嵌套。
const recentItems = [
  { id: 'CS/网络/cs-08', url: '/CS/%E7%BD%91%E7%BB%9C/cs-08', title: 'CS 笔记八' },
  { id: 'Dev/dev-05', url: '/Dev/dev-05', title: 'Dev 笔记五' },
  { id: 'PL/语言/pl-01', url: '/PL/%E8%AF%AD%E8%A8%80/pl-01', title: 'PL 笔记一' },
];
const cats = [
  { key: '_recent', label: '🕒 最近更新', recent: true, items: recentItems },
  { key: 'Dev', label: '💻 开发与架构 (Dev)', items: [{ id: 'Dev/dev-05', url: '/Dev/dev-05', title: 'Dev 笔记五' }] },
];

function harness(initial = {}, search = '?id=Dev%2Fdev-05') {
  let stored = JSON.stringify(initial);
  let html = '';
  let details = [];
  const sidebarTree = {
    set innerHTML(value) {
      html = value;
      details = Array.from(html.matchAll(/<details[^>]*data-tree-key="([^"]+)"([^>]*)>/g), match => {
        let listener;
        return { dataset: { treeKey: match[1] }, open: /\bopen\b/.test(match[2]),
          addEventListener(type, callback) { if (type === 'toggle') listener = callback; },
          toggle(open) { this.open = open; listener(); } };
      });
    },
    querySelectorAll: () => details,
  };
  const context = { sidebar: { contains: () => false }, sidebarTree, showVerify: false, deferredSidebar: null,
    interactionIn: () => false, AbortController,
    boundedRequest: (url, options, read, controller) => context.fetch(url, { ...options, signal: controller.signal }).then(read),
    location: { pathname: '/note', search }, URLSearchParams,
    localStorage: { getItem: () => stored, setItem: (_key, value) => { stored = value; } }, esc: String,
    fetch: async () => ({ ok: true, json: async () => cats }) };
  vm.createContext(context); vm.runInContext(code, context);
  return { html: () => html, details: () => details, stored: () => JSON.parse(stored), context };
}

test('recent entry renders as a flat cross-category list in API order', async () => {
  const h = harness(); await flush();
  const html = h.html();
  const start = html.indexOf('data-tree-key="_recent"');
  assert.ok(start >= 0, 'the _recent group must render');
  const recent = html.slice(start, html.indexOf('data-tree-key="Dev"'));
  const hrefs = Array.from(recent.matchAll(/<a class="tree-leaf[^"]*" href="([^"]+)"/g), m => m[1]);
  assert.deepEqual(hrefs, recentItems.map(it => it.url), 'recent links must stay flat and keep mtime order');
  assert.ok(!recent.includes('tree-sub'), 'recent entries must not be nested into category subtrees');
});

test('recent entry opens for the current page and persists collapse', async () => {
  const h = harness(); await flush();
  const recent = h.details().find(d => d.dataset.treeKey === '_recent');
  assert.ok(recent, '_recent must be a collapsible group');
  assert.equal(recent.open, true, 'current page inside recent must open the group');
  recent.toggle(false);
  assert.equal(h.stored()._recent, false);
  const reloaded = harness(h.stored()); await flush();
  assert.equal(reloaded.details().find(d => d.dataset.treeKey === '_recent').open, false);
});

test('recent entry stays collapsed when the current page is elsewhere', async () => {
  const h = harness({}, '?id=Other%2Fpage'); await flush();
  assert.equal(h.details().find(d => d.dataset.treeKey === '_recent').open, false);
  assert.equal(h.details().find(d => d.dataset.treeKey === 'Dev').open, false);
});
