import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src-tauri/src/memory.js', import.meta.url), 'utf8');
const origin = 'https://wechat.tail.lixinrui000.cn';
const viewer = origin + '/desktop/demo/vnc/index.html?autoconnect=1';

function fixture(url = viewer) {
  const window = new EventTarget();
  window.top = window;
  const frame = { src: url, isConnected: true, hidden: false };
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    querySelector: selector => selector === 'iframe.iv-frame' ? frame : null,
  });
  const timers = new Map();
  let next = 0;
  vm.runInNewContext(source, {
    window, document, location: new URL(origin), CustomEvent, URL,
    setTimeout(fn, ms) { assert.equal(ms, 20_000); timers.set(++next, fn); return next; },
    clearTimeout(id) { timers.delete(id); },
  });
  return {
    window, document, frame, timers,
    visible(visible) {
      window.dispatchEvent(new CustomEvent('woc-native-visibility', { detail: { visible } }));
    },
    tick() {
      assert.equal(timers.size, 1);
      const [id, fn] = timers.entries().next().value;
      timers.delete(id);
      fn();
    },
  };
}

test('disabled, ordinary blur and quick hide/show leave the display connected', () => {
  const f = fixture();
  f.visible(false);
  assert.equal(f.timers.size, 0);
  f.window.__yunweiMemoryMode(true, true);
  f.window.dispatchEvent(new Event('blur'));
  assert.equal(f.timers.size, 0);
  f.visible(false);
  f.visible(false);
  assert.equal(f.timers.size, 1);
  f.visible(true);
  assert.equal(f.timers.size, 0);
  assert.equal(f.frame.src, viewer);
});

test('a current panel handles display pause and resume once, with no fallback navigation', () => {
  const f = fixture();
  const events = [];
  f.window.addEventListener('woc-display-suspended', event => {
    event.preventDefault();
    events.push(event.detail.suspended);
  });
  f.window.__yunweiMemoryMode(true, false);
  f.tick();
  f.visible(false);
  assert.equal(f.timers.size, 0);
  assert.equal(f.frame.src, viewer);
  assert.equal(f.window.__yunweiDisplaySuspended, true);
  f.visible(true);
  f.visible(true);
  assert.deepEqual(events, [true, false]);
});

test('minimize and native hide must both clear, or the user can switch off the mode', () => {
  const f = fixture();
  f.window.__yunweiMemoryMode(true, true);
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.tick();
  assert.equal(f.frame.src, 'about:blank');
  f.visible(false);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.frame.src, 'about:blank');
  f.window.__yunweiMemoryMode(false, false);
  assert.equal(f.frame.src, viewer);
});

test('native timeout handles delayed WebKit timers once and ignores a restored window', () => {
  const f = fixture();
  f.window.__yunweiMemoryMode(true, false);
  f.window.__yunweiSuspendNow();
  f.window.__yunweiSuspendNow();
  assert.equal(f.frame.src, 'about:blank');
  assert.equal(f.timers.size, 0);
  f.visible(true);
  f.window.__yunweiSuspendNow();
  assert.equal(f.frame.src, viewer);
  f.window.__yunweiMemoryMode(false, false);
  f.window.__yunweiSuspendNow();
  assert.equal(f.frame.src, viewer);
});

test('older panels park only their same-origin VNC document and never restore a displaced viewer', () => {
  for (const url of ['https://example.net/desktop/demo/vnc/index.html', origin + '/login', 'about:blank']) {
    const f = fixture(url);
    f.window.__yunweiMemoryMode(true, false);
    f.tick();
    assert.equal(f.frame.src, url);
  }
  for (const changes of [{ hidden: true }, { isConnected: false }, { src: origin + '/login' }]) {
    const f = fixture();
    f.window.__yunweiMemoryMode(true, false);
    f.tick();
    assert.equal(f.frame.src, 'about:blank');
    Object.assign(f.frame, changes);
    f.visible(true);
    assert.equal(f.frame.src, changes.src || 'about:blank');
  }
});

test('a foreground focus restores the frame after a missed native show event', () => {
  let focus;
  const window = new EventTarget();
  window.top = window;
  const add = window.addEventListener.bind(window);
  window.addEventListener = (type, listener) => {
    if (type === 'focus') focus = listener;
    else add(type, listener);
  };
  const frame = { src: viewer, isConnected: true, hidden: false };
  const document = Object.assign(new EventTarget(), {
    querySelector: () => frame, hidden: false, hasFocus: () => true,
  });
  vm.runInNewContext(source, { window, document, location: new URL(origin), CustomEvent, URL, setTimeout, clearTimeout });
  window.__yunweiMemoryMode(true, false);
  window.__yunweiSuspendNow();
  focus({ isTrusted: false });
  assert.equal(frame.src, 'about:blank');
  focus({ isTrusted: true });
  assert.equal(frame.src, viewer);
  assert.equal(window.__yunweiDisplaySuspended, false);
});

const recovery = readFileSync(new URL('../src-tauri/src/connection.js', import.meta.url), 'utf8');

function desktop() {
  const events = new Map();
  const observers = new Map();
  const timers = new Map();
  const stack = {};
  let serial = 0, navigations = 0, now = 0, banner;
  function fire(name, event = {}) { events.get(name)?.(event); }
  function addEventListener(name, callback) { events.set(name, callback); }
  function page(url, connected) {
    const classes = new Set(connected ? ['noVNC_connected'] : []);
    classes.contains = name => classes.has(name);
    return { URL: url, documentElement: { classList: classes } };
  }
  const frame = {
    parentElement: { append(el) { banner = el; } },
    contentDocument: page(viewer, false),
    get src() { return viewer; },
    set src(url) { assert.equal(url, viewer); navigations++; },
    matches: selector => selector === 'iframe.iv-frame',
  };
  const window = { addEventListener };
  window.top = window;
  const document = {
    addEventListener, hidden: false,
    querySelector: selector => selector === 'iframe.iv-frame' ? frame : stack,
    createElement() {
      return { style: {}, setAttribute() {}, remove() { banner = undefined; },
        append(label, button) { this.firstChild = label; this.button = button; } };
    },
  };
  class MutationObserver {
    constructor(fn) { this.fn = fn; }
    observe(el) { this.el = el; observers.set(el, this.fn); }
    disconnect() { observers.delete(this.el); }
  }
  vm.runInNewContext(recovery, {
    document, window, location: new URL(origin), navigator: { onLine: true }, URL,
    MutationObserver, performance: { now: () => now },
    setTimeout(fn, ms) { timers.set(++serial, { fn, ms }); return serial; },
    clearTimeout(id) { timers.delete(id); },
  });
  function load(connected, url = viewer) { frame.contentDocument = page(url, connected); fire('load', { target: frame }); }
  return { frame, document, fire, load, timers, get banner() { return banner; },
    get navigations() { return navigations; },
    click() {
      let blocked = false;
      fire('click', { target: { closest: () => true }, preventDefault() { blocked = true; }, stopImmediatePropagation() {} });
      return blocked;
    },
    connect() {
      const root = frame.contentDocument.documentElement;
      root.classList.add('noVNC_connected');
      observers.get(root)();
    },
    reject(text) {
      const node = { matches: () => true, textContent: text };
      observers.get(stack)([{ addedNodes: [node] }]);
      return node.hidden;
    },
    tick(ms) {
      assert.equal(timers.size, 1);
      const [id, timer] = timers.entries().next().value;
      assert.equal(timer.ms, ms);
      timers.delete(id);
      now += ms;
      timer.fn();
    },
  };
}

test('the loaded frame accepts clicks only after Kasm is connected', () => {
  const f = desktop();
  f.load(false);
  for (let i = 0; i < 5; i++) assert.equal(f.click(), true);
  assert.equal(f.timers.size, 1);
  f.connect();
  assert.equal(f.timers.size, 0);
  assert.equal(f.banner, undefined);
  assert.equal(f.click(), false);
  assert.equal(f.navigations, 0);
});

test('a viewer lost on the server gets one reconnect, not five stacked errors', () => {
  const f = desktop();
  f.load(true);
  assert.equal(f.reject('无权访问该实例'), undefined);
  assert.equal(f.timers.size, 0);
  for (let i = 0; i < 5; i++) assert.equal(f.reject('桌面还在连接，请稍后再试'), true);
  assert.equal(f.click(), true);
  f.tick(1500);
  assert.equal(f.navigations, 1);
  f.load(true);
  assert.equal(f.click(), false);
  assert.equal(f.timers.size, 0);
});

test('a stalled connection retries once then exposes a manual button and can recover', () => {
  const f = desktop();
  f.load(false);
  f.tick(12000);
  f.load(false);
  f.tick(15000);
  assert.equal(f.navigations, 1);
  assert.equal(f.timers.size, 0);
  assert.equal(f.banner.button.hidden, false);
  f.banner.button.onclick();
  assert.equal(f.navigations, 2);
  f.load(true);
  assert.equal(f.banner, undefined);
});

test('sleep, superseded frames and login redirects never open another socket', () => {
  const f = desktop();
  f.load(false, origin + '/desktop/demo/vnc/disconnected.html?timeout');
  f.fire('woc-native-visibility', { detail: { visible: false } });
  assert.equal(f.timers.size, 0);
  f.frame.hidden = true;
  f.fire('woc-native-visibility', { detail: { visible: true } });
  assert.equal(f.timers.size, 0);
  f.frame.hidden = false;
  f.load(false, origin + '/login');
  assert.equal(f.timers.size, 0);
  assert.equal(f.banner, undefined);
  assert.equal(f.navigations, 0);
});
