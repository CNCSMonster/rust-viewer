const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Exercise the actual refresh implementation with controllable network and DOM.
function harness() {
  const source = fs.readFileSync('static/app.js', 'utf8');
  const code = source.slice(source.indexOf('  var articleRequest = 0;'), source.indexOf('  // ---------- 搜索 ----------'));
  const pending = [], notices = [], initializations = [];
  const detail = (name, open) => ({ open, children: [{ tagName: 'SUMMARY', textContent: name }] });
  let replacementDetails = [detail('section', false)];
  const content = {
    scrollTop: 123, scrollLeft: 4, children: ['old'], details: [detail('section', true)],
    querySelectorAll: selector => selector === 'img' ? [] : content.details,
    replaceChildren(...children) { this.children = children; this.details = replacementDetails; this.scrollTop = 0; },
  };
  const context = {
    content, rightBtn: {}, seenInstance: 'a', seenRevision: 1, articleMarkup: 'old',
    location: { pathname: '/note', search: '?id=test' },
    fetch: (url, options) => new Promise((resolve, reject) => pending.push({ url, options, resolve, reject })),
    initializeArticle: () => initializations.push(true),
    interactionIn: () => false, applySidebar() {}, setInterval() {}, setTimeout, AbortController, outline: null,
    boundedRequest: (url, options, read, controller) => context.fetch(url, {...options, signal: controller.signal}).then(read),
    document: { addEventListener() {}, querySelector: selector => selector === 'dialog.diagram-dialog[open]' || selector === 'dialog.modal[open]' ? null : content, createElement: () => ({ style: {}, setAttribute() {} }), body: { appendChild: n => notices.push(n) } },
    DOMParser: class { parseFromString(html) { return { querySelector(selector) { return selector === 'main.content' ? { innerHTML: html, childNodes: [html], querySelectorAll: () => replacementDetails } : {}; } }; } },
  };
  vm.createContext(context); vm.runInContext(code, context);
  return { context, pending, notices, content, initializations, detail, setReplacementDetails: details => { replacementDetails = details; } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const response = text => ({ ok: true, text: () => Promise.resolve(text) });

test('newer revision wins and preserves scroll and details', async () => {
  const h = harness();
  h.context.refreshArticle('a', 1);
  h.context.seenRevision = 2;
  h.context.refreshArticle('a', 2);
  assert.equal(h.pending[0].options.signal.aborted, true);
  h.pending[1].resolve(response('new')); await flush();
  h.pending[0].resolve(response('stale')); await flush();
  assert.deepEqual(h.content.children, ['new']);
  assert.equal(h.content.scrollTop, 123); assert.equal(h.content.scrollLeft, 4);
  assert.equal(h.content.details[0].open, true); assert.equal(h.initializations.length, 1);
  assert.equal(h.pending[1].url, '/note?id=test');
});

test('deletion retains content, reports error, and retries on restoration', async () => {
  const h = harness();
  h.context.refreshArticle('a', 1);
  h.pending[0].resolve({ ok: false, status: 404 }); await flush();
  assert.deepEqual(h.content.children, ['old']); assert.equal(h.context.articleNeedsRetry, true);
  assert.match(h.notices[0].textContent, /删除/);
  h.context.refreshArticle('a', 1); h.pending[1].resolve(response('restored')); await flush();
  assert.deepEqual(h.content.children, ['restored']); assert.equal(h.notices[0].hidden, true);
});

test('active interaction defers replacement, keeps newest revision, and resumes', async () => {
  const h = harness(); let active = true;
  h.context.interactionIn = () => active;
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('first')); await flush();
  assert.deepEqual(h.content.children, ['old']);
  h.context.seenRevision = 2; h.context.refreshArticle('a', 2);
  h.pending[1].resolve(response('latest')); await flush();
  h.context.applyArticle(); assert.deepEqual(h.content.children, ['old']);
  active = false; h.context.applyArticle();
  assert.deepEqual(h.content.children, ['latest']);
});

test('outline interaction and open diagram defer article until safe', async () => {
  const h = harness(); const outline = {}; let blocked = outline, dialogOpen = false;
  h.context.outline = outline;
  h.context.interactionIn = root => root === blocked;
  h.context.document.querySelector = selector => selector === 'dialog.modal[open]' ? null : selector === 'dialog.diagram-dialog[open]' ? (dialogOpen ? {} : null) : h.content;
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('new')); await flush();
  assert.deepEqual(h.content.children, ['old']);
  blocked = null; dialogOpen = true; h.context.applyArticle();
  assert.deepEqual(h.content.children, ['old']);
  dialogOpen = false; h.context.retryDeferredUpdates();
  assert.deepEqual(h.content.children, ['new']);
});

test('diagram close restores trigger focus and waits for focus to leave', async () => {
  const h = harness(); const trigger = {}; let active = {}, open = true;
  h.content.contains = node => node === trigger;
  h.context.outline = null;
  h.context.interactionIn = root => root.contains(active);
  h.context.document.querySelector = selector => selector === 'dialog.modal[open]' ? null : selector === 'dialog.diagram-dialog[open]' ? (open ? {} : null) : h.content;
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('new')); await flush();
  assert.deepEqual(h.content.children, ['old']);
  open = false; active = trigger; h.context.retryDeferredUpdates();
  assert.deepEqual(h.content.children, ['old']); assert.equal(active, trigger);
  active = {}; h.context.retryDeferredUpdates();
  assert.deepEqual(h.content.children, ['new']);
});

test('deletion supersedes deferred content and reports immediately', async () => {
  const h = harness(); let active = true;
  h.context.interactionIn = () => active;
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('first')); await flush();
  h.context.seenRevision = 2; h.context.refreshArticle('a', 2);
  h.pending[1].resolve({ ok: false, status: 404 }); await flush();
  active = false; h.context.applyArticle();
  assert.deepEqual(h.content.children, ['old']); assert.match(h.notices[0].textContent, /删除/);
});

test('unchanged content does not rebuild article', async () => {
  const h = harness(); h.context.refreshArticle('a', 1);
  h.pending[0].resolve(response('old')); await flush();
  assert.equal(h.initializations.length, 0); assert.deepEqual(h.content.children, ['old']);
});

test('SVG refresh busts cache without losing source query or fragment and ignores stale probes', async () => {
  const h = harness(); const probes = [];
  const image = (src, extra = {}) => ({ src, isConnected: true, writes: 0,
    getAttribute() { return this.src; }, hasAttribute: () => !!extra.srcset, closest: () => extra.picture || null,
    setAttribute(name, value) { assert.equal(name, 'src'); this.src = value; this.writes++; } });
  const local = image('../图.svg?x=1&x=2&rv_reload=original#part'), external = image('https://other.test/a.svg'),
    responsive = image('/b.svg', {srcset: true}), note = image('/a.svg?view=note');
  h.content.querySelectorAll = selector => selector === 'img' ? [local, external, responsive, note] : h.content.details;
  h.context.URL = URL; h.context.location.origin = 'https://example.test'; h.context.document.baseURI = 'https://example.test/dir/note';
  h.context.Image = class { constructor() { probes.push(this); } };
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('old')); await flush();
  assert.equal(probes.length, 1);
  assert.match(probes[0].src, /\?x=1&x=2&rv_reload=original&rv_reload=[^&#]+#part$/);
  probes[0].onload(); assert.equal(local.writes, 1); assert.equal(new URL(local.src, h.context.document.baseURI).href, probes[0].src);
  h.context.refreshArticle('a', 1); h.pending[1].resolve(response('old')); await flush();
  assert.notEqual(probes[1].src, probes[0].src);
  assert.match(probes[1].src, /\?x=1&x=2&rv_reload=original&rv_reload=[^&#]+#part$/);
  h.context.refreshArticle('a', 1); probes[1].onload(); assert.equal(local.writes, 1);
  h.pending[2].resolve(response('old')); await flush(); // no onload represents a missing SVG
  assert.equal(local.writes, 1); assert.equal(external.writes, 0);
  local.src = '/changed.svg#new'; probes[2].onload(); assert.equal(local.writes, 1);
});

test('local raster formats refresh with original query and fragment, excluding unsupported images', async () => {
  const h = harness(); const probes = [];
  const image = (src, extra = {}) => ({ src, isConnected: true, writes: 0,
    getAttribute() { return this.src; }, hasAttribute: () => !!extra.srcset, closest: () => extra.picture || null,
    setAttribute(name, value) { assert.equal(name, 'src'); this.src = value; this.writes++; } });
  const local = ['PNG', 'jpg', 'jpeg', 'gif', 'webp'].map(ext => image('/_rv/asset/a.' + ext + '?x=1&x=2#part'));
  const skipped = [image('https://other.test/a.png'), image('/a.png', {srcset: true}),
    image('/a.jpeg', {picture: true}), image('/a.bmp'), image('/a.png?view=note')];
  h.content.querySelectorAll = selector => selector === 'img' ? [...local, ...skipped] : h.content.details;
  h.context.URL = URL; h.context.location.origin = 'https://example.test'; h.context.document.baseURI = 'https://example.test/note';
  h.context.Image = class { constructor() { probes.push(this); } };
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('old')); await flush();
  assert.equal(probes.length, local.length);
  probes.forEach((probe, i) => {
    assert.match(probe.src, /\?x=1&x=2&rv_reload=[^&#]+#part$/);
    if (i !== 1) probe.onload(); // A failed or deleted image retains its previous src.
  });
  assert.equal(local[1].writes, 0); assert.ok(skipped.every(image => image.writes === 0));
  assert.ok(local.filter((_, i) => i !== 1).every(image => image.writes === 1));
  h.context.refreshArticle('a', 1); h.pending[1].resolve(response('old')); await flush();
  assert.match(probes[5].src, /\?x=1&x=2&rv_reload=[^&#]+#part$/);
  assert.notEqual(probes[5].src, probes[0].src);
  h.context.refreshArticle('a', 1); probes[5].onload(); assert.equal(local[0].writes, 1);
  h.pending[2].resolve(response('old')); await flush();
  local[0].src = '/elsewhere.png'; probes[10].onload(); assert.equal(local[0].writes, 1);
});

test('changed markup also refreshes local SVG and ignores a removed image', async () => {
  const h = harness(); const probes = [];
  const image = { src: '/chart.svg?version=original#view', isConnected: true, writes: 0,
    getAttribute() { return this.src; }, hasAttribute: () => false, closest: () => null,
    setAttribute(name, value) { this.src = value; this.writes++; } };
  h.content.querySelectorAll = selector => selector === 'img' ? [image] : h.content.details;
  h.context.URL = URL; h.context.location.origin = 'https://example.test'; h.context.document.baseURI = 'https://example.test/note';
  h.context.Image = class { constructor() { probes.push(this); } };
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('changed')); await flush();
  assert.equal(probes.length, 1); assert.match(probes[0].src, /\?version=original&rv_reload=[^&#]+#view$/);
  image.isConnected = false; probes[0].onload(); assert.equal(image.writes, 0);
});

test('an open search dialog also defers article replacement', async () => {
  const h = harness();
  let searchOpen = true;
  h.context.document.querySelector = selector =>
    selector === 'dialog.modal[open]' ? (searchOpen ? {} : null)
      : selector === 'dialog.diagram-dialog[open]' ? null
        : h.content;
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('new')); await flush();
  assert.deepEqual(h.content.children, ['old'], 'the article must not swap under the search dialog');
  searchOpen = false; h.context.retryDeferredUpdates();
  assert.deepEqual(h.content.children, ['new']);
});

test('details follow unique summaries, never ambiguous duplicates', async () => {
  const h = harness();
  h.content.details = [h.detail('A', true), h.detail('duplicate', true), h.detail('duplicate', false)];
  h.setReplacementDetails([h.detail('inserted', false), h.detail('duplicate', false), h.detail('A', false)]);
  h.context.refreshArticle('a', 1); h.pending[0].resolve(response('changed')); await flush();
  assert.deepEqual(h.content.details.map(d => d.open), [false, false, true]);
});

test('bounded request aborts and rejects even if fetch never settles', async () => {
  const source = fs.readFileSync('static/app.js', 'utf8');
  const code = source.slice(source.indexOf('  function boundedRequest('), source.indexOf('  var deferredSidebar = null;'));
  let timeout; let cleared = false;
  const c = { Promise, fetch: () => new Promise(() => {}), setTimeout: fn => { timeout = fn; return 1; }, clearTimeout: () => { cleared = true; } };
  vm.createContext(c); vm.runInContext(code, c);
  const controller = new AbortController();
  const result = c.boundedRequest('/status', {}, r => r.json(), controller);
  timeout(); await assert.rejects(result, /timed out/);
  assert.equal(controller.signal.aborted, true); assert.equal(cleared, true);
});

test('interaction guard protects focus, intersecting selection and pointer drag', () => {
  const source = fs.readFileSync('static/app.js', 'utf8');
  const code = source.slice(source.indexOf('  var pointerInteractions = new Map();'), source.indexOf('  function boundedRequest('));
  const listeners = {}; const node = {}; const root = { contains: value => value === node };
  let selection = { isCollapsed: true, rangeCount: 0 };
  const c = { document: { activeElement: null, addEventListener: (name, fn) => listeners[name] = fn },
    window: { addEventListener() {}, getSelection: () => selection }, setTimeout() {}, retryDeferredUpdates() {} };
  vm.createContext(c); vm.runInContext(code, c);
  assert.equal(c.interactionIn(root), false);
  c.document.activeElement = node; assert.equal(c.interactionIn(root), true);
  c.document.activeElement = null;
  selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ intersectsNode: value => value === root }) };
  assert.equal(c.interactionIn(root), true);
  selection.isCollapsed = true; listeners.pointerdown({ pointerId: 1, target: node });
  listeners.pointerdown({ pointerId: 2, target: {} });
  assert.equal(c.interactionIn(root), true);
  listeners.pointerup({ pointerId: 2 }); assert.equal(c.interactionIn(root), true);
  listeners.pointerup({ pointerId: 1 }); assert.equal(c.interactionIn(root), false);
});

test('slow sidebar request is not retried until failure and changes supersede it', async () => {
  const source = fs.readFileSync('static/app.js', 'utf8');
  const code = source.slice(source.indexOf('  var sidebarRequest = 0;'), source.indexOf('  // 仅在索引版本改变时刷新'));
  const pending = [];
  const sidebarTree = { innerHTML: '', querySelectorAll: () => [] };
  const c = { sidebar: { contains: () => false }, sidebarTree, showVerify: false, interactionIn: () => false, AbortController,
    boundedRequest: (url, options, read, controller) => c.fetch(url, {...options, signal: controller.signal}).then(read), location: { pathname: '/', search: '' }, URLSearchParams,
    localStorage: { getItem: () => '{}', setItem() {} }, esc: String,
    fetch: url => new Promise((resolve, reject) => pending.push({ url, resolve, reject })) };
  vm.createContext(c); vm.runInContext(code, c);
  assert.equal(c.sidebarNeedsRetry, false);
  // Multiple unchanged status polls do not issue another request while pending.
  for (let i = 0; i < 3; i++) if (c.sidebarNeedsRetry) c.loadSidebar();
  assert.equal(pending.length, 1);
  c.showVerify = true; c.loadSidebar(); // Toggle or revision changed.
  assert.equal(pending.length, 2); assert.match(pending[1].url, /true/);
  pending[1].resolve({ ok: true, json: async () => [{flat: true, items: [{id:'new', url:'/new', title:'new'}]}] }); await flush();
  pending[0].resolve({ ok: true, json: async () => [{flat: true, items: [{id:'old', url:'/old', title:'old'}]}] }); await flush();
  assert.match(sidebarTree.innerHTML, /new/); assert.doesNotMatch(sidebarTree.innerHTML, /old/);
  c.loadSidebar(); pending[2].reject(Error('offline')); await flush();
  assert.equal(c.sidebarNeedsRetry, true); c.loadSidebar(); assert.equal(c.sidebarNeedsRetry, false);
});
