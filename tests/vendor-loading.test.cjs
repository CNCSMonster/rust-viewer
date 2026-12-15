const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/app.js', 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const slice = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));

function vendorHarness(extra = {}, scriptSrc = null) {
  const scripts = [];
  const document = {
    // 版本段缓存：外壳写出 /static/<VER>/app.js 时 src 带版本段；未带版本段的旧地址与
    // 单测里的桩都保持无 src，走同一条推导分支。
    currentScript: scriptSrc ? { nonce: 'abc123', src: scriptSrc } : { nonce: 'abc123' },
    createElement: tag => ({ tag, setAttribute() {}, addEventListener() {}, appendChild() {}, insertBefore() {} }),
    head: { appendChild: node => { scripts.push(node); return node; } },
    querySelectorAll: () => [],
    documentElement: { dataset: { theme: 'light' } },
  };
  const context = { document, Promise, URL, setTimeout, clearTimeout, location: { origin: 'http://localhost' }, ...extra };
  // Mirror a browser: window is the global object, so vendor globals and window.* are the same.
  context.window = context;
  vm.createContext(context);
  vm.runInContext(slice('  // ---------- vendor 按需加载 ----------', '  // ---------- 主题 ----------'), context);
  vm.runInContext(slice('  function renderMath() {', '  function initializeArticle() {'), context);
  return { context, scripts, document };
}

test('vendor loader injects one nonced async script and caches the promise', async () => {
  const h = vendorHarness();
  const first = h.context.loadVendor('/static/vendor/mermaid.min.js');
  const second = h.context.loadVendor('/static/vendor/mermaid.min.js');
  assert.equal(h.scripts.length, 1);
  const script = h.scripts[0];
  assert.equal(script.src, '/static/vendor/mermaid.min.js');
  assert.equal(script.async, true);
  assert.equal(script.nonce, 'abc123', 'dynamic scripts must satisfy the nonce-only CSP');
  script.onload();
  await Promise.all([first, second]);
  assert.equal(h.scripts.length, 1, 'a loaded vendor is never injected twice');
});

test('a failed vendor load is retried instead of poisoning the cache', async () => {
  const h = vendorHarness();
  const failed = h.context.loadVendor('/static/vendor/katex.min.js');
  h.scripts[0].onerror();
  await assert.rejects(failed, /failed to load/);
  const retry = h.context.loadVendor('/static/vendor/katex.min.js');
  assert.equal(h.scripts.length, 2);
  h.scripts[1].onload();
  await retry;
});

test('a hung vendor request times out and can be retried', async () => {
  const timers = [];
  const h = vendorHarness({ setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {} });
  const pending = h.context.loadVendor('/static/vendor/mermaid.min.js');
  assert.equal(timers.length, 1);
  timers[0]();
  await assert.rejects(pending, /timed out loading/);
  h.context.loadVendor('/static/vendor/mermaid.min.js');
  assert.equal(h.scripts.length, 2, 'a timed-out load must not poison the cache');
  // The browser may finish the download after we stopped waiting: a late load
  // must define the global for later renders without downloading it again.
  h.scripts[0].onload();
  await h.context.loadVendor('/static/vendor/mermaid.min.js');
  assert.equal(h.scripts.length, 2, 'a late load satisfies later callers');
});

test('pages without math or diagrams never download KaTeX or Mermaid', async () => {
  const h = vendorHarness();
  await h.context.renderMath();
  await h.context.renderDiagrams();
  assert.equal(h.scripts.length, 0);
});

test('math renders only after KaTeX is injected on demand', async () => {
  const rendered = [];
  const h = vendorHarness();
  const inline = { classList: { contains: () => false }, textContent: '$a+b$' };
  const block = { classList: { contains: name => name === 'math-block' }, textContent: '$$x^2$$' };
  h.document.querySelectorAll = () => [inline, block];
  const pending = h.context.renderMath();
  assert.equal(rendered.length, 0);
  assert.equal(h.scripts[0].src, '/static/vendor/katex.min.js');
  // The real script defines window.katex before its onload fires.
  h.context.window.katex = { render: (source, element, options) => rendered.push({ source, element, display: options.displayMode }) };
  h.scripts[0].onload();
  await pending;
  assert.deepEqual(rendered.map(item => item.source), ['a+b', 'x^2']);
  assert.deepEqual(rendered.map(item => item.display), [false, true]);
});

test('diagrams initialize Mermaid only after the vendor loads', async () => {
  const calls = [];
  const h = vendorHarness();
  const diagrams = [{ id: 1 }];
  h.document.querySelectorAll = selector => selector === '.content .mermaid' ? diagrams : [];
  let runStarted = false;
  const pending = h.context.renderDiagrams();
  assert.equal(h.scripts[0].src, '/static/vendor/mermaid.min.js');
  assert.equal(calls.length, 0, 'mermaid must not be initialized before its script exists');
  h.context.window.mermaid = {
    initialize: options => calls.push(options),
    run: nodes => { runStarted = true; return Promise.resolve(nodes.length); },
  };
  h.scripts[0].onload();
  await pending;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].startOnLoad, false);
  assert.equal(runStarted, true);
});

test('first status poll trusts the embedded baseline instead of refetching', async () => {
  const calls = { sidebar: 0, article: 0 };
  let current = { instance: 'boot-1', revision: 7 };
  let poll = null;
  const context = {
    document: { body: { dataset: { rvRevision: '7', rvInstance: 'boot-1' } }, hidden: false, addEventListener() {} },
    boundedRequest: () => Promise.resolve(JSON.parse(JSON.stringify(current))),
    loadSidebar: () => calls.sidebar++,
    refreshArticle: (instance, revision) => { calls.article++; calls.last = [instance, revision]; },
    input: { value: '文档', dispatchEvent: () => calls.dispatched = (calls.dispatched || 0) + 1 },
    articleNeedsRetry: false, sidebarNeedsRetry: false, AbortController, Event,
    modal: { open: false },
    setInterval: fn => { poll = fn; },
  };
  vm.createContext(context);
  vm.runInContext(slice('  // 仅在索引版本改变时刷新', '  function esc(s) {'), context);
  await flush();
  assert.deepEqual({ sidebar: calls.sidebar, article: calls.article }, { sidebar: 0, article: 0 }, 'the shell was rendered from this revision already');
  assert.equal(context.seenRevision, 7);
  assert.equal(context.seenInstance, 'boot-1');

  current = { instance: 'boot-1', revision: 8 };
  poll(); await flush();
  assert.equal(calls.article, 1);
  assert.equal(calls.sidebar, 1);
  assert.deepEqual(calls.last, ['boot-1', 8]);
  assert.equal(calls.dispatched, undefined, 'a closed search box must not re-run its query');

  context.modal.open = true;
  current = { instance: 'boot-1', revision: 9 };
  poll(); await flush();
  assert.equal(calls.dispatched, 1, 'an open search box follows index revisions');

  current = { instance: 'boot-2', revision: 0 };
  poll(); await flush();
  assert.equal(calls.article, 3, 'a restarted server must refresh even at revision 0');
  assert.equal(calls.sidebar, 3);
});

test('a shell without a baseline falls back to the first-poll refresh', async () => {
  const calls = { sidebar: 0, article: 0 };
  let poll = null;
  const context = {
    document: { body: { dataset: {} }, hidden: false, addEventListener() {} },
    boundedRequest: () => Promise.resolve({ instance: 'srv', revision: 0 }),
    loadSidebar: () => calls.sidebar++,
    refreshArticle: () => calls.article++,
    input: null, articleNeedsRetry: false, sidebarNeedsRetry: false, AbortController,
    modal: { open: false },
    setInterval: fn => { poll = fn; },
  };
  vm.createContext(context);
  vm.runInContext(slice('  // 仅在索引版本改变时刷新', '  function esc(s) {'), context);
  await flush();
  assert.equal(calls.article, 1);
  assert.equal(calls.sidebar, 1);
});


test('initializeArticle wires lazy vendors for math, diagrams and refreshed content', async () => {
  const calls = { outline: 0, copy: 0, metadata: 0, mermaidRuns: [], katex: [] };
  const h = vendorHarness({
    buildOutline: () => calls.outline++,
    setupCopyButtons: () => calls.copy++,
    setupMetadata: () => calls.metadata++,
    retryDeferredUpdates() {},
    navigator: {},
  });
  // The article body starts with a diagram and inline math.
  const diagram = { classList: { contains: () => false }, textContent: 'graph LR\nA-->B', parentNode: { insertBefore() {} }, querySelector: () => null, addEventListener() {} };
  const math = { classList: { contains: () => false }, textContent: '$x$' };
  h.document.querySelectorAll = selector => {
    if (selector === '.content .mermaid') return [diagram];
    if (selector.includes('.math-inline')) return [math];
    if (selector === '.content pre') return [];
    return [];
  };
  vm.runInContext(slice('  function renderMath() {', '  var initialContent = document.querySelector'), h.context);
  const pending = h.context.initializeArticle();
  assert.equal(calls.outline, 1);
  assert.equal(calls.copy, 1);
  assert.equal(calls.metadata, 1);
  assert.deepEqual(h.scripts.map(s => s.src), ['/static/vendor/katex.min.js', '/static/vendor/mermaid.min.js']);

  h.context.window.katex = { render: (source, element, options) => calls.katex.push(options.displayMode) };
  h.context.window.mermaid = {
    initialize() {},
    run: options => { calls.mermaidRuns.push(options.nodes.length); return Promise.resolve(0); },
  };
  h.scripts.forEach(s => s.onload());
  await pending;
  await flush();
  assert.deepEqual(calls.katex, [false]);
  assert.deepEqual(calls.mermaidRuns, [1]);

  // A later article refresh re-runs the wiring without re-downloading vendors.
  const again = h.context.initializeArticle();
  await again; await flush();
  assert.equal(h.scripts.length, 2, 'vendors are injected once per page');
  assert.deepEqual(calls.mermaidRuns, [1, 1], 'refreshed diagrams are rendered again');
  assert.equal(calls.outline, 2);
  assert.equal(calls.metadata, 2, 'refreshed article nodes are wired again');
});


test('the status poll refreshes the verify count label', async () => {
  const calls = { updates: 0 };
  const current = { instance: 'srv', revision: 3, verify: 5 };
  const context = {
    document: { body: { dataset: {} }, hidden: false, addEventListener() {} },
    boundedRequest: () => Promise.resolve(JSON.parse(JSON.stringify(current))),
    loadSidebar: () => {}, refreshArticle: () => {},
    verifyStatus: {}, verifyCount: 4, updateVerifyStatus: () => calls.updates++, modal: { open: false },
    input: null, articleNeedsRetry: false, sidebarNeedsRetry: false, AbortController,
    setInterval: () => {},
  };
  vm.createContext(context);
  vm.runInContext(slice('  // 仅在索引版本改变时刷新', '  function esc(s) {'), context);
  await flush();
  assert.equal(context.verifyCount, 5);
  assert.equal(context.document.body.dataset.rvVerifyCount, '5');
  assert.equal(calls.updates, 1);
  // An unchanged count must not re-touch the aria-live region.
  context.pollRevision(); await flush();
  assert.equal(calls.updates, 1);
});

// ---------- 版本段缓存：vendor 路径的版本段来自 currentScript.src ----------
test('vendor URLs inherit the version segment from the shell script src', async () => {
  const math = { classList: { contains: () => false }, textContent: '$a+b$' };
  const diagrams = [{ id: 1 }];
  const src = 'http://127.0.0.1:4321/static/1795688566/app.js';

  const h = vendorHarness({}, src);
  h.document.querySelectorAll = () => [math];
  const katexPending = h.context.renderMath();
  assert.equal(h.scripts[0].src, '/static/1795688566/vendor/katex.min.js', 'katex must inherit the version segment');
  assert.equal(h.scripts[0].nonce, 'abc123', 'nonce inheritance survives the version segment');
  h.context.window.katex = { render() {} };
  h.scripts[0].onload();
  await katexPending;

  const g = vendorHarness({}, src);
  g.document.querySelectorAll = selector => (selector === '.content .mermaid' ? diagrams : []);
  const mermaidPending = g.context.renderDiagrams();
  assert.equal(g.scripts[0].src, '/static/1795688566/vendor/mermaid.min.js', 'mermaid must inherit the version segment');
  assert.equal(g.scripts[0].nonce, 'abc123', 'dynamic vendor scripts stay nonceable');
  g.context.window.mermaid = { initialize() {}, run: () => Promise.resolve(1) };
  g.scripts[0].onload();
  await mermaidPending;
});

test('an un-versioned shell src keeps the plain /static prefix', async () => {
  const h = vendorHarness({}, 'http://127.0.0.1:4321/static/app.js');
  const math = { classList: { contains: () => false }, textContent: '$a+b$' };
  h.document.querySelectorAll = () => [math];
  const pending = h.context.renderMath();
  assert.equal(h.scripts[0].src, '/static/vendor/katex.min.js', 'no version segment in src means no extra path segment');
  h.context.window.katex = { render() {} };
  h.scripts[0].onload();
  await pending;
});

test('the version segment is derived from src, never baked into app.js', async () => {
  // 同一份脚本文本配两个不同 src，得到两个不同 vendor URL：版本号只能来自推导。
  // 外置覆盖时脚本字节不变，HTML 与脚本仍然同源（版本段由外壳写出，脚本只推导）。
  assert.equal(source.includes('1111111111'), false, 'a version must not appear in the script text');
  assert.equal(source.includes('2222222222'), false, 'a version must not appear in the script text');
  const math = { classList: { contains: () => false }, textContent: '$a+b$' };
  const a = vendorHarness({}, '/static/1111111111/app.js');
  const b = vendorHarness({}, '/static/2222222222/app.js');
  a.document.querySelectorAll = () => [math];
  b.document.querySelectorAll = () => [math];
  const pa = a.context.renderMath();
  const pb = b.context.renderMath();
  assert.equal(a.scripts[0].src, '/static/1111111111/vendor/katex.min.js');
  assert.equal(b.scripts[0].src, '/static/2222222222/vendor/katex.min.js');
  a.context.window.katex = { render() {} };
  b.context.window.katex = { render() {} };
  a.scripts[0].onload();
  b.scripts[0].onload();
  await Promise.all([pa, pb]);
});
