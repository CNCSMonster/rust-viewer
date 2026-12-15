const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/app.js', 'utf8');
const code = source.slice(source.indexOf('  function setupDiagrams()'), source.indexOf('  function initializeArticle()'));

function element(tag) {
  return {
    tag, children: [], style: {}, attrs: {}, events: {}, clientWidth: 500,
    appendChild(child) { this.children.push(child); },
    setAttribute(key, value) { this.attrs[key] = value; },
    addEventListener(type, fn) { this.events[type] = fn; },
    click() { if (!this.disabled) this.events.click(); },
    showModal() { this.open = true; },
    close() { this.open = false; this.events.close && this.events.close(); },
    remove() { this.removed = true; },
    focus() { this.focused = true; },
    getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: 0 }; }
  };
}

function openDiagram(svg, viewportHeight = 1200) {
  svg.cloneNode = () => element('svg');
  const diagram = {
    textContent: 'graph LR\nA-->B',
    querySelector: () => svg,
    addEventListener() {},
    parentNode: { insertBefore: b => { diagram.actions = b; } }
  };
  const body = element('body');
  const document = { body, createElement(tag) {
    return Object.assign(element(tag), { clientHeight: viewportHeight });
  }, querySelectorAll: () => [diagram] };
  const context = { document, setTimeout: fn => fn(), clearTimeout() {}, navigator: { clipboard: { writeText: () => Promise.resolve() } }, retryDeferredUpdates() {} }; vm.createContext(context); vm.runInContext(code, context); context.setupDiagrams();
  const zoomButton = diagram.actions.children.find(child => child.textContent === '放大查看图表');
  diagram.button = zoomButton;
  zoomButton.click();
  return { dialog: body.children[0], diagram };
}

test('diagram controls resize SVG, clamp zoom, reset pan, and restore focus', () => {
  const svg = { viewBox: { baseVal: { width: 1200, height: 2400 } }, getBoundingClientRect: () => ({ width: 500, height: 4 }) };
  const { dialog, diagram } = openDiagram(svg);
  const [controls, viewport] = dialog.children;
  const [out, inside, reset, level, close] = controls.children, clone = viewport.children[0];
  assert.equal(level.textContent, '100%'); assert.equal(clone.style.width, '500px'); assert.equal(clone.style.height, '1000px');
  inside.click(); assert.equal(level.textContent, '125%'); assert.equal(clone.style.width, '625px'); assert.equal(clone.style.height, '1250px');
  for (let i = 0; i < 30; i++) inside.click();
  assert.equal(level.textContent, '400%'); assert.equal(inside.disabled, true);
  for (let i = 0; i < 30; i++) out.click();
  assert.equal(level.textContent, '25%'); assert.equal(out.disabled, true);
  viewport.scrollTop = viewport.scrollLeft = 100; reset.click();
  assert.equal(level.textContent, '100%'); assert.equal(viewport.scrollTop, 0); assert.equal(viewport.scrollLeft, 0);
  assert.equal(viewport.tabIndex, 0); assert.equal(viewport.attrs.role, 'region');
  close.click(); assert.equal(dialog.removed, true); assert.equal(diagram.button.focused, true);
});

test('uses intrinsic dimensions without a valid viewBox', () => {
  const svg = {
    viewBox: { baseVal: { width: 0, height: 0 } },
    width: { baseVal: { unitType: 1, value: 200 } },
    height: { baseVal: { unitType: 1, value: 400 } },
    getBoundingClientRect: () => ({ width: 500, height: 4 })
  };
  const { dialog } = openDiagram(svg);
  const clone = dialog.children[1].children[0];
  assert.equal(clone.style.width, '200px');
  assert.equal(clone.style.height, '400px');
});

test('fits a tall diagram on opening and again after zooming', () => {
  const svg = { viewBox: { baseVal: { width: 1200, height: 2400 } }, getBoundingClientRect: () => ({ width: 500, height: 4 }) };
  const { dialog } = openDiagram(svg, 300);
  const [controls, viewport] = dialog.children;
  const clone = viewport.children[0];
  assert.equal(clone.style.height, '300px');
  controls.children[1].click();
  assert.equal(clone.style.height, '375px');
  controls.children[2].click();
  assert.equal(clone.style.height, '300px');
});
