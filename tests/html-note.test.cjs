'use strict';
// HTML 笔记外壳：不透明源 iframe 的消息协议与刷新保留旧正文。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, flush } = require('./app-harness.cjs');

const FRAME_HTML =
  '<div class="html-frame" data-rv-src="/_rv/site/demo.html" data-rv-revision="1">' +
  '<details class="html-resource-status" hidden><summary>资源加载失败</summary><ul></ul></details>' +
  '<iframe class="html-note" src="/_rv/site/demo.html?rv=1"></iframe>' +
  '<div class="html-status" hidden></div></div>';

function setup() {
  const opened = [];
  const replaced = [];
  const h = createHarness({
    content: FRAME_HTML,
    windowGlobals: {
      open: (url, target, features) => { opened.push({ url, target, features }); return {}; },
      history: { replaceState: (state, title, url) => replaced.push(url) },
    },
  });
  const iframe = h.document.querySelector('iframe.html-note');
  const sent = [];
  iframe.contentWindow = { postMessage: message => sent.push(message) };
  h.post = message => h.winEvent('message', { source: iframe.contentWindow, origin: 'null', data: Object.assign({ rvNote: 1 }, message) });
  return { h, iframe, sent, opened, replaced };
}

test('ready 消息隐藏状态并把 URL 锚点交给正文', async () => {
  const { h, sent } = setup();
  h.context.location.hash = '#intro';
  h.post({ type: 'ready' });
  assert.equal(h.document.querySelector('.html-status').hidden, true);
  assert.ok(sent.some(message => message.rvNote === 2 && message.type === 'scroll' && message.anchor === 'intro'));
});

test('资源失败提示只接受当前正文的外部 HTTP(S) 地址，去重且不阻止正文就绪', () => {
  const { h, iframe } = setup();
  const panel = h.document.querySelector('.html-resource-status');
  const report = url => h.post({ type: 'resource-failed', url });
  h.winEvent('message', { source: {}, data: { rvNote: 1, type: 'resource-failed', url: 'https://example.com/old' } });
  report(null);
  report('not a URL');
  report('file:///example.png');
  report('http://localhost/local.png');
  assert.equal(panel.hidden, true);
  report('https://example.com/missing.png');
  report('https://example.com/missing.png');
  report('https://example.com/style.css');
  h.post({ type: 'ready' });
  assert.equal(panel.hidden, false);
  assert.deepEqual(panel.querySelectorAll('li').map(item => item.textContent),
    ['https://example.com/missing.png', 'https://example.com/style.css']);
  assert.equal(iframe.hidden, false);
  assert.equal(h.document.querySelector('.html-frame').dataset.rvReady, '1');
});

test('伪造来源或旧 iframe 的消息不改变任何状态', async () => {
  const { h, opened, sent } = setup();
  h.winEvent('message', { source: {}, origin: 'null', data: { rvNote: 1, type: 'external', url: 'https://example.com/' } });
  h.winEvent('message', { source: (h.document.querySelector('iframe.html-note').contentWindow), origin: 'null', data: { rvNote: 9, type: 'external', url: 'https://example.com/' } });
  assert.equal(opened.length, 0);
  assert.equal(sent.length, 0);
});

test('外链交给外壳新标签打开，笔记链接交给外壳导航', async () => {
  const { h, opened } = setup();
  h.post({ type: 'external', url: 'https://example.com/a' });
  assert.deepEqual(opened[0].url, 'https://example.com/a');
  assert.equal(opened[0].target, '_blank');
  h.post({ type: 'external', url: 'javascript:alert(1)' });
  assert.equal(opened.length, 1, 'only http(s) links may open');
  h.post({ type: 'navigate', path: '/dir/next.md' });
  assert.equal(h.context.location.href, '/dir/next.md');
  h.post({ type: 'navigate', path: '//evil.example/x' });
  assert.equal(h.context.location.href, '/dir/next.md', 'protocol-relative navigation must be rejected');
  h.post({ type: 'navigate', path: '/note?id=x' });
  assert.equal(h.context.location.href, '/note?id=x', 'internal query routes stay navigable');
});

test('没有用户激活时，伪造的导航/搜索/外链/hash 消息全部无效', async () => {
  const h = createHarness({ content: FRAME_HTML, userActivation: { isActive: false }, windowGlobals: { open: () => ({}), history: { replaceState: () => {} } } });
  const iframe = h.document.querySelector('iframe.html-note');
  iframe.contentWindow = { postMessage: () => {} };
  const post = message => h.winEvent('message', { source: iframe.contentWindow, origin: 'null', data: Object.assign({ rvNote: 1 }, message) });
  post({ type: 'navigate', path: '/evil.html' });
  post({ type: 'search' });
  post({ type: 'external', url: 'https://example.com/evil' });
  post({ type: 'hash', hash: '#evil' });
  assert.equal(h.context.location.href, 'http://localhost/note', 'no navigation without a user gesture');
  assert.equal(h.id('searchModal').open, false);
});

test('正文快捷键打开同一搜索框，锚点消息只更新外壳 hash', async () => {
  const { h, replaced } = setup();
  h.post({ type: 'search' });
  assert.equal(h.id('searchModal').open, true);
  h.post({ type: 'hash', hash: '#section-2' });
  assert.equal(replaced.at(-1), '#section-2');
  h.post({ type: 'hash', hash: 'javascript:alert(1)' });
  assert.equal(replaced.at(-1), '#section-2', 'malformed hashes are ignored');
});

test('HTML 页面的大纲由服务端渲染，不被前端清空', async () => {
  const h = createHarness({ content: FRAME_HTML });
  // 服务端骨架里的大纲节点在 app.js 运行前已存在。
  assert.equal(h.document.querySelector('.html-frame') !== null, true);
  assert.equal(h.document.querySelectorAll('.content h2').length, 0);
  assert.equal(h.document.getElementById('outline').innerHTML, '');
});
