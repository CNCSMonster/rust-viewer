'use strict';
// 文章大纲 buildOutline（static/app.js:321）与大纲开关直接行为测试。整文件 harness。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./app-harness.cjs');

const links = h => { const nav = h.id('outline').children[0]; return nav ? nav.children : []; };

test('按 h2/h3/h4 生成大纲链接，保留已有 id 与层级', () => {
  const h = createHarness({ content: '<h2 id="intro">引言</h2><h3>细节</h3><h4 id="deep">深层</h4><p>无关段落</p>' });
  const ls = links(h);
  assert.equal(ls.length, 3, '只收 h2/h3/h4，段落不入大纲');
  assert.equal(ls[0].href, '#intro');
  assert.equal(ls[0].textContent, '引言');
  assert.equal(ls[0].dataset.level, 'H2');
  assert.equal(ls[1].dataset.level, 'H3');
  assert.equal(ls[2].href, '#deep');
  assert.equal(ls[2].dataset.level, 'H4');
});

test('无 id 的标题自动编号，冲突时追加短横线', () => {
  const h = createHarness({ content: '<span id="rv-heading-0">占位</span><h2>甲</h2><h2>乙</h2>' });
  const hs = h.document.querySelectorAll('.content h2');
  assert.equal(hs[0].id, 'rv-heading-0-', '与既有 rv-heading-0 冲突，应追加 -');
  assert.equal(hs[1].id, 'rv-heading-1');
  assert.equal(links(h)[0].href, '#rv-heading-0-');
  assert.equal(links(h)[1].href, '#rv-heading-1');
});

test('大纲链接 href 对 id 做 URL 编码', () => {
  const h = createHarness({ content: '<h2 id="a b&amp;c">编码</h2>' });
  assert.equal(links(h)[0].href, '#' + encodeURIComponent('a b&c'));
});

test('h1/h5 与 .content 之外的标题不入大纲', () => {
  const h = createHarness({ content: '<h1>一级</h1><h5>五级</h5><h2>二级</h2>' });
  assert.equal(links(h).length, 1);
  assert.equal(links(h)[0].textContent, '二级');
});

test('大纲开关默认收起，点击展开并持久化，再点收起', () => {
  const h = createHarness({ content: '<h2>标题</h2>' });
  const outline = h.id('outline'), btn = h.id('rightBtn');
  assert.equal(outline.hidden, true, '默认收起');
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  btn.click();
  assert.equal(outline.hidden, false, '点击后展开');
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  assert.equal(h.localStorage.get('rv-outline'), '1');
  btn.click();
  assert.equal(outline.hidden, true);
  assert.equal(h.localStorage.get('rv-outline'), '0');
});

test('持久化的展开状态在加载时恢复', () => {
  const h = createHarness({ storage: { 'rv-outline': '1' }, content: '<h2>标题</h2>' });
  assert.equal(h.id('outline').hidden, false);
  assert.equal(h.id('rightBtn').getAttribute('aria-expanded'), 'true');
});

test('无大纲容器时 buildOutline 安全返回不抛错', () => {
  const h = createHarness({ html: '<main class="content"><h2>标题</h2></main>' });
  assert.equal(h.id('outline'), null);
  assert.equal(h.document.querySelectorAll('.content h2').length, 1);
});
