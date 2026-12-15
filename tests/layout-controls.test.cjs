'use strict';
// 阅读布局控制：左右栏独立开关、纯阅读、Esc/Ctrl+K、主题标签。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./app-harness.cjs');

test('左右栏独立开关，同时打开时标记 both', () => {
  const h = createHarness({ content: '<h2>标题</h2>' });
  const sidebar = h.id('sidebar'), outline = h.id('outline');
  assert.equal(sidebar.classList.contains('hidden'), false);
  assert.equal(outline.hidden, true);
  h.id('rightBtn').click();
  assert.equal(outline.hidden, false);
  assert.equal(h.id('rightBtn').getAttribute('aria-expanded'), 'true');
  assert.equal(h.document.body.classList.contains('both'), true);
  h.id('leftBtn').click();
  assert.equal(sidebar.classList.contains('hidden'), true);
  assert.equal(h.id('leftBtn').getAttribute('aria-expanded'), 'false');
  assert.equal(h.document.body.classList.contains('both'), false, '只剩右栏时不标记 both');
});

test('纯阅读隐藏两栏并恢复进入前的状态与滚动位置', () => {
  const h = createHarness({ content: '<h2>标题</h2>' });
  const content = h.document.querySelector('.content');
  h.id('leftBtn').click();   // 进入前：左关
  h.id('rightBtn').click();  // 进入前：右开
  content.scrollTop = 120;
  h.id('focusBtn').click();
  assert.equal(h.document.body.classList.contains('focus'), true);
  assert.equal(h.id('focusBtn').getAttribute('aria-pressed'), 'true');
  assert.equal(h.document.activeElement, h.id('exitFocus'), '进入后焦点落到退出按钮');
  h.id('exitFocus').click();
  assert.equal(h.document.body.classList.contains('focus'), false);
  assert.equal(h.id('sidebar').classList.contains('hidden'), true, '恢复左栏关闭');
  assert.equal(h.id('outline').hidden, false, '恢复右栏打开');
  assert.equal(content.scrollTop, 120, '恢复阅读位置');
  assert.equal(h.document.activeElement, h.id('focusBtn'));
});

test('桌面 Esc 退出纯阅读', () => {
  const h = createHarness({ content: '<h2>标题</h2>' });
  h.id('focusBtn').click();
  assert.equal(h.document.body.classList.contains('focus'), true);
  h.docEvent('keydown', { key: 'Escape' });
  assert.equal(h.document.body.classList.contains('focus'), false);
});

test('纯阅读中 Ctrl+K 打开搜索，Esc 先关搜索再退纯阅读', () => {
  const h = createHarness({ content: '<h2>标题</h2>' });
  h.id('focusBtn').click();
  h.docEvent('keydown', { key: 'k', ctrlKey: true });
  assert.equal(h.id('searchModal').open, true);
  h.docEvent('keydown', { key: 'Escape' });
  assert.equal(h.id('searchModal').open, false);
  assert.equal(h.document.body.classList.contains('focus'), true, '第一次 Esc 只关搜索');
  h.docEvent('keydown', { key: 'Escape' });
  assert.equal(h.document.body.classList.contains('focus'), false, '第二次 Esc 退出纯阅读');
});

test('纯阅读中 Esc 不越过已打开的 dialog', () => {
  const h = createHarness({ content: '<h2>标题</h2>' });
  h.id('focusBtn').click();
  const dialog = h.document.createElement('dialog');
  dialog.showModal();
  h.document.body.appendChild(dialog);
  h.docEvent('keydown', { key: 'Escape', target: dialog });
  assert.equal(h.document.body.classList.contains('focus'), true, 'dialog 自己处理 Esc，不退出纯阅读');
  h.docEvent('keydown', { key: 'Escape' });
  assert.equal(h.document.body.classList.contains('focus'), false, 'dialog 关闭后再次 Esc 才退出');
});

test('主题按钮的朗读名称随日夜切换', () => {
  const h = createHarness({ storage: { 'rv-theme': 'light' } });
  const btn = h.id('themeBtn');
  assert.equal(btn.getAttribute('aria-label'), '切换到夜间模式');
  btn.click();
  assert.equal(h.document.documentElement.dataset.theme, 'dark');
  assert.equal(btn.getAttribute('aria-label'), '切换到日间模式');
  btn.click();
  assert.equal(btn.getAttribute('aria-label'), '切换到夜间模式');
});
