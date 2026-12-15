const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/app.js', 'utf8');
const code = source.slice(source.indexOf('  var sidebarRequest = 0;'), source.indexOf('  // 仅在索引版本改变时刷新'));
const cats = [{ key: 'cat', label: 'Cat', items: [{ id: 'cat/dir/page', url: '/page', title: 'Page' }] }];
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(initial = {}) {
  let stored = JSON.stringify(initial);
  let details = [];
  const sidebarTree = {
    set innerHTML(html) {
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
    interactionRoots: [],
    interactionIn: root => { context.interactionRoots.push(root); return false; }, AbortController,
    boundedRequest: (url, options, read, controller) => context.fetch(url, {...options, signal: controller.signal}).then(read), location: { pathname: '/note', search: '?id=cat%2Fdir%2Fpage' }, URLSearchParams,
    localStorage: { getItem: () => stored, setItem: (_key, value) => { stored = value; } }, esc: String,
    fetch: async () => ({ ok: true, json: async () => cats }) };
  vm.createContext(context); vm.runInContext(code, context);
  return { context, details: () => details, stored: () => JSON.parse(stored), interactionRoots: () => context.interactionRoots };
}

test('defaults open current ancestors and honors explicit true and false', async () => {
  for (const [saved, expected] of [[{}, [true, true]], [{ cat: false, 'cat/dir': false }, [false, false]],
    [{ cat: true, 'cat/dir': true }, [true, true]], [{ cat: false, 'cat/dir': true }, [false, true]]]) {
    const h = harness(saved); await flush();
    assert.deepEqual(h.details().map(d => d.open), expected);
  }
});

test('user collapse survives sidebar rebuild and reload', async () => {
  const h = harness(); await flush();
  h.details().forEach(d => d.toggle(false));
  assert.deepEqual(h.stored(), { cat: false, 'cat/dir': false });
  h.context.loadSidebar(); await flush();
  assert.deepEqual(h.details().map(d => d.open), [false, false]);
  const reloaded = harness(h.stored()); await flush();
  assert.deepEqual(reloaded.details().map(d => d.open), [false, false]);
});

const verifyCode = source.slice(source.indexOf('  // 验证文档默认隐藏'), source.indexOf('  // ---------- 侧边栏 ----------'));

test('sidebar verify toggle reports visible state with the indexed count', () => {
  const handlers = [];
  let stored = null;
  const elements = {
    showVerify: { checked: false, addEventListener: (type, fn) => handlers.push(fn) },
    verifyStatus: { textContent: '' },
  };
  const context = {
    document: { getElementById: id => elements[id] || null, body: { dataset: { rvVerifyCount: '97' } } },
    localStorage: { getItem: () => null, setItem: (_key, value) => { stored = value; } },
    input: null,
    loadSidebar: () => { context.loaded = (context.loaded || 0) + 1; },
  };
  vm.createContext(context);
  vm.runInContext(verifyCode, context);
  assert.equal(elements.verifyStatus.textContent, '已隐藏 97 篇验证稿');
  elements.showVerify.checked = true;
  handlers[0]();
  assert.equal(elements.verifyStatus.textContent, '已显示 97 篇验证稿');
  assert.equal(stored, '1');
  assert.equal(context.loaded, 1);
});

const applyVerifyCode = source.slice(source.indexOf('  function applyVerifyCount(status) {'), source.indexOf('  function refreshSearch() {'));

test('verify tools follow the index across the zero boundary', () => {
  const make = start => {
    let reloads = 0;
    const context = {
      verifyCount: start,
      document: { body: { dataset: { rvVerifyCount: String(start) } } },
      location: { reload: () => { reloads += 1; } },
      updateVerifyStatus: () => { context.updated = (context.updated || 0) + 1; },
    };
    vm.createContext(context);
    vm.runInContext(applyVerifyCode, context);
    return { context, reloads: () => reloads };
  };
  const grow = make(0);
  grow.context.applyVerifyCount({ verify: 3 });
  assert.equal(grow.reloads(), 1, '0 -> docs must rebuild the shell so the tools block appears');
  const shrink = make(3);
  shrink.context.applyVerifyCount({ verify: 0 });
  assert.equal(shrink.reloads(), 1, 'docs -> 0 must rebuild the shell so the tools block disappears');
  const sameSide = make(3);
  sameSide.context.applyVerifyCount({ verify: 4 });
  assert.equal(sameSide.reloads(), 0, 'a count change inside the same side must not reload');
  assert.equal(sameSide.context.verifyCount, 4);
  assert.equal(sameSide.context.updated, 1);
  assert.equal(sameSide.context.document.body.dataset.rvVerifyCount, '4');
});

test('sidebar rebuild is gated on the tree, not the whole sidebar', async () => {
  const h = harness(); await flush();
  assert.ok(h.interactionRoots().length > 0, 'the guard must run while applying');
  for (const root of h.interactionRoots()) assert.equal(root, h.context.sidebarTree, 'focus in the tools area must not block updates');
});
