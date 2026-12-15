'use strict';
// 整文件 harness：把完整 static/app.js IIFE 跑在 vm 里，配一个足够完整的
// DOM shim，vm.Script 的 filename 指向 static/app.js 真实路径，使 node 内置
// --experimental-test-coverage 自然归属整文件（分母 = 磁盘上 app.js 全部物理行）。
// 仅用 node 内置能力，零新依赖。现有切片测试不受影响。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_PATH = path.resolve('static/app.js');
const APP_SOURCE = fs.readFileSync(APP_PATH, 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

// ---------------- 迷你 DOM ----------------
const VOID = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);
const camelToKebab = s => s.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
const kebabToCamel = s => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const decodeEntities = s => String(s).replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp:'&', lt:'<', gt:'>', quot:'"', '#39':"'" }[e]));
const encodeText = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const encodeAttr = s => encodeText(s).replace(/"/g,'&quot;');

class TextNode {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); this.parentNode = null; }
  get isConnected() { let n = this.parentNode; while (n) { if (n.nodeType === 9) return true; n = n.parentNode; } return false; }
  cloneNode() { return new TextNode(this.textContent); }
  serialize() { return encodeText(this.textContent); }
}

class ClassList {
  constructor(el) { this.el = el; }
  _set() { return new Set((this.el.getAttribute('class') || '').split(/\s+/).filter(Boolean)); }
  _write(set) { this.el.setAttribute('class', Array.from(set).join(' ')); }
  contains(c) { return this._set().has(c); }
  add(...cs) { const s = this._set(); cs.forEach(c => s.add(c)); this._write(s); }
  remove(...cs) { const s = this._set(); cs.forEach(c => s.delete(c)); this._write(s); }
  toggle(c, force) { const s = this._set(); const want = force === undefined ? !s.has(c) : !!force; want ? s.add(c) : s.delete(c); this._write(s); return want; }
}

class Element {
  constructor(tag, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = ownerDocument || null;
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.classList = new ClassList(this);
    this.scrollTop = 0; this.scrollLeft = 0; this.clientWidth = 0; this.clientHeight = 0;
    this.dataset = new Proxy({}, {
      get: (_, k) => { if (typeof k !== 'string') return undefined; const v = this.getAttribute('data-' + camelToKebab(k)); return v === null ? undefined : v; },
      set: (_, k, v) => { this.setAttribute('data-' + camelToKebab(k), String(v)); return true; },
      has: (_, k) => this.hasAttribute('data-' + camelToKebab(k)),
      deleteProperty: (_, k) => { this.attributes.delete('data-' + camelToKebab(k)); return true; },
      ownKeys: () => Array.from(this.attributes.keys()).filter(k => k.startsWith('data-')).map(k => kebabToCamel(k.slice(5))),
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    });
  }
  // 属性为唯一事实源；便捷属性读写 attributes。
  setAttribute(n, v) { this.attributes.set(String(n).toLowerCase(), String(v)); }
  getAttribute(n) { const v = this.attributes.get(String(n).toLowerCase()); return v === undefined ? null : v; }
  hasAttribute(n) { return this.attributes.has(String(n).toLowerCase()); }
  removeAttribute(n) { this.attributes.delete(String(n).toLowerCase()); }
  get id() { return this.getAttribute('id') || ''; }
  set id(v) { this.setAttribute('id', v); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get href() { return this.getAttribute('href') || ''; }
  set href(v) { this.setAttribute('href', v); }
  get src() { return this.getAttribute('src') || ''; }
  set src(v) { this.setAttribute('src', v); if (this.tagName === 'IMG' && this._autoLoad) this._autoLoad(v); }
  get type() { return this.getAttribute('type') || ''; }
  set type(v) { this.setAttribute('type', v); }
  get nonce() { return this.getAttribute('nonce') || ''; }
  set nonce(v) { this.setAttribute('nonce', v); }
  get value() { return this._value !== undefined ? this._value : (this.getAttribute('value') || ''); }
  set value(v) { this._value = String(v); }
  get tabIndex() { return this.hasAttribute('tabindex') ? Number(this.getAttribute('tabindex')) : 0; }
  set tabIndex(v) { this.setAttribute('tabindex', String(v)); }
  _bool(n) { return this.hasAttribute(n); }
  _setBool(n, v) { v ? this.setAttribute(n, '') : this.removeAttribute(n); }
  get hidden() { return this._bool('hidden'); } set hidden(v) { this._setBool('hidden', v); }
  get open() { return this._bool('open'); } set open(v) { this._setBool('open', v); }
  get checked() { return this._bool('checked'); } set checked(v) { this._setBool('checked', v); }
  get disabled() { return this._bool('disabled'); } set disabled(v) { this._setBool('disabled', v); }
  get async() { return this._bool('async'); } set async(v) { this._setBool('async', v); }
  get autofocus() { return this._bool('autofocus'); } set autofocus(v) { this._setBool('autofocus', v); }
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  get isConnected() { let n = this; while (n) { if (n.nodeType === 9) return true; n = n.parentNode; } return false; }
  get textContent() { return this.childNodes.map(n => n.nodeType === 3 ? n.textContent : n.textContent).join(''); }
  set textContent(v) { this.childNodes.forEach(n => n.parentNode = null); this.childNodes = []; if (v !== '' && v != null) this.appendChild(new TextNode(v)); }
  get innerHTML() { return this.childNodes.map(n => n.serialize()).join(''); }
  set innerHTML(html) { this.childNodes.forEach(n => n.parentNode = null); this.childNodes = []; parseInto(this, String(html)); }
  appendChild(node) { if (node.parentNode) node.parentNode.removeChild(node); node.parentNode = this; this.childNodes.push(node); return node; }
  removeChild(node) { const i = this.childNodes.indexOf(node); if (i >= 0) { this.childNodes.splice(i, 1); node.parentNode = null; } return node; }
  insertBefore(node, ref) { if (node.parentNode) node.parentNode.removeChild(node); node.parentNode = this; const i = ref ? this.childNodes.indexOf(ref) : -1; i < 0 ? this.childNodes.push(node) : this.childNodes.splice(i, 0, node); return node; }
  replaceChildren(...nodes) { this.childNodes.forEach(n => n.parentNode = null); this.childNodes = []; nodes.forEach(n => this.appendChild(n)); }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(other) { let n = other; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  cloneNode(deep) { const c = new Element(this.tagName, this.ownerDocument); this.attributes.forEach((v, k) => c.attributes.set(k, v)); c.style = { ...this.style }; c._value = this._value; if (deep) this.childNodes.forEach(n => c.appendChild(n.cloneNode(true))); return c; }
  getBoundingClientRect() { return { width: this._rectWidth || 0, height: this._rectHeight || 0, top: 0, left: 0 }; }
  addEventListener(type, fn, opts) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push({ fn, once: !!(opts && opts.once) }); }
  removeEventListener(type, fn) { const l = this.listeners.get(type); if (l) this.listeners.set(type, l.filter(x => x.fn !== fn)); }
  dispatchEvent(ev) { ev.target = ev.target || this; const l = (this.listeners.get(ev.type) || []).slice(); for (const { fn, once } of l) { if (once) this.removeEventListener(ev.type, fn); fn.call(this, ev); } return true; }
  click() { this.dispatchEvent(makeEvent('click', { target: this })); }
  focus() { const doc = this.ownerDocument || findDocument(this); if (doc) doc.activeElement = this; this.dispatchEvent(makeEvent('focus', { target: this })); }
  blur() { this.dispatchEvent(makeEvent('blur', { target: this })); }
  closest(sel) { let n = this; while (n && n.nodeType === 1) { if (matchesCompound(n, parseSelector(sel)[0][0])) return n; n = n.parentNode; } return null; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) { const groups = parseSelector(sel); const out = []; for (const el of descendants(this)) { if (groups.some(g => matchGroup(el, g))) out.push(el); } return out; }
  showModal() {
    this.setAttribute('open', '');
    const viewport = this.querySelector('.diagram-viewport');
    if (viewport) { viewport.clientWidth = 500; viewport.clientHeight = 400; }
  }
  close() { this.removeAttribute('open'); this.dispatchEvent(makeEvent('close', { target: this })); }
  serialize() {
    const tag = this.tagName.toLowerCase();
    let attrs = '';
    this.attributes.forEach((v, k) => { attrs += ' ' + k + '="' + encodeAttr(v) + '"'; });
    if (this.style && this.style.cssText) attrs += ' style="' + encodeAttr(this.style.cssText) + '"';
    if (VOID.has(tag)) return '<' + tag + attrs + '>';
    return '<' + tag + attrs + '>' + this.childNodes.map(n => n.serialize()).join('') + '</' + tag + '>';
  }
}

function findDocument(node) { let n = node; while (n) { if (n.nodeType === 9) return n; n = n.parentNode; } return null; }
function makeEvent(type, props = {}) { return Object.assign({ type, target: null, preventDefault() {}, stopPropagation() {} }, props); }
function descendants(el) { const out = []; (function walk(n) { for (const c of n.childNodes) { if (c.nodeType === 1) { out.push(c); walk(c); } } })(el); return out; }

// 选择器：逗号分组 + 后代组合 + 复合（tag / #id / .class / [attr] / [attr=val]）。
function parseSelector(sel) {
  return String(sel).split(',').map(part => part.trim().split(/\s+/).map(parseCompound));
}
function parseCompound(token) {
  const specs = [];
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=["']?([^\]"']*)["']?)?\]/g;
  let m;
  while ((m = re.exec(token))) {
    if (m[1]) specs.push({ kind: 'tag', value: m[1].toUpperCase() });
    else if (m[2]) specs.push({ kind: 'id', value: m[2] });
    else if (m[3]) specs.push({ kind: 'class', value: m[3] });
    else if (m[4]) specs.push({ kind: 'attr', name: m[4], value: m[5] });
  }
  return specs;
}
function matchesCompound(el, specs) {
  return specs.every(s => {
    if (s.kind === 'tag') return el.tagName === s.value || s.value === '*';
    if (s.kind === 'id') return el.id === s.value;
    if (s.kind === 'class') return el.classList.contains(s.value);
    if (s.kind === 'attr') return s.value === undefined ? el.hasAttribute(s.name) : el.getAttribute(s.name) === s.value;
    return false;
  });
}
function matchGroup(el, compounds) {
  if (!matchesCompound(el, compounds[compounds.length - 1])) return false;
  let need = compounds.length - 2;
  let ancestor = el.parentNode;
  while (need >= 0 && ancestor && ancestor.nodeType === 1) {
    if (matchesCompound(ancestor, compounds[need])) need--;
    ancestor = ancestor.parentNode;
  }
  return need < 0;
}

// HTML 解析（足够覆盖 app.js 生成与消费的标记）。
function parseInto(parent, html) {
  const stack = [parent];
  const re = /<!--[\s\S]*?-->|<\/\s*([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s/>"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1];
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) { for (let i = stack.length - 1; i > 0; i--) { if (stack[i].tagName === m[1].toUpperCase()) { stack.length = i; break; } } continue; }
    if (m[2]) {
      const el = new Element(m[2], parent.ownerDocument);
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let a;
      while ((a = attrRe.exec(m[3] || ''))) {
        const name = a[1].toLowerCase();
        const val = a[2] !== undefined ? a[2] : a[3] !== undefined ? a[3] : a[4] !== undefined ? a[4] : '';
        el.setAttribute(name, decodeEntities(val));
      }
      top.appendChild(el);
      if (!VOID.has(el.tagName.toLowerCase()) && !m[4]) stack.push(el);
      continue;
    }
    if (m[5]) { const text = decodeEntities(m[5]); if (text) top.appendChild(new TextNode(text)); }
  }
}

class Document {
  constructor() {
    this.nodeType = 9;
    this._root = new Element('#root', this);
    this._root.parentNode = this; // 使页面元素的 isConnected 能走到 Document 节点
    this.documentElement = null; this.body = null; this.head = null;
    this.activeElement = null; this.hidden = false; this.currentScript = null;
    this.baseURI = 'http://localhost/';
    this.listeners = new Map();
  }
  createElement(tag) { return new Element(tag, this); }
  createTextNode(t) { return new TextNode(t); }
  getElementById(id) { return descendants(this._root).find(e => e.id === id) || null; }
  querySelector(sel) { return this._root.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) { return this._root.querySelectorAll(sel); }
  addEventListener(type, fn, opts) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push({ fn, once: !!(opts && opts.once) }); }
  removeEventListener(type, fn) { const l = this.listeners.get(type); if (l) this.listeners.set(type, l.filter(x => x.fn !== fn)); }
  dispatchEvent(ev) { ev.target = ev.target || this; const l = (this.listeners.get(ev.type) || []).slice(); for (const { fn, once } of l) { if (once) this.removeEventListener(ev.type, fn); fn.call(this, ev); } return true; }
}

class DOMParser {
  parseFromString(html) { const doc = new Document(); parseInto(doc._root, String(html)); return doc; }
}

// ---------------- 假时钟 ----------------
function makeClock() {
  let now = 0, nextId = 1; const timers = new Map();
  const setTimeout = (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + (ms || 0), interval: 0 }); return id; };
  const setInterval = (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + (ms || 0), interval: ms || 0 }); return id; };
  const clear = id => timers.delete(id);
  function tick(ms = 0) {
    const target = now + ms; let guard = 0;
    while (guard++ < 100000) {
      let due = null;
      for (const [id, t] of timers) if (t.at <= target && (due === null || t.at < due.t.at || (t.at === due.t.at && id < due.id))) due = { id, t };
      if (!due) break;
      now = due.t.at;
      if (due.t.interval) due.t.at = now + due.t.interval; else timers.delete(due.id);
      due.t.fn();
    }
    now = target;
  }
  return { setTimeout, setInterval, clearTimeout: clear, clearInterval: clear, tick, get now() { return now; }, pending: () => timers.size };
}

// ---------------- 默认页面外壳 ----------------
function defaultShell(contentHtml) {
  return [
    '<button id="leftBtn" aria-expanded="true">目录</button>',
    '<button id="focusBtn" aria-pressed="false">纯阅读</button>',
    '<button id="rightBtn" aria-expanded="false">大纲</button>',
    '<button id="themeBtn">主题</button>',
    '<button id="exitFocus">退出纯阅读</button>',
    '<aside id="sidebar"><div id="sidebarTree"></div>',
    '<input type="checkbox" id="showVerify"><span id="verifyStatus"></span></aside>',
    '<button id="rightBtn" aria-expanded="false">大纲</button>',
    '<nav id="outline" hidden></nav>',
    '<main class="content">' + (contentHtml || '<p>正文</p>') + '</main>',
    '<button id="searchBtn">搜索</button>',
    '<dialog id="searchModal" class="modal"><input id="searchInput"><button id="searchClose">关闭</button>',
    '<div id="searchResults"></div><div id="searchStatus"></div></dialog>',
  ].join('');
}

// ---------------- harness ----------------
function createHarness(opts = {}) {
  const store = new Map(Object.entries(opts.storage || {}));
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const clock = makeClock();
  const doc = new Document();
  doc.documentElement = doc.createElement('html');
  doc._root.appendChild(doc.documentElement);
  doc.head = doc.createElement('head');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  if (opts.bodyDataset) for (const [k, v] of Object.entries(opts.bodyDataset)) doc.body.dataset[k] = v;
  doc.body.innerHTML = opts.html !== undefined ? opts.html : defaultShell(opts.content);
  doc.currentScript = opts.currentScript === undefined ? { nonce: 'nonce-test' } : opts.currentScript;

  const fetchCalls = [];
  const routes = opts.routes || (() => Promise.resolve({ ok: true, json: async () => ({}), text: async () => '' }));
  const fetch = (url, options) => { fetchCalls.push({ url, options }); return Promise.resolve(routes(url, options, fetchCalls.length)); };

  const selection = opts.selection || { isCollapsed: true, rangeCount: 0, getRangeAt: () => ({ intersectsNode: () => false }) };
  const winListeners = new Map();
  const navigator = { clipboard: opts.clipboard === undefined ? { writeText: () => Promise.resolve() } : opts.clipboard, userActivation: opts.userActivation === undefined ? { isActive: true } : opts.userActivation };

  const context = {
    document: doc, localStorage, fetch, navigator,
    location: Object.assign({ pathname: '/note', search: '?id=cat%2Fpage', origin: 'http://localhost', href: 'http://localhost/note', reload() { context.__reloads++; } }, opts.location),
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    AbortController, Promise, URL, URLSearchParams, DOMParser,
    Event: class Event { constructor(type, o = {}) { this.type = type; this.isComposing = !!o.isComposing; this.bubbles = !!o.bubbles; } },
    Image: class Image extends Element { constructor() { super('img', doc); this._autoLoad = () => { clock.setTimeout(() => { if (this.onload) this.onload(); }, 0); }; } },
    console: opts.console || console,
    matchMedia: opts.matchMedia === false ? undefined : (q => ({ matches: !!opts.prefersDark, media: q })),
    getSelection: () => selection,
    addEventListener: (t, f) => { if (!winListeners.has(t)) winListeners.set(t, []); winListeners.get(t).push(f); },
    removeEventListener: (t, f) => { const l = winListeners.get(t); if (l) winListeners.set(t, l.filter(x => x !== f)); },
    dispatchEvent: ev => { (winListeners.get(ev.type) || []).slice().forEach(f => f(ev)); return true; },
    __reloads: 0,
  };
  Object.assign(context, opts.windowGlobals || {});
  context.window = context;
  vm.createContext(context);
  const script = new vm.Script(APP_SOURCE, { filename: APP_PATH });
  script.runInContext(context);

  return {
    context, document: doc, window: context, clock, localStorage: store, fetchCalls,
    flush, tick: ms => clock.tick(ms),
    id: id => doc.getElementById(id),
    fire: (el, type, props) => el.dispatchEvent(makeEvent(type, Object.assign({ target: el }, props))),
    docEvent: (type, props) => doc.dispatchEvent(makeEvent(type, props)),
    winEvent: (type, props) => context.dispatchEvent(makeEvent(type, props)),
    routes,
  };
}

module.exports = { createHarness, defaultShell, flush, makeClock, APP_PATH };
