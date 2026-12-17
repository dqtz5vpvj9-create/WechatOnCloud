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
    window, document, location: new URL(origin), CustomEvent, URL, DOMException, performance,
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(root) { root.changed = this.fn; }
      disconnect() {}
    },
    setTimeout(fn, ms) { timers.set(++next, { fn, ms }); return next; },
    clearTimeout(id) { timers.delete(id); },
  });
  return {
    window, document, frame, timers,
    visible(visible) {
      window.dispatchEvent(new CustomEvent('woc-native-visibility', { detail: { visible } }));
    },
    tick(delay = 20_000) {
      assert.equal(timers.size, 1);
      const [id, { fn, ms }] = timers.entries().next().value;
      assert.equal(ms, delay);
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

test('WebKit visibility can resume a missed native show, and disabling always wakes', () => {
  const f = fixture();
  f.window.__yunweiMemoryMode(true, true);
  f.document.hidden = true;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.tick();
  assert.equal(f.frame.src, 'about:blank');
  f.visible(false);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.frame.src, viewer);
  f.visible(false);
  f.window.__yunweiSuspendNow();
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

test('Dock focus immediately restores the same viewer before visibilitychange and cancels stale suspension', () => {
  const f = fixture();
  const writes = [];
  let src = viewer;
  Object.defineProperty(f.frame, 'src', { get: () => src, set: v => { writes.push(v); src = v; } });
  f.document.hidden = true;
  f.window.__yunweiMemoryMode(true, false);
  f.tick();
  f.window.__yunweiWakeDisplay();
  assert.equal(src, viewer);
  f.document.hidden = false;
  f.document.dispatchEvent(new Event('visibilitychange'));
  f.visible(true);
  f.window.__yunweiSuspendNow();
  f.frame.contentDocument = { URL: viewer, documentElement: { classList: { contains: n => n === 'noVNC_connected' } } };
  f.tick(2500);
  assert.deepEqual(writes, ['about:blank', viewer]);
  assert.equal(f.timers.size, 0);
});

test('a missed iframe navigation retries with bounded backoff and never touches input', () => {
  const f = fixture();
  f.window.__yunweiMemoryMode(true, false);
  f.tick();
  f.frame.contentDocument = { URL: 'about:blank' };
  let writes = 0;
  Object.defineProperty(f.frame, 'src', { get: () => writes ? viewer : 'about:blank', set: v => {
    assert.equal(v, viewer);
    writes++;
  } });
  f.visible(true);
  for (const delay of [2500, 8000, 16000]) f.tick(delay);
  assert.equal(writes, 4);
  assert.equal(f.timers.size, 0);
  assert.equal(f.window.dispatchEvent(new Event('click', { cancelable: true })), true);
});

test('slow assets get a grace period and a viewer change cancels the retry', () => {
  const f = fixture();
  f.window.__yunweiMemoryMode(true, false);
  f.tick();
  f.visible(true);
  f.frame.contentDocument = { URL: viewer, documentElement: { classList: { contains: n => n === 'noVNC_loading' } } };
  f.tick(2500);
  f.frame.src = origin + '/login';
  f.tick(8000);
  assert.equal(f.frame.src, origin + '/login');
  assert.equal(f.timers.size, 0);
});

test('resume waits for the live Kasm viewer before automatic control and preserves other requests', async () => {
  const f = fixture();
  const sent = [];
  const original = f.window.fetch = async path => { sent.push(path); return path; };
  const events = new EventTarget();
  f.frame.addEventListener = events.addEventListener.bind(events);
  f.frame.removeEventListener = events.removeEventListener.bind(events);
  f.window.__yunweiMemoryMode(true, false);
  f.tick();
  f.visible(true);
  const control = '/api/instances/demo/control';
  const poll = f.window.fetch(control);
  const claim = f.window.fetch(control + '/take', { method: 'POST' });
  await f.window.fetch('/api/instances/other/control');
  await f.window.fetch('/api/instances/demo/control/events');
  assert.deepEqual(sent, ['/api/instances/other/control', '/api/instances/demo/control/events']);
  let connected = false;
  const root = { classList: { contains: name => connected && name === 'noVNC_connected' } };
  f.frame.contentDocument = { URL: viewer, documentElement: root };
  events.dispatchEvent(new Event('load'));
  await Promise.resolve();
  assert.equal(sent.length, 2);
  connected = true;
  root.changed();
  assert.equal(await poll, control);
  assert.equal(await claim, control + '/take');
  assert.deepEqual(sent.slice(2), [control, control + '/take']);
  assert.equal(f.window.fetch, original);
  f.tick(2500);
});
