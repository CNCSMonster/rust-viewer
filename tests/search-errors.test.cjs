const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/app.js', 'utf8');
const code = source.slice(source.indexOf('  // ---------- 搜索 ----------'), source.lastIndexOf('})();'));
const flush = () => new Promise(resolve => setImmediate(resolve));
const hit = title => ({ title, category: 'docs', snippet: 'example text', url: '/'+title });
// 契约：/api/search 响应为 { total, hits, terms }；terms 模拟服务端按查询抽词。
const payload = (q, hits, total = hits.length) => ({ total, hits, terms: q.split(/\s+/).filter(Boolean) });

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function harness() {
  const listeners = {};
  const input = { value: '', addEventListener: (type, fn) => { listeners[type] = fn; }, focus() { context.document.activeElement = input; } };
  let content = '', anchors = [];
  const results = { get innerHTML() { return content; }, set innerHTML(value) {
    content = value;
    anchors = Array.from(value.matchAll(/<a class="hit[^\"]*" href="([^\"]*)" data-i="(\d+)">/g), match => {
      const handlers = {};
      const anchor = { dataset: { i: match[2] }, classList: { toggle() {} },
        addEventListener(type, fn) { handlers[type] = fn; },
        focus() { context.document.activeElement = anchor; handlers.focus?.(); },
        click() { context.location.href = match[1]; } };
      return anchor;
    });
  }, get textContent() { return content; }, set textContent(value) { content = value; anchors = []; }, querySelectorAll: () => anchors };
  const modalHandlers = {};
  const modal = { open: true, showModal() { this.open = true; }, close() { this.open = false; modalHandlers.close?.(); }, addEventListener(type, fn) { modalHandlers[type] = fn; } };
  const status = { textContent: '' };
  const elements = { searchInput: input, searchResults: results, searchModal: modal, searchStatus: status,
    searchClose: { addEventListener: (type, fn) => { listeners.close = fn; }, focus() { context.document.activeElement = elements.searchClose; } },
    searchBtn: { addEventListener: (type, fn) => { listeners.open = fn; } } };
  let timer, nextTimer = 0;
  const requests = [];
  const context = { document: { activeElement: input, getElementById: id => elements[id], addEventListener: (type, fn) => { listeners[type] = fn; } },
    location: { href: '', origin: 'http://localhost' }, URL, showVerify: false,
    esc: s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c])), AbortController,
    boundedRequest: (url, options, read, controller) => context.fetch(url, {...options, signal: controller.signal}).then(read),
    setTimeout(fn) { timer = { id: ++nextTimer, fn }; return timer.id; },
    clearTimeout(id) { if (timer && timer.id === id) timer = null; },
    fetch(url, options) { const request = deferred(); requests.push({ url, options, ...request }); return request.promise; } };
  elements.searchModal = modal;
  modal.querySelectorAll = () => [elements.searchClose, input].concat(anchors);
  vm.createContext(context);
  vm.runInContext(code, context);
  return { input, results, status, requests, listeners, context, search(q) { input.value = q; listeners.input(); },
    tick() { assert.ok(timer, 'expected debounce timer'); const pending = timer; timer = null; pending.fn(); },
    enter() { listeners.keydown({ key: 'Enter', preventDefault() {} }); },
    // IME 组字序列驱动。input mock 的 addEventListener 按 type 存监听器，
    // compositionstart/compositionend 与 input 共用同一注册表；组字 input 带 isComposing: true。
    composeStart() { listeners.compositionstart?.({}); },
    composeInput(q) { input.value = q; listeners.input({ isComposing: true }); },
    composeEnd(q) { input.value = q; listeners.compositionend?.({}); },
    commitInput() { listeners.input({ isComposing: false }); },
    timerPending() { return !!timer; } };
}
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

for (const [name, respond, message] of [
  ['oversized 400', r => r.resolve(response(null, 400)), '搜索内容过长，请缩短后重试。'],
  ['network failure', r => r.reject(new Error('offline')), '搜索失败，请重试。'],
  ['malformed payload', r => r.resolve(response({ unexpected: true })), '搜索失败，请重试。'],
  ['invalid JSON', r => r.resolve({ ok: true, json: async () => { throw new SyntaxError('bad JSON'); } }), '搜索失败，请重试。'],
]) {
  test(`${name} clears old hits and a later search recovers`, async () => {
    const h = harness();
    h.search('old'); h.tick(); h.requests[0].resolve(response(payload('old', [hit('old')]))); await flush();
    assert.match(h.results.innerHTML, /old/);
    h.search('bad'); h.tick(); respond(h.requests[1]); await flush();
    assert.equal(h.results.textContent, message);
    assert.equal(h.status.textContent, message);
    h.enter(); assert.equal(h.context.location.href, '');
    h.search('new'); h.tick(); h.requests[2].resolve(response(payload('new', [hit('new')]))); await flush();
    assert.match(h.results.innerHTML, /new/);
    h.enter(); assert.equal(h.context.location.href, '/new');
  });
}

test('unsafe URLs are omitted and result text and href are escaped', async () => {
  const h = harness();
  h.search('example'); h.tick();
  h.requests[0].resolve(response(payload('example', [
    { ...hit('<img>'), url: '/safe?x=1&y="quoted"', snippet: '<script>example</script>' },
    { ...hit('external'), url: '//evil.test/' },
    { ...hit('scheme'), url: 'javascript:alert(1)' },
    { ...hit('backslash'), url: '/\\\\evil.test/' },
  ])));
  await flush();
  assert.equal(h.status.textContent, '找到 4 个结果，当前显示 1 条');
  assert.match(h.results.innerHTML, /href="\/safe\?x=1&amp;y=&quot;quoted&quot;"/);
  assert.match(h.results.innerHTML, /&lt;img&gt;/);
  assert.match(h.results.innerHTML, /&lt;script&gt;<mark>example<\/mark>&lt;\/script&gt;/);
  assert.doesNotMatch(h.results.innerHTML, /evil\.test|javascript:/);
});

test('arrow keys focus first result and IME keys do not navigate or close', async () => {
  const h = harness();
  h.search('example'); h.tick(); h.requests[0].resolve(response(payload('example', [hit('first'), hit('second')]))); await flush();
  let prevented = false;
  const key = (name, extra = {}) => h.listeners.keydown({ key: name, preventDefault() { prevented = true; }, ...extra });
  key('Enter', { isComposing: true }); key('Escape', { keyCode: 229 }); key('ArrowDown', { isComposing: true });
  assert.equal(prevented, false);
  assert.equal(h.context.document.activeElement, h.input);
  assert.equal(h.context.location.href, '');
  key('ArrowDown');
  assert.equal(h.context.document.activeElement.dataset.i, '0');
  key('ArrowDown');
  assert.equal(h.context.document.activeElement.dataset.i, '1');
});

test('changing query clears results immediately and aborts in-flight request', async () => {
  const h = harness();
  h.search('old'); h.tick(); h.requests[0].resolve(response(payload('old', [hit('old')]))); await flush();
  h.search('pending');
  assert.doesNotMatch(h.results.innerHTML, /old/); h.enter(); assert.equal(h.context.location.href, '');
  h.tick(); h.search('new');
  assert.equal(h.requests[1].options.signal.aborted, true);
  assert.match(h.results.innerHTML, /搜索中/);
});

test('late success or failure cannot overwrite newer results; subsequent searches recover', async () => {
  for (const stale of [r => r.resolve(response(payload('first', [hit('stale')]))), r => r.reject(new Error('offline'))]) {
    const h = harness();
    h.search('first'); h.tick(); h.search('second'); h.tick();
    h.requests[1].resolve(response(payload('second', [hit('second')]))); await flush();
    assert.match(h.results.innerHTML, /second/);
    stale(h.requests[0]); await flush();
    assert.match(h.results.innerHTML, /second/); assert.notEqual(h.results.textContent, '搜索失败，请重试。');
    h.search('third'); h.tick(); h.requests[2].resolve(response(payload('third', [hit('third')]))); await flush();
    assert.match(h.results.innerHTML, /third/);
  }
});

test('an index refresh keeps the focused result and its selection', async () => {
  const h = harness();
  h.search('笔记'); h.tick();
  h.requests[0].resolve(response(payload('笔记', [hit('a'), hit('b'), hit('c')]))); await flush();
  h.results.querySelectorAll()[1].focus();
  assert.equal(h.context.sel, 1);
  h.context.searchRefresh = true;
  h.listeners.input(); h.tick();
  h.requests[1].resolve(response(payload('笔记', [hit('a'), hit('b'), hit('c'), hit('d')]))); await flush();
  const anchors = h.results.querySelectorAll();
  assert.equal(h.context.searchRefresh, false);
  assert.equal(h.context.sel, 1, 'selection follows the same index');
  assert.equal(h.context.document.activeElement, anchors[1], 'focus is restored to the hit');
});

test('typing a new query still starts at the first result', async () => {
  const h = harness();
  h.search('笔记'); h.tick();
  h.requests[0].resolve(response(payload('笔记', [hit('a'), hit('b')]))); await flush();
  h.results.querySelectorAll()[1].focus();
  h.search('文档'); h.tick();
  h.requests[1].resolve(response(payload('文档', [hit('c'), hit('d')]))); await flush();
  assert.equal(h.context.sel, 0);
});

test('Tab wraps at the dialog edges and ignores implicit targets', async () => {
  const h = harness();
  h.search('笔记'); h.tick();
  h.requests[0].resolve(response(payload('笔记', [hit('a'), hit('b')]))); await flush();
  const anchors = h.results.querySelectorAll();
  anchors[anchors.length - 1].focus();
  let prevented = false;
  h.listeners.keydown({ key: 'Tab', shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Tab from the last hit wraps');
  assert.equal(h.context.document.activeElement, h.context.document.getElementById('searchClose'));
  prevented = false;
  h.listeners.keydown({ key: 'Tab', shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Shift+Tab from the header wraps backwards');
  assert.equal(h.context.document.activeElement, anchors[anchors.length - 1]);
  prevented = false;
  h.context.document.activeElement = {};
  h.listeners.keydown({ key: 'Tab', shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'an implicit focus target is left alone');
});

test('status line distinguishes the real total from the displayed count', async () => {
  const h = harness();
  h.search('代理'); h.tick();
  const hits = Array.from({ length: 15 }, (_, i) => hit('结果' + i));
  h.requests[0].resolve(response({ total: 200, hits, terms: ['代理'] })); await flush();
  assert.equal(h.status.textContent, '找到 200 个结果，当前显示 15 条');
  assert.equal(h.results.querySelectorAll().length, 15);
});

test('a spaceless Chinese query highlights via server terms', async () => {
  const h = harness();
  h.search('代理配置'); h.tick();
  h.requests[0].resolve(response({ total: 1, hits: [{ ...hit('中文笔记'), snippet: '这里的代理与配置说明' }], terms: ['代理', '配置'] })); await flush();
  assert.match(h.results.innerHTML, /<mark>代理<\/mark>/);
  assert.match(h.results.innerHTML, /<mark>配置<\/mark>/);
});

test('field syntax words are not highlighted when absent from terms', async () => {
  const h = harness();
  h.search('title:代理'); h.tick();
  h.requests[0].resolve(response({ total: 1, hits: [{ ...hit('标题'), snippet: 'title 代理 content' }], terms: ['代理'] })); await flush();
  assert.match(h.results.innerHTML, /<mark>代理<\/mark>/);
  assert.doesNotMatch(h.results.innerHTML, /<mark>title<\/mark>/);
});

test('object payloads missing hits or terms are rejected like malformed data', async () => {
  for (const bad of [{ total: 1, hits: [hit('x')] }, { total: 1, terms: [], hits: 'nope' }, { total: '1', hits: [], terms: [] }]) {
    const h = harness();
    h.search('x'); h.tick(); h.requests[0].resolve(response(bad)); await flush();
    assert.equal(h.results.textContent, '搜索失败，请重试。');
    assert.equal(h.status.textContent, '搜索失败，请重试。');
  }
});

test('IME composition sends no request and keeps results; commit searches once with the final text', async () => {
  const h = harness();
  // 先有一次已完成的搜索，建立「已有结果」基线。
  h.search('旧查询'); h.tick();
  h.requests[0].resolve(response(payload('旧查询', [hit('已有结果')]))); await flush();
  assert.match(h.results.innerHTML, /已有结果/);
  const kept = h.results.innerHTML;
  const keptStatus = h.status.textContent;
  // compositionstart → 若干组字 input（isComposing: true）：不发请求、不清空结果、不闪「搜索中」。
  h.composeStart();
  for (const q of ['b', 'bi', 'bij', 'biji']) h.composeInput(q);
  assert.equal(h.timerPending(), false, 'composing input must not arm the debounce');
  assert.equal(h.requests.length, 1, 'no /api/search request during composition');
  assert.equal(h.results.innerHTML, kept, 'existing hits stay visible during composition');
  assert.equal(h.status.textContent, keptStatus, 'no 搜索中 flicker during composition');
  // compositionend + 最终 input：恰好 1 次请求，查询词为最终提交的中文文本。
  h.composeEnd('笔记');
  h.commitInput();
  h.tick();
  assert.equal(h.requests.length, 2, 'exactly one request after compositionend + final input');
  assert.ok(h.requests[1].url.startsWith('/api/search?q=' + encodeURIComponent('笔记') + '&'), 'query is the committed text');
  h.requests[1].resolve(response(payload('笔记', [hit('最终结果')]))); await flush();
  assert.match(h.results.innerHTML, /最终结果/);
});

