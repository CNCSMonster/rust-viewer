'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/app.js', 'utf8');
const code = source.slice(source.indexOf('  function setupDiagrams()'), source.indexOf('  function initializeArticle()'));

function element(tag) {
  const el = {
    tag, children: [], style: {}, attrs: {}, events: {}, clientWidth: 500, clientHeight: 1200,
    scrollLeft: 0, scrollTop: 0, hidden: false, disabled: false,
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentNode = null; },
    insertBefore(child, ref) {
      const i = ref ? this.children.indexOf(ref) : -1;
      i < 0 ? this.children.push(child) : this.children.splice(i, 0, child);
      child.parentNode = this; return child;
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k]; },
    addEventListener(type, fn) { (this.events[type] ||= []).push(fn); },
    dispatch(type, props) {
      (this.events[type] || []).slice().forEach(fn => fn(Object.assign({ type, target: this, preventDefault() {}, stopPropagation() {} }, props)));
    },
    click() { if (!this.disabled) this.dispatch('click', {}); },
    showModal() { this.open = true; },
    close() { this.open = false; this.dispatch('close', {}); },
    remove() { this.removed = true; if (this.parentNode) this.parentNode.removeChild(this); },
    focus() { this.focused = true; },
    getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; },
    cloneNode() { return element(tag); },
    closest(sel) { return sel === 'a' && this.tag === 'a' ? this : null; },
    set textContent(v) { this._text = String(v); this.children = []; },
    get textContent() { return this._text || ''; }
  };
  return el;
}

function setup(diagrams, clipboard) {
  const body = element('body');
  const document = { body, createElement: element, querySelectorAll: () => diagrams };
  const context = { document, navigator: { clipboard }, setTimeout: () => 1, clearTimeout: () => {}, retryDeferredUpdates() {} };
  vm.createContext(context);
  vm.runInContext(code, context);
  context.setupDiagrams();
  return { body, context };
}

function makeDiagram(text, svg) {
  const diagram = element('div');
  diagram.textContent = text;
  diagram.querySelector = () => svg;
  diagram.parentNode = element('div');
  return diagram;
}

function makeSvg() {
  const svg = element('svg');
  svg.viewBox = { baseVal: { width: 1200, height: 2400 } };
  svg.getBoundingClientRect = () => ({ width: 500, height: 4 });
  return svg;
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('所有 Mermaid 图的源码可查看、逐字一致且可复制', async () => {
  const svg = makeSvg();
  const d1 = makeDiagram('graph LR\nA-->B', svg);
  const d2 = makeDiagram('sequenceDiagram\nA->>B: hi', svg);
  let copied = null;
  const { body } = setup([d1, d2], { writeText: text => { copied = text; return Promise.resolve(); } });

  for (const [diagram, expected] of [[d1, 'graph LR\nA-->B'], [d2, 'sequenceDiagram\nA->>B: hi']]) {
    const actions = diagram.parentNode.children[0];
    assert.equal(actions.className, 'diagram-actions');
    const [viewBtn, copyBtn, zoomBtn, panel, status] = actions.children;
    assert.deepEqual([viewBtn.textContent, copyBtn.textContent, zoomBtn.textContent], ['查看源码', '复制源码', '放大查看图表']);
    assert.equal(panel.textContent, expected);
    assert.equal(panel.hidden, true);
    viewBtn.click();
    assert.equal(panel.hidden, false);
    assert.equal(viewBtn.textContent, '隐藏源码');
    copyBtn.click();
    await flush();
    assert.equal(copied, expected);
    assert.equal(status.textContent, '已复制');
  }
  assert.equal(body.children.length, 0);
});

test('复制失败给出手动提示，点击图表放大而链接不触发', async () => {
  const svg = makeSvg();
  const diagram = makeDiagram('graph LR\nA-->B', svg);
  const { body } = setup([diagram], { writeText: () => Promise.reject(new Error('denied')) });
  const actions = diagram.parentNode.children[0];
  actions.children[1].click();
  await flush();
  assert.equal(actions.children[4].textContent, '复制失败，请手动选择源码');

  diagram.dispatch('click', { target: diagram });
  const dialog = body.children[0];
  assert.ok(dialog);
  assert.equal(dialog.className, 'diagram-dialog');
  assert.equal(dialog.children.length, 2);

  dialog.close();
  const link = element('a');
  svg.dispatchEvent = undefined;
  diagram.dispatch('click', { target: link });
  assert.equal(body.children.length, 0);
});

test('控制区在右上角、手势缩放围绕焦点、拖动平移、Esc 退出', () => {
  const svg = makeSvg();
  const diagram = makeDiagram('graph LR\nA-->B', svg);
  const { body } = setup([diagram], { writeText: () => Promise.resolve() });
  diagram.parentNode.children[0].children[2].click();
  const dialog = body.children[0];
  const [controls, viewport] = dialog.children;
  const clone = viewport.children[0];
  assert.equal(controls.className, 'diagram-controls');
  assert.equal(viewport.className, 'diagram-viewport');
  assert.equal(controls.children[3].textContent, '100%');
  assert.equal(clone.style.width, '500px');

  viewport.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100 });
  viewport.dispatch('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 300, clientY: 100 });
  viewport.dispatch('pointermove', { pointerId: 2, pointerType: 'touch', clientX: 500, clientY: 100 });
  assert.equal(controls.children[3].textContent, '200%');
  assert.equal(viewport.scrollLeft, 300);
  viewport.dispatch('pointerup', { pointerId: 1 });
  viewport.dispatch('pointerup', { pointerId: 2 });

  viewport.dispatch('pointerdown', { pointerId: 3, pointerType: 'touch', clientX: 200, clientY: 150 });
  viewport.dispatch('pointermove', { pointerId: 3, pointerType: 'touch', clientX: 150, clientY: 150 });
  assert.equal(viewport.scrollLeft, 350);
  viewport.dispatch('pointerup', { pointerId: 3 });

  controls.children[1].click();
  assert.equal(controls.children[3].textContent, '225%');
  controls.children[2].click();
  assert.equal(controls.children[3].textContent, '100%');
  assert.equal(viewport.scrollLeft, 0);
  assert.equal(viewport.scrollTop, 0);

  dialog.dispatch('keydown', { key: 'Escape' });
  assert.equal(dialog.open, false);
  assert.equal(dialog.removed, true);
  assert.equal(diagram.parentNode.children[0].children[2].focused, true);
});

test('样式把控制区放在图片上方右对齐且不遮挡图片，并禁用浏览器手势', () => {
  const css = fs.readFileSync('static/app.css', 'utf8');
  const dialogBlock = css.match(/\.diagram-dialog\s*\{([^}]*)\}/)[1];
  const controlsBlock = css.match(/\.diagram-controls\s*\{([^}]*)\}/)[1];
  const viewportBlock = css.match(/\.diagram-viewport\s*\{([^}]*)\}/)[1];
  assert.match(dialogBlock, /position:\s*relative/);
  assert.match(controlsBlock, /justify-content:\s*flex-end/);
  assert.match(controlsBlock, /margin-bottom:/);
  assert.match(viewportBlock, /touch-action:\s*none/);
});
