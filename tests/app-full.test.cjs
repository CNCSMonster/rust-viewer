'use strict';
// 整文件 harness 驱动其余逻辑块（vendor/侧栏/轮询/元数据/图表/搜索/文章刷新），
// 与三块直接测试合计使 static/app.js 行覆盖率 ≥90%。仅 node 内置，零新依赖。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, flush } = require('./app-harness.cjs');

function makeRoutes(over = {}) {
  const state = {
    cats: over.cats || [
      { recent: true, label: '最近更新', items: [{ id: 'cat/dir/page', url: '/cat/dir/page', title: 'Page' }] },
      { flat: true, items: [{ id: 'readme', url: '/readme', label: '概览', title: 'Readme' }] },
      { key: 'cat', label: 'Cat', items: [{ id: 'cat/dir/page', url: '/cat/dir/page', title: 'Page' }, { id: 'cat/top', url: '/cat/top', title: 'Top' }] },
    ],
    status: over.status || { instance: 'i1', revision: 1, verify: 0 },
    search: over.search || { total: 1, hits: [{ url: '/cat/dir/page', title: 'Page', category: 'Cat', snippet: 'hello world' }], terms: ['hello'] },
    article: over.article || '<main class="content"><p>new</p></main><button id="rightBtn"></button>',
    sidebarPending: !!over.sidebarPending, fail: over.fail || {},
  };
  const route = url => {
    if (url.startsWith('/api/sidebar')) {
      if (state.sidebarPending) return new Promise(() => {});
      return state.fail.sidebar ? Promise.resolve({ ok: false }) : Promise.resolve({ ok: true, json: async () => state.cats });
    }
    if (url.startsWith('/api/status')) return state.fail.status ? Promise.reject(new Error('net')) : Promise.resolve({ ok: true, json: async () => state.status });
    if (url.startsWith('/api/search')) return state.fail.search ? Promise.resolve({ ok: false, status: state.fail.searchStatus || 500 }) : Promise.resolve({ ok: true, json: async () => state.search });
    return state.fail.article ? Promise.resolve({ ok: false, status: state.fail.articleStatus || 500 }) : Promise.resolve({ ok: true, text: async () => state.article });
  };
  return { route, state };
}
const boot = { rvRevision: '1', rvInstance: 'i1', rvVerifyCount: '0' };
const loc = { pathname: '/note', search: '?id=cat%2Fdir%2Fpage' };
const setup = (opts = {}) => { const { route, state } = makeRoutes(opts.routes); const h = createHarness(Object.assign({ routes: route, bodyDataset: boot, location: loc }, opts.harness)); return { h, state }; };

// ---------- 侧栏 ----------
test('侧栏渲染最近/平铺/分类树并展开当前页祖先', async () => {
  const { h } = setup();
  await flush();
  const tree = h.id('sidebarTree');
  assert.ok(tree.querySelectorAll('details').length >= 2, '应含分类与子目录 details');
  assert.ok(tree.querySelectorAll('a.tree-leaf').length >= 2);
  assert.ok(tree.querySelectorAll('a.tree-flat').length === 1, '平铺项顶级链接');
  assert.ok(tree.innerHTML.includes('tree-recent'), '最近更新跨分类入口');
  const active = tree.querySelectorAll('a.active');
  assert.ok(active.length >= 1, '当前页高亮');
});

test('侧栏展开状态持久化并在重建后恢复', async () => {
  const { h } = setup();
  await flush();
  const d = h.id('sidebarTree').querySelectorAll('details')[0];
  d.open = false;
  h.fire(d, 'toggle');
  const saved = JSON.parse(h.localStorage.get('rv-tree-paths'));
  assert.equal(saved[d.dataset.treeKey], false, '收起写入本地');
  const toggle = h.id('showVerify'); toggle.checked = true; h.fire(toggle, 'change'); // 触发 loadSidebar 重建
  await flush();
  const rebuilt = h.id('sidebarTree').querySelectorAll('details').find(x => x.dataset.treeKey === d.dataset.treeKey);
  assert.equal(rebuilt.open, false, '重建后恢复收起状态');
});

test('左栏按钮折叠/展开侧栏并持久化 aria 状态', async () => {
  const { h } = setup();
  await flush();
  const sidebar = h.id('sidebar'), menu = h.id('leftBtn');
  assert.equal(sidebar.classList.contains('hidden'), false);
  menu.click();
  assert.equal(sidebar.classList.contains('hidden'), true);
  assert.equal(menu.getAttribute('aria-expanded'), 'false');
  assert.equal(h.localStorage.get('rv-sidebar'), '1');
  menu.click();
  assert.equal(sidebar.classList.contains('hidden'), false);
  assert.equal(h.localStorage.get('rv-sidebar'), '0');
});

test('侧栏请求超时后可重试成功', async () => {
  const { h, state } = setup({ routes: { sidebarPending: true } });
  await flush();
  h.tick(10000); // boundedRequest 超时
  await flush();
  state.sidebarPending = false;
  const toggle = h.id('showVerify'); toggle.checked = true; h.fire(toggle, 'change'); // 触发重试
  await flush();
  assert.ok(h.id('sidebarTree').querySelectorAll('details').length >= 1, '重试后渲染成功');
});

// ---------- 验证稿开关与计数 ----------
test('验证稿开关切换写本地、刷新状态文字并重拉侧栏', async () => {
  const { h } = setup({ routes: { status: { instance: 'i1', revision: 1, verify: 5 } }, harness: { bodyDataset: Object.assign({}, boot, { rvVerifyCount: '5' }) } });
  await flush();
  const toggle = h.id('showVerify');
  assert.equal(h.id('verifyStatus').textContent, '已隐藏 5 篇验证稿');
  toggle.checked = true;
  h.fire(toggle, 'change');
  await flush();
  assert.equal(h.localStorage.get('rv-show-verify'), '1');
  assert.equal(h.id('verifyStatus').textContent, '已显示 5 篇验证稿');
  assert.ok(h.fetchCalls.some(c => c.url.includes('show_verify=true')), '开关后重拉侧栏带 show_verify=true');
});

test('验证稿计数跨 0 边界整页刷新，同侧只更新文字', async () => {
  const { h, state } = setup();
  await flush();
  state.status = { instance: 'i1', revision: 2, verify: 3 };
  h.tick(1000); await flush();
  assert.equal(h.context.__reloads, 1, '0 -> 3 触发整页刷新');
  assert.equal(h.document.body.dataset.rvVerifyCount, '3');
});

// ---------- 元数据 ----------
test('元数据默认展开，读者收起后写偏好且程序化 toggle 不写', async () => {
  const { h } = setup({ harness: { content: '<details class="note-meta"><summary>摘要</summary><p>meta</p></details>' } });
  await flush();
  const box = h.document.querySelector('.content details.note-meta');
  assert.equal(box.open, true, '默认展开');
  assert.equal(box.dataset.rvMetaBound, '1');
  h.fire(box, 'toggle'); // 无 summary 点击
  assert.equal(h.localStorage.has('rv-show-meta'), false, '程序化 toggle 不写偏好');
  box.querySelector('summary').click();
  box.open = false;
  h.fire(box, 'toggle');
  assert.equal(h.localStorage.get('rv-show-meta'), '0', '读者收起写 0');
});

test('元数据偏好 0 在加载时收起', async () => {
  const { h } = setup({ harness: { storage: { 'rv-show-meta': '0' }, content: '<details class="note-meta"><summary>摘要</summary></details>' } });
  await flush();
  assert.equal(h.document.querySelector('.content details.note-meta').open, false);
});

// ---------- 轮询与文章刷新 ----------
test('版本不变时不重拉文章，版本变化时替换正文并保留滚动', async () => {
  const { h, state } = setup({ harness: { content: '<p>old</p>' }, routes: { article: '<main class="content"><p>new</p></main><button id="rightBtn"></button>' } });
  await flush();
  const content = h.document.querySelector('.content');
  content.scrollTop = 42;
  const before = h.fetchCalls.filter(c => !c.url.startsWith('/api/')).length;
  h.tick(1000); await flush(); // 版本仍 1，不变
  assert.equal(h.fetchCalls.filter(c => !c.url.startsWith('/api/')).length, before, '版本未变不拉文章');
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  state.article = '<main class="content"><p>new</p></main><button id="rightBtn"></button>';
  h.tick(1000); await flush();
  assert.equal(content.textContent, 'new', '正文被替换');
  assert.equal(content.scrollTop, 42, '滚动位置保留');
});

test('文章请求失败显示提示条，恢复后清除', async () => {
  const { h, state } = setup({ harness: { content: '<p>old</p>' } });
  await flush();
  state.fail.article = true; state.fail.articleStatus = 404;
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  const notice = h.document.body.querySelector('div[role="status"]');
  assert.ok(notice, '应创建提示条');
  assert.equal(notice.textContent, '文章已删除或不可访问；显示上次内容，正在重试。');
  assert.equal(notice.hidden, false);
  state.fail.article = false;
  state.article = '<main class="content"><p>old</p></main><button id="rightBtn"></button>';
  state.status = { instance: 'i1', revision: 3, verify: 0 };
  h.tick(1000); await flush();
  assert.equal(notice.hidden, true, '恢复后提示条隐藏');
});

test('状态轮询失败后下一轮重置基线重拉', async () => {
  const { h, state } = setup();
  await flush();
  state.fail.status = true;
  h.tick(1000); await flush();
  state.fail.status = false;
  const before = h.fetchCalls.filter(c => c.url.startsWith('/api/sidebar')).length;
  h.tick(1000); await flush();
  assert.ok(h.fetchCalls.filter(c => c.url.startsWith('/api/sidebar')).length > before, '重连后重拉侧栏');
});

// ---------- 本地图片缓存击穿 ----------
test('同源 svg 图片在刷新时探针成功后替换为击穿 URL', async () => {
  const { h, state } = setup({ harness: { content: '<p>old</p><img src="/img/a.svg">' }, routes: { article: '<main class="content"><p>old</p><img src="/img/a.svg"></main><button id="rightBtn"></button>' } });
  await flush();
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  h.tick(0); await flush(); // 探针 onload
  const img = h.document.querySelector('.content img');
  assert.ok(img.getAttribute('src').includes('rv_reload='), '同源 svg 被缓存击穿');
});

test('srcset/picture/跨域/非图片/带 view=note 的图片不做击穿', async () => {
  const imgs = '<img src="/a.svg" srcset="/a.svg 2x"><picture><img src="/b.svg"></picture><img src="http://other/c.svg"><img src="/d.txt"><img src="/e.svg?view=note">';
  const { h, state } = setup({ harness: { content: '<p>old</p>' + imgs }, routes: { article: '<main class="content"><p>old</p>' + imgs + '</main><button id="rightBtn"></button>' } });
  await flush();
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush(); h.tick(0); await flush();
  for (const img of h.document.querySelectorAll('.content img')) {
    assert.ok(!img.getAttribute('src').includes('rv_reload='), '这些图片不应被击穿: ' + img.getAttribute('src'));
  }
});

// ---------- vendor 按需加载 ----------
test('KaTeX 按需注入成功后渲染公式', async () => {
  const rendered = [];
  const { h } = setup({ harness: { content: '<span class="math-inline">$a$</span><div class="math-block">$$b$$</div>', windowGlobals: { katex: { render: (s, el, o) => rendered.push({ s, display: o.displayMode }) } } } });
  await flush();
  assert.deepEqual(rendered.map(r => r.s), ['a', 'b']);
  assert.deepEqual(rendered.map(r => r.display), [false, true]);
});

test('vendor 脚本加载失败后可重试注入', async () => {
  const { h, state } = setup({ harness: { content: '<span class="math-inline">$a$</span>' } });
  await flush();
  const script = h.document.head.querySelector('script');
  assert.ok(script, '应注入 katex 脚本');
  assert.equal(script.nonce, 'nonce-test', '动态脚本继承 nonce');
  script.onerror();
  await flush();
  // 文章刷新重新触发 initializeArticle -> renderMath -> loadVendor（闭包私有，经 DOM 驱动）
  state.article = '<main class="content"><span class="math-inline">$b$</span></main><button id="rightBtn"></button>';
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  assert.equal(h.document.head.querySelectorAll('script').length, 2, '失败后重试注入新脚本');
});

test('vendor 加载超时后迟到加载仍生效', async () => {
  const { h, state } = setup({ harness: { content: '<span class="math-inline">$a$</span>' } });
  await flush();
  const script = h.document.head.querySelector('script');
  h.tick(180000); // 超时，缓存清除
  await flush();
  script.onload(); // 迟到加载 -> vendorPromises[src] = Promise.resolve
  await flush();
  state.article = '<main class="content"><span class="math-inline">$b$</span></main><button id="rightBtn"></button>';
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  assert.equal(h.document.head.querySelectorAll('script').length, 1, '迟到加载满足后续调用，不再注入');
});

test('vendor 加载成功但脚本未定义全局时告警', async () => {
  const warns = [];
  const { h } = setup({ harness: { content: '<span class="math-inline">$a$</span>', console: { warn: m => warns.push(m) } } });
  await flush();
  h.document.head.querySelector('script').onload();
  await flush();
  assert.ok(warns.some(w => String(w).includes('katex')), '未定义 window.katex 应告警');
});

// ---------- Mermaid 放大 ----------
test('图表放大对话框缩放/重置/关闭', async () => {
  const { h } = setup({ harness: { content: '<div class="mermaid"><svg><rect></rect></svg></div>', windowGlobals: { mermaid: { initialize() {}, run: () => Promise.resolve() } } } });
  await flush();
  const diagram = h.document.querySelector('.content .mermaid');
  const svg = diagram.querySelector('svg');
  svg.viewBox = { baseVal: { width: 200, height: 100 } };
  svg._rectWidth = 200; svg._rectHeight = 100;
  const btn = Array.from(diagram.parentNode.querySelectorAll('button')).find(b => b.textContent === '放大查看图表');
  btn.click();
  const dialog = h.document.body.querySelector('dialog.diagram-dialog');
  assert.ok(dialog, '应创建放大对话框');
  assert.equal(dialog.open, true);
  const level = dialog.querySelector('.diagram-controls span[role="status"]');
  assert.equal(level.textContent, '100%');
  const [zoomOut, zoomIn, reset] = dialog.querySelectorAll('.diagram-controls button');
  zoomIn.click();
  assert.equal(level.textContent, '125%');
  zoomOut.click();
  assert.equal(level.textContent, '100%');
  for (let i = 0; i < 12; i++) zoomIn.click();
  assert.equal(level.textContent, '400%');
  assert.equal(zoomIn.disabled, true, '上限禁用放大');
  for (let i = 0; i < 15; i++) zoomOut.click();
  assert.equal(level.textContent, '25%');
  assert.equal(zoomOut.disabled, true, '下限禁用缩小');
  reset.click();
  assert.equal(level.textContent, '100%');
  const buttons = dialog.querySelectorAll('.diagram-controls button');
  buttons[buttons.length - 1].click(); // 关闭按钮（控件区最后一个 button）
  assert.equal(h.document.body.querySelector('dialog.diagram-dialog'), null, '关闭后移除对话框');
});

test('Mermaid 按主题初始化并渲染', async () => {
  const calls = [];
  const { h } = setup({ harness: { storage: { 'rv-theme': 'dark' }, content: '<div class="mermaid"><svg></svg></div>', windowGlobals: { mermaid: { initialize: o => calls.push(o), run: () => Promise.resolve() } } } });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].theme, 'dark', '深色主题用 dark');
  assert.equal(calls[0].startOnLoad, false);
});

// ---------- 搜索 ----------
async function openAndSearch(h, q) {
  h.id('searchBtn').click();
  const input = h.id('searchInput');
  input.value = q;
  h.fire(input, 'input');
  h.tick(120);
  await flush();
}

test('打开搜索框重置状态并聚焦输入', async () => {
  const { h } = setup();
  await flush();
  h.id('searchBtn').click();
  assert.equal(h.id('searchModal').open, true);
  assert.equal(h.id('searchStatus').textContent, '输入关键词开始搜索');
  assert.equal(h.document.activeElement, h.id('searchInput'));
});

test('Ctrl+K 打开搜索，Escape 关闭并还原焦点', async () => {
  const { h } = setup();
  await flush();
  h.id('searchBtn').focus();
  h.docEvent('keydown', { key: 'k', ctrlKey: true });
  assert.equal(h.id('searchModal').open, true);
  h.docEvent('keydown', { key: 'Escape' });
  assert.equal(h.id('searchModal').open, false);
});

test('搜索渲染命中并高亮服务端词表', async () => {
  const { h } = setup();
  await flush();
  await openAndSearch(h, 'hello');
  const hits = h.id('searchResults').querySelectorAll('a.hit');
  assert.equal(hits.length, 1);
  assert.equal(h.id('searchStatus').textContent, '找到 1 个结果');
  assert.ok(hits[0].querySelector('.hs').innerHTML.includes('<mark>hello</mark>'), '词表高亮');
});

test('命中总数大于显示数时状态文字给出真实总数', async () => {
  const { h } = setup({ routes: { search: { total: 200, hits: [{ url: '/a', title: 'A', category: 'C', snippet: 'x' }], terms: [] } } });
  await flush();
  await openAndSearch(h, 'x');
  assert.equal(h.id('searchStatus').textContent, '找到 200 个结果，当前显示 1 条');
});

test('无结果与搜索失败的界面反馈', async () => {
  const { h, state } = setup({ routes: { search: { total: 0, hits: [], terms: [] } } });
  await flush();
  await openAndSearch(h, 'none');
  assert.equal(h.id('searchStatus').textContent, '无结果');
  state.fail.search = true; state.fail.searchStatus = 400;
  await openAndSearch(h, 'toolong');
  assert.equal(h.id('searchStatus').textContent, '搜索内容过长，请缩短后重试。');
  state.fail.searchStatus = 500;
  await openAndSearch(h, 'err');
  assert.equal(h.id('searchStatus').textContent, '搜索失败，请重试。');
});

test('非法命中 URL 被过滤', async () => {
  const { h } = setup({ routes: { search: { total: 4, hits: [{ url: '//evil.com', title: 'a', category: 'c', snippet: '' }, { url: 'http://other/x', title: 'b', category: 'c', snippet: '' }, { url: '/ok', title: 'c', category: 'c', snippet: '' }, { url: '/bad\\x', title: 'd', category: 'c', snippet: '' }], terms: [] } } });
  await flush();
  await openAndSearch(h, 'q');
  const hits = h.id('searchResults').querySelectorAll('a.hit');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].href, '/ok');
});

test('IME 组字期间不发请求，组字结束后搜一次', async () => {
  const { h } = setup();
  await flush();
  h.id('searchBtn').click();
  const input = h.id('searchInput');
  h.fire(input, 'compositionstart');
  input.value = 'ni';
  h.fire(input, 'input', { isComposing: true });
  h.tick(120); await flush();
  const during = h.fetchCalls.filter(c => c.url.startsWith('/api/search')).length;
  assert.equal(during, 0, '组字期间不发搜索请求');
  input.value = '你';
  h.fire(input, 'compositionend');
  h.tick(120); await flush();
  assert.equal(h.fetchCalls.filter(c => c.url.startsWith('/api/search')).length, 1, '组字结束后搜一次');
});

test('方向键移动选中、Enter 打开命中', async () => {
  const { h } = setup({ routes: { search: { total: 2, hits: [{ url: '/a', title: 'A', category: 'C', snippet: '' }, { url: '/b', title: 'B', category: 'C', snippet: '' }], terms: [] } } });
  await flush();
  await openAndSearch(h, 'q');
  const input = h.id('searchInput');
  input.focus();
  h.docEvent('keydown', { key: 'ArrowDown' });
  const hits = h.id('searchResults').querySelectorAll('a.hit');
  assert.equal(h.document.activeElement, hits[0], 'ArrowDown 从输入框跳到第一条');
  h.docEvent('keydown', { key: 'ArrowDown' });
  assert.equal(h.document.activeElement, hits[1]);
  h.docEvent('keydown', { key: 'ArrowUp' });
  assert.equal(h.document.activeElement, hits[0]);
});

test('高亮函数转义正则特殊字符且无词表时纯转义', async () => {
  const { h } = setup({ routes: { search: { total: 1, hits: [{ url: '/a', title: 'A', category: 'C', snippet: 'a.b <c>' }], terms: ['a.b', '<c>'] } } });
  await flush();
  await openAndSearch(h, 'q');
  const hs = h.id('searchResults').querySelector('.hs').innerHTML;
  assert.ok(hs.includes('<mark>a.b</mark>'), '点号按字面匹配');
  assert.ok(hs.includes('<mark>&lt;c&gt;</mark>'), '尖括号转义后高亮');
});

// ---------- 交互延迟与重试 ----------
test('选区交互期间延迟文章替换，交互结束后重试应用', async () => {
  const { h, state } = setup({ harness: { content: '<p>old</p>' }, routes: { article: '<main class="content"><p>new</p></main><button id="rightBtn"></button>' } });
  await flush();
  const content = h.document.querySelector('.content');
  // 让 activeElement 落在正文内，interactionIn 返回 true，applyArticle 延迟
  const p = content.querySelector('p');
  p.focus();
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  assert.equal(content.textContent, 'old', '交互期间不替换正文');
  h.document.activeElement = null;
  h.docEvent('selectionchange');
  assert.equal(content.textContent, 'new', '交互结束后重试应用替换');
});

test('window blur 清除指针交互并应用延迟的文章更新', async () => {
  const { h, state } = setup({ harness: { content: '<p>old</p>' }, routes: { article: '<main class="content"><p>new</p></main><button id="rightBtn"></button>' } });
  await flush();
  const content = h.document.querySelector('.content');
  h.docEvent('pointerdown', { pointerId: 3, target: content.querySelector('p') });
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  assert.equal(content.textContent, 'old', '指针交互期间延迟替换');
  h.winEvent('blur');
  h.tick(0); await flush();
  assert.equal(content.textContent, 'new', 'blur 清除指针交互后重试应用延迟更新');
});

test('pointerup 结束指针交互并应用延迟的文章更新', async () => {
  const { h, state } = setup({ harness: { content: '<p>old</p>' }, routes: { article: '<main class="content"><p>new</p></main><button id="rightBtn"></button>' } });
  await flush();
  const content = h.document.querySelector('.content');
  h.docEvent('pointerdown', { pointerId: 4, target: content.querySelector('p') });
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  assert.equal(content.textContent, 'old', '指针交互期间延迟替换');
  h.docEvent('pointerup', { pointerId: 4 });
  h.tick(0); await flush();
  assert.equal(content.textContent, 'new', 'pointerup 结束交互后重试应用延迟更新');
});


// ---------- 补充分支：选区/计数同侧/重搜/details 状态/焦点陷阱/回车/命中恢复 ----------
test('选区与正文相交时延迟文章替换', async () => {
  const sel = { isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ intersectsNode: () => true }) };
  const { h, state } = setup({ harness: { selection: sel, content: '<p>old</p>' }, routes: { article: '<main class="content"><p>new</p></main><button id="rightBtn"></button>' } });
  await flush();
  const content = h.document.querySelector('.content');
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  assert.equal(content.textContent, 'old', '选区相交期间不替换正文');
});

test('验证稿计数同侧变化只更新文字不整页刷新', async () => {
  const { h, state } = setup({ routes: { status: { instance: 'i1', revision: 1, verify: 3 } }, harness: { bodyDataset: Object.assign({}, boot, { rvVerifyCount: '3' }) } });
  await flush();
  state.status = { instance: 'i1', revision: 2, verify: 4 };
  h.tick(1000); await flush();
  assert.equal(h.context.__reloads, 0, '同侧不整页刷新');
  assert.equal(h.document.body.dataset.rvVerifyCount, '4');
  assert.equal(h.id('verifyStatus').textContent, '已隐藏 4 篇验证稿');
});

test('索引刷新时开放的搜索框按原查询重搜', async () => {
  const { h, state } = setup();
  await flush();
  h.id('searchBtn').click();
  h.id('searchInput').value = 'hello';
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  h.tick(120); await flush();
  assert.ok(h.fetchCalls.some(c => c.url.startsWith('/api/search')), 'refreshSearch 触发重搜');
});

test('文章刷新保留读者收起的 details 状态', async () => {
  const { h, state } = setup({ harness: { content: '<details open><summary>章节</summary><p>x</p></details>' }, routes: { article: '<main class="content"><details open><summary>章节</summary><p>y</p></details></main><button id="rightBtn"></button>' } });
  await flush();
  const content = h.document.querySelector('.content');
  content.querySelector('details').open = false;
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  const d = content.querySelector('details');
  assert.ok(d.textContent.includes('y'), '正文已更新');
  assert.equal(d.open, false, '收起状态跨刷新保留');
});

test('搜索框 Tab 焦点陷阱首尾循环', async () => {
  const { h } = setup({ routes: { search: { total: 1, hits: [{ url: '/a', title: 'A', category: 'C', snippet: '' }], terms: [] } } });
  await flush();
  await openAndSearch(h, 'q');
  const modal = h.id('searchModal');
  const focusables = modal.querySelectorAll('button, input, a[href], select, textarea, [tabindex]').filter(e => !e.disabled && e.tabIndex !== -1);
  const first = focusables[0], last = focusables[focusables.length - 1];
  last.focus();
  h.docEvent('keydown', { key: 'Tab' });
  assert.equal(h.document.activeElement, first, '末尾 Tab 回到首个');
  first.focus();
  h.docEvent('keydown', { key: 'Tab', shiftKey: true });
  assert.equal(h.document.activeElement, last, '首个 Shift+Tab 到末尾');
});

test('输入框回车打开当前选中命中', async () => {
  const { h } = setup({ routes: { search: { total: 1, hits: [{ url: '/a', title: 'A', category: 'C', snippet: '' }], terms: [] } } });
  await flush();
  await openAndSearch(h, 'q');
  h.id('searchInput').focus();
  let clicked = false;
  h.id('searchResults').querySelector('a.hit').addEventListener('click', () => { clicked = true; });
  h.docEvent('keydown', { key: 'Enter' });
  assert.equal(clicked, true, 'Enter 触发命中点击');
});

test('索引刷新后恢复之前聚焦的命中', async () => {
  const { h, state } = setup({ routes: { search: { total: 2, hits: [{ url: '/a', title: 'A', category: 'C', snippet: '' }, { url: '/b', title: 'B', category: 'C', snippet: '' }], terms: [] } } });
  await flush();
  await openAndSearch(h, 'q');
  h.id('searchResults').querySelectorAll('a.hit')[1].focus();
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  h.tick(120); await flush();
  const newHits = h.id('searchResults').querySelectorAll('a.hit');
  assert.equal(h.document.activeElement, newHits[1], '刷新后恢复聚焦第二条');
});


test('选区与正文不相交时正常应用文章替换', async () => {
  const sel = { isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ intersectsNode: () => false }) };
  const { h, state } = setup({ harness: { selection: sel, content: '<p>old</p>' }, routes: { article: '<main class="content"><p>new</p></main><button id="rightBtn"></button>' } });
  await flush();
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush();
  assert.equal(h.document.querySelector('.content').textContent, 'new', '选区不相交则替换正文');
});


test('状态轮询失败重置基线后，重试守卫清除失配的待应用文章', async () => {
  const { h, state } = setup({ harness: { content: '<p>old</p>' }, routes: { article: '<main class="content"><p>new</p></main><button id="rightBtn"></button>' } });
  await flush();
  const content = h.document.querySelector('.content');
  content.querySelector('p').focus(); // 交互落在正文 → applyArticle 延迟，deferredArticle 滞留
  state.status = { instance: 'i1', revision: 2, verify: 0 };
  h.tick(1000); await flush(); // rev2 刷新被交互阻塞
  assert.equal(content.textContent, 'old', '交互期间延迟替换');
  state.fail.status = true;
  h.tick(1000); await flush(); // 轮询失败 → catch 置 seenRevision=null（不经 refreshArticle、不清 deferredArticle）
  h.tick(1000); await flush(); // retry 定时器 → applyArticle 守卫 pending.revision !== seenRevision(null) → 清空 pending
  h.document.activeElement = null; // 结束交互
  h.docEvent('selectionchange'); // 再次重试
  assert.equal(content.textContent, 'old', '守卫清除失配 pending 后，结束交互不再应用旧文章');
});
