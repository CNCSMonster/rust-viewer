const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('static/app.js', 'utf8');
const start = '  // ---------- 文档信息（frontmatter 元数据） ----------';
const end = '  // ---------- 侧边栏 ----------';
assert.ok(source.includes(start) && source.includes(end), 'metadata section markers moved');
const code = source.slice(source.indexOf(start), source.indexOf(end));

function harness(saved) {
  let stored = saved === undefined ? null : saved;
  const boxes = [];
  const document = {
    querySelectorAll(selector) {
      assert.equal(selector, '.content details.note-meta');
      return boxes;
    },
  };
  const localStorage = {
    getItem: key => (key === 'rv-show-meta' ? stored : null),
    setItem: (key, value) => { if (key === 'rv-show-meta') stored = value; },
  };
  const context = { document, localStorage };
  vm.createContext(context);
  vm.runInContext(code, context);
  return {
    setupMetadata: () => context.setupMetadata(),
    boxes,
    stored: () => stored,
    addBox() {
      const summary = {
        addEventListener(type, callback) { if (type === 'click') this.onclick = callback; },
      };
      const box = {
        dataset: {},
        open: true,
        listeners: 0,
        querySelector(selector) { return selector === 'summary' ? summary : null; },
        addEventListener(type, callback) { if (type === 'toggle') { this.listeners += 1; this.callback = callback; } },
        // A browser click on the summary is what makes a toggle user-initiated.
        click() { summary.onclick(); },
        // Programmatic open changes (including the parse-time one) fire toggle too.
        toggle(open) { this.open = open; this.callback(); },
      };
      boxes.push(box);
      return box;
    },
  };
}

test('metadata is open by default and respects a stored preference', () => {
  const fresh = harness();
  const box = fresh.addBox();
  fresh.setupMetadata();
  assert.equal(box.open, true, 'metadata must be visible before the reader turns it off');
  assert.equal(fresh.stored(), null, 'default must not write a preference');
  // The browser queues a toggle for the parsed open attribute; it is not a user choice.
  box.toggle(true);
  assert.equal(fresh.stored(), null, 'a parse-time toggle must not be mistaken for a preference');

  const off = harness('0');
  const hidden = off.addBox();
  off.setupMetadata();
  assert.equal(hidden.open, false, 'a stored off preference must collapse the section');
});

test('collapsing the section persists and toggling back reopens it', () => {
  const h = harness();
  const box = h.addBox();
  h.setupMetadata();
  box.toggle(false);
  assert.equal(h.stored(), null, 'a programmatic toggle is not a preference');
  box.click();
  box.toggle(false);
  assert.equal(h.stored(), '0');
  box.click();
  box.toggle(true);
  assert.equal(h.stored(), '1');
});

test('rebinding after a live refresh keeps one listener per node', () => {
  const h = harness('0');
  const box = h.addBox();
  h.setupMetadata();
  h.setupMetadata();
  assert.equal(box.listeners, 1, 'a replaced article must not stack listeners on the same node');
  assert.equal(box.open, false);
  const next = h.addBox();
  h.setupMetadata();
  assert.equal(next.open, false, 'a fresh node must pick up the stored preference');
  assert.equal(next.listeners, 1);
});
