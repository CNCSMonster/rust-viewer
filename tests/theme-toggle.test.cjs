'use strict';
// 主题切换与持久化（static/app.js:44–63）直接行为测试。整文件 harness。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./app-harness.cjs');

const theme = h => h.document.documentElement.dataset.theme;

test('已保存的深色主题直接生效，忽略系统偏好', () => {
  const h = createHarness({ storage: { 'rv-theme': 'dark' }, prefersDark: false });
  assert.equal(theme(h), 'dark');
});

test('已保存的浅色主题优先于系统深色偏好', () => {
  const h = createHarness({ storage: { 'rv-theme': 'light' }, prefersDark: true });
  assert.equal(theme(h), 'light');
});

test('无保存时跟随系统 prefers-color-scheme', () => {
  assert.equal(theme(createHarness({ prefersDark: true })), 'dark');
  assert.equal(theme(createHarness({ prefersDark: false })), 'light');
});

test('非法保存值回退到系统偏好而非崩溃', () => {
  assert.equal(theme(createHarness({ storage: { 'rv-theme': 'blue' }, prefersDark: true })), 'dark');
  assert.equal(theme(createHarness({ storage: { 'rv-theme': 'blue' }, prefersDark: false })), 'light');
});

test('点击主题按钮在深浅之间切换并写入 localStorage', () => {
  const h = createHarness({ storage: { 'rv-theme': 'dark' } });
  const btn = h.id('themeBtn');
  assert.equal(theme(h), 'dark');
  btn.click();
  assert.equal(theme(h), 'light', '第一次点击应切到浅色');
  assert.equal(h.localStorage.get('rv-theme'), 'light', '切换必须持久化');
  btn.click();
  assert.equal(theme(h), 'dark', '第二次点击应切回深色');
  assert.equal(h.localStorage.get('rv-theme'), 'dark');
});

test('无 matchMedia 的环境默认浅色且不抛错', () => {
  const h = createHarness({ matchMedia: false, prefersDark: true });
  assert.equal(theme(h), 'light', 'matchMedia 缺失时 prefersDark 取 falsy，落到浅色');
  h.id('themeBtn').click();
  assert.equal(theme(h), 'dark', '缺失 matchMedia 不影响手动切换');
});
