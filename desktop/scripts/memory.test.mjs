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
