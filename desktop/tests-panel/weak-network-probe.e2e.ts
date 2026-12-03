import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { readFileSync } from 'node:fs';
import ts from '../../panel/web/node_modules/typescript/lib/typescript.js';

const source = readFileSync(new URL('../../panel/web/src/displayQuality.tsx', import.meta.url), 'utf8');
const renderingCode = ts.transpileModule(source.slice(source.indexOf('export function connectDisplayQuality')).replace('export function', 'function'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test('slow panel responses reduce desktop frame rate without reloading the iframe', { timeout: 45_000 }, async ({ app, browser }) => {
  const id = 'weaknet-test';
  await browser.route('**/registerSW.js', route => route.fulfill({ body: '' }));
  await browser.route('**/api/**', async route => {
    const path = new URL(route.request.url).pathname;
    let value: any = { ok: true, free: true, mine: true, dark: false };
    if (path === '/api/auth/me') value = { user: { id: 'test', username: 'test', role: 'admin' } };
    if (path === '/api/instances') value = { instances: [{ id, name: '微信', appType: 'wechat', runtime: 'running', wechat: { phase: 'done', installed: true } }] };
    if (path === '/api/desktop-quality') { await new Promise(resolve => setTimeout(resolve, 1400)); value = { quality: 'hd', phase: 'ready' }; }
    await route.fulfill({ json: value });
  });
  await browser.route('**/desktop/**', route => route.fulfill({ contentType: 'text/html', body: '<html class="noVNC_connected"><body><div id="noVNC_container" style="position:fixed;inset:0"></div><script>window.qualityMessages=[];addEventListener("message",e=>qualityMessages.push(e.data));</script></body></html>' }));
  await app.open(`/i/${id}`);
  await expect.poll(() => browser.evaluate(() => {
    const win = document.querySelector('iframe')?.contentWindow as any;
    return win?.qualityMessages?.some((v: any) => v.action === 'setvideoquality' && v.frameRate === 60) || false;
  }), { timeout: 10000 }).toBe(true);
  await browser.evaluate(() => { (window as any).originalFrame = document.querySelector('iframe'); });
  await expect.poll(() => browser.evaluate(() => {
    const win = document.querySelector('iframe')?.contentWindow as any;
    return win?.qualityMessages?.some((v: any) => v.action === 'setvideoquality' && v.frameRate === 10) || false;
  }), { timeout: 20000 }).toBe(true);
  expect(await browser.evaluate(() => document.querySelector('iframe') === (window as any).originalFrame)).toBe(true);
});

test('Kasm can change frame rate without changing remote resolution or reconnecting', { timeout: 90_000 }, async ({ browser }) => {
  test.skip(process.env.WOC_WEAKNET_LIVE !== '1', 'requires an isolated KasmVNC test container on port 19456');
  await browser.route('**/weak-network-wrapper', route => route.fulfill({ contentType: 'text/html', body: '<html><body style="margin:0"><iframe style="border:0;width:1280px;height:720px" src="/index.html?autoconnect=1&resize=remote&path=websockify&enable_webrtc=false"></iframe></body></html>' }));
  await browser.goto('http://127.0.0.1:19456/weak-network-wrapper', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await expect.poll(() => browser.evaluate(() => document.querySelector('iframe')?.contentDocument?.documentElement.classList.contains('noVNC_connected')), { timeout: 45000 }).toBe(true);
  const initial = await browser.evaluate(() => {
    const win = document.querySelector('iframe')!.contentWindow!;
    const canvas = win.document.querySelector('#noVNC_container canvas') as HTMLCanvasElement;
    (win as any).weakProbeCanvas = canvas;
    win.postMessage({ action: 'setvideoquality', value: 3, frameRate: 10 }, win.location.origin);
    return { width: canvas.width, height: canvas.height };
  });
  await expect.poll(() => browser.evaluate(() => (document.querySelector('iframe')!.contentDocument!.getElementById('noVNC_setting_framerate_image_mode') as HTMLInputElement).value)).toBe('10');
  expect(await browser.evaluate(() => {
    const win = document.querySelector('iframe')!.contentWindow!;
    const canvas = win.document.querySelector('#noVNC_container canvas') as HTMLCanvasElement;
    return { connected: win.document.documentElement.classList.contains('noVNC_connected'), sameCanvas: canvas === (win as any).weakProbeCanvas, width: canvas.width, height: canvas.height };
  })).toEqual({ connected: true, sameCanvas: true, ...initial });
  await browser.evaluate((code: string) => {
    const win = document.querySelector('iframe')!.contentWindow!;
    (window as any).stopQuality = new Function(`${code};return connectDisplayQuality`)()(win, 'standard', false);
  }, renderingCode);
  await expect.poll(() => browser.evaluate(() => (document.querySelector('iframe')!.contentDocument!.getElementById('noVNC_setting_framerate_image_mode') as HTMLInputElement).value)).toBe('24');
  expect(await browser.evaluate(() => {
    const win = document.querySelector('iframe')!.contentWindow!;
    const canvas = win.document.querySelector('#noVNC_container canvas') as HTMLCanvasElement;
    return { connected: win.document.documentElement.classList.contains('noVNC_connected'), sameCanvas: canvas === (win as any).weakProbeCanvas, width: canvas.width, height: canvas.height };
  })).toEqual({ connected: true, sameCanvas: true, ...initial });
  await browser.evaluate(() => {
    const doc = document.querySelector('iframe')!.contentDocument!;
    const stats = doc.getElementById('noVNC_setting_enable_perf_stats') as HTMLInputElement;
    if (!stats.checked) stats.click();
  });
  await expect.poll(() => browser.evaluate(() => document.querySelector('iframe')!.contentDocument!.getElementById('noVNC_connection_stats')?.textContent || ''), { timeout: 25000 }).toContain('Network:');
});
