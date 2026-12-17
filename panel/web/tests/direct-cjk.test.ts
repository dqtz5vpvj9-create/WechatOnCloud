import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/pages/Desktop.tsx', import.meta.url), 'utf8');
const start = source.indexOf('function installSeamlessIme(');
assert.ok(start >= 0);
const ime = ts.transpile(source.slice(start, source.indexOf('\n}\n', start) + 2), { target: ts.ScriptTarget.ES2020 });
const webkit = readFileSync(new URL('../public/webkit-input.js', import.meta.url), 'utf8');

function setup(mode = 'seamless', install = true) {
  const listeners = new Map();
  const target = () => ({
    addEventListener(name, fn) { listeners.set(name, [...(listeners.get(name) || []), fn]); },
    removeEventListener(name, fn) { listeners.set(name, listeners.get(name).filter(f => f !== fn)); },
  });
  const input = { value: '', dispatchEvent: event => !fire(event.type, event).defaultPrevented };
  const document = { ...target(), getElementById: id => id === 'noVNC_keyboardinput' ? input : null };
  const window = {
    ...target(), document, setTimeout, clearTimeout, HTMLCanvasElement: class {},
    location: { pathname: '/desktop/fixture/vnc/index.html' },
    localStorage: { getItem: () => mode },
    navigator: { platform: 'MacIntel', userAgent: 'AppleWebKit' },
    InputEvent: class { constructor(type, data) { Object.assign(this, { type }, data); } },
  };
  window.parent = window;
  const calls: string[] = [];
  const forwarded: string[] = [];
  const context = { window, document, navigator: window.navigator };
  if (install) runInNewContext(webkit, context);
  runInNewContext(ime + '\ninstallSeamlessIme', context)(window, document, 'fixture', () => {}, assert.fail);
  const held = new Map();
  function fire(type, data = {}) {
    const event = {
      type, target: input, cancelable: true, code: 'Unidentified', ...data,
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    for (const fn of listeners.get(type) ?? []) {
      fn(event);
      if (event.stopped) return event;
    }
    if (type === 'keydown') {
      if (!held.has(event.code)) held.set(event.code, event.key);
      forwarded.push(held.get(event.code));
    } else if (type === 'keyup') held.delete(event.code);
    return event;
  }
  context.api = {
    typeInInstance: async (_, data) => calls.push(data),
    keyInInstance: async (_, key) => calls.push(key),
  };
  return { fire, forwarded, calls, key: (key, props = {}) => fire('keydown', { key, ...props }) };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('reproduce shared code reuse, then preserve 33 overlapping bursts with omitted releases', async () => {
  const raw = setup('seamless', false);
  raw.key('甲'); raw.key('乙');
  assert.deepEqual(raw.forwarded, ['甲', '甲']);
  const { key, fire, forwarded, calls } = setup();
  for (let i = 0; i < 33; i++) {
    for (const char of '甲乙丙丁') assert.equal(key(char).defaultPrevented, true);
    if (i % 2 === 0) fire('keyup', { key: '甲' });
  }
  await settle();
  assert.deepEqual(calls, ['甲乙丙丁'.repeat(33)]);
  assert.deepEqual(forwarded, []);
});

test('flush before editing, IME selection and digits, retain Unicode and repeats', async () => {
  const { key, fire, calls, forwarded } = setup();
  key('甲'); key('𠀀'); key('，'); key('乙', { repeat: true }); key('Backspace');
  key('丙'); fire('compositionstart');
  key('丁'); key('2', { keyCode: 229 });
  fire('compositionend', { data: '你好' });
  key('。'); fire('beforeinput', { inputType: 'insertText', data: '4' });
  key('Enter');
  await settle();
  assert.deepEqual(calls, ['甲𠀀，乙', 'BackSpace', '丙', '你好', '。', '4', 'Return']);
  assert.deepEqual(forwarded, []);
});

test('shortcuts, physical keys and forward mode remain available', async () => {
  const { key, calls, forwarded } = setup();
  key('甲', { metaKey: true, code: 'KeyA' });
  key('乙', { altKey: true, code: 'KeyB' });
  key('a'); key('a', { repeat: true });
  assert.deepEqual(forwarded, ['甲', '乙', 'a', 'a']);
  const other = setup('forward');
  other.key('丁');
  assert.deepEqual(other.forwarded, ['丁']);
  await settle();
  assert.deepEqual([...calls, ...other.calls], []);
});

test('500 character cap never splits a surrogate pair', async () => {
  const { key, calls } = setup();
  for (let i = 0; i < 499; i++) key('甲');
  key('𠀀');
  await settle();
  assert.deepEqual(calls, ['甲'.repeat(499), '𠀀']);
});
