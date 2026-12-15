'use strict';
// 代码块复制 setupCopyButtons（static/app.js:351）直接行为测试。整文件 harness。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, flush } = require('./app-harness.cjs');

const containers = h => h.document.querySelectorAll('.content .code-copy-container');

test('每个 pre 套上复制容器，按钮与状态条就位且 pre 被移入容器', () => {
  const h = createHarness({ content: '<pre>code one</pre><pre>code two</pre>' });
  const cs = containers(h);
  assert.equal(cs.length, 2);
  for (const c of cs) {
    assert.equal(c.className, 'code-copy-container');
    assert.equal(c.children.length, 3, '容器含按钮、状态条、pre');
    const [button, status, pre] = c.children;
    assert.equal(button.tagName, 'BUTTON');
    assert.equal(button.type, 'button');
    assert.equal(button.textContent, '复制代码');
    assert.equal(status.getAttribute('role'), 'status');
    assert.equal(status.className, 'copy-status');
    assert.equal(pre.tagName, 'PRE');
    assert.equal(pre.parentNode, c, 'pre 必须被移入容器');
  }
});

test('点击复制把 pre 的完整文本（含 span 高亮与空白）写入剪贴板并反馈成功', async () => {
  const copied = [];
  const h = createHarness({ content: '<pre><span>fn</span> <span>main</span>() {}</pre>', clipboard: { writeText: t => { copied.push(t); return Promise.resolve(); } } });
  const c = containers(h)[0];
  const [button, status] = c.children;
  button.click();
  await flush();
  assert.deepEqual(copied, ['fn main() {}'], 'textContent 保留代码空白');
  assert.equal(status.textContent, '已复制');
});

test('剪贴板写入失败时给出手动复制提示', async () => {
  const h = createHarness({ content: '<pre>x</pre>', clipboard: { writeText: () => Promise.reject(new Error('denied')) } });
  const [button, status] = containers(h)[0].children;
  button.click();
  await flush();
  assert.equal(status.textContent, '复制失败，请手动选择代码');
});

test('剪贴板 API 不可用时同样落到失败提示', async () => {
  const h = createHarness({ content: '<pre>x</pre>', clipboard: null });
  const [button, status] = containers(h)[0].children;
  button.click();
  await flush();
  assert.equal(status.textContent, '复制失败，请手动选择代码');
});

test('成功反馈 2500ms 后自动清空', async () => {
  const h = createHarness({ content: '<pre>x</pre>' });
  const [button, status] = containers(h)[0].children;
  button.click();
  await flush();
  assert.equal(status.textContent, '已复制');
  h.tick(2499);
  assert.equal(status.textContent, '已复制', '未到 2500ms 不清空');
  h.tick(1);
  assert.equal(status.textContent, '', '到 2500ms 清空');
});

test('多个代码块各自独立复制互不串扰', async () => {
  const copied = [];
  const h = createHarness({ content: '<pre>aaa</pre><pre>bbb</pre>', clipboard: { writeText: t => { copied.push(t); return Promise.resolve(); } } });
  const cs = containers(h);
  cs[1].children[0].click();
  await flush();
  assert.deepEqual(copied, ['bbb']);
  assert.equal(cs[1].children[1].textContent, '已复制');
  assert.equal(cs[0].children[1].textContent, '', '未点击的块状态保持空');
});
