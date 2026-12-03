import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('file screen has its own connection and does not take over WeChat', async ({ app, browser }) => {
  const id = 'ad22dcbaa6';
  const screens: string[] = [];
  await browser.route('**/registerSW.js', route => route.fulfill({ body: '' }));
  await browser.route('**/api/**', route => {
    const url = new URL(route.request.url);
    if (url.pathname.endsWith('/control')) screens.push(route.request.headers['x-woc-screen'] || '');
    return route.fulfill({ json: url.pathname === '/api/auth/me' ? { user: { id: 'test', role: 'admin' } }
      : url.pathname === '/api/instances' ? { instances: [{ id, name: '微信', runtime: 'running', appType: 'wechat', wechat: { installed: true, phase: 'done' } }] }
      : { ok: true, free: true, mine: true, quality: 'standard', phase: 'ready' } });
  });
  await browser.route('**/desktop/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="noVNC_container"><canvas></canvas></div>' }));
  await app.open(`/i/${id}?screen=files`);
  await expect.poll(() => browser.locator('.ws-title').textContent()).toBe('文件管理器');
  await expect.poll(() => browser.locator('a[aria-label="打开文件管理器"]').getAttribute('aria-current')).toBe('page');
  await expect.poll(() => browser.locator('iframe').getAttribute('src')).toContain(`/desktop/${id}/files/vnc/index.html`);
  await expect.poll(() => screens.includes('files')).toBe(true);
  expect(await browser.locator('button[title="重启实例（修复卡死/最小化丢失）"]').count()).toBe(0);
  expect(await browser.locator('a[aria-label="打开 WeFlow"]').getAttribute('href')).toBe(`/i/${id}?screen=weflow`);
});

test('remote selection begins native drag only when the held pointer leaves the app', async ({ app, browser }) => {
  const id = 'ad22dcbaa6';
  let releaseSelection!: () => void;
  const selection = new Promise<void>(resolve => { releaseSelection = resolve; });
  let releases = 0;
  let listening = false;
  await browser.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { configurable: true, get: () => 'MacIntel' });
    (window as any).__dragCalls = [];
    (window as any).__TAURI__ = { core: { invoke: (name: string, args: unknown) => { (window as any).__dragCalls.push({ name, args }); return Promise.resolve(); } } };
  });
  await browser.route('**/registerSW.js', route => route.fulfill({ body: '' }));
  await browser.route('**/api/**', async route => {
    const url = new URL(route.request.url);
    if (url.pathname.endsWith('/file-drag-events')) {
      listening = true;
      await selection;
      return route.fulfill({ contentType: 'text/event-stream', body: 'data: ' + JSON.stringify({ type: 'files', paths: [{ path: '/config/Desktop/a.txt', name: 'a.txt', directory: false, ticket: 'x'.repeat(43) }] }) + '\n\n' });
    }
    if (url.pathname.endsWith('/file-drag-release')) releases++;
    return route.fulfill({ json: url.pathname === '/api/auth/me' ? { user: { id: 'test', role: 'admin' } }
      : url.pathname === '/api/instances' ? { instances: [{ id, name: '微信', runtime: 'running', appType: 'wechat', wechat: { installed: true, phase: 'done' } }] }
      : { ok: true, free: true, mine: true, quality: 'standard', phase: 'ready' } });
  });
  await browser.route('**/desktop/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="noVNC_container"><canvas></canvas></div>' }));
  await app.open(`/i/${id}?screen=files`);
  await expect.poll(() => browser.locator('iframe').count()).toBe(1);
  await expect.poll(() => listening).toBe(true);
  await browser.evaluate(() => {
    const child = document.querySelector('iframe')!.contentWindow!;
    child.dispatchEvent(new child.MouseEvent('mousedown', { button: 0, bubbles: true, view: child }));
  });
  releaseSelection();
  await expect.poll(() => browser.evaluate(() => (window as any).__dragCalls.filter((c: any) => c.name === 'start_remote_file_drag').length)).toBe(0);
  await browser.evaluate(() => {
    const child = document.querySelector('iframe')!.contentWindow!;
    child.dispatchEvent(new child.MouseEvent('mouseout', { clientX: 20, clientY: 20, bubbles: true, view: child }));
  });
  expect(await browser.evaluate(() => (window as any).__dragCalls.filter((c: any) => c.name === 'start_remote_file_drag').length)).toBe(0);
  await browser.evaluate(() => window.dispatchEvent(new MouseEvent('mouseout', { clientX: innerWidth, clientY: 100, bubbles: true, view: window })));
  await expect.poll(() => browser.evaluate(() => (window as any).__dragCalls.filter((c: any) => c.name === 'start_remote_file_drag').length)).toBe(1);
  await expect.poll(() => releases).toBe(1);
});
