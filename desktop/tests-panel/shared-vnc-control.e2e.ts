import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('observing and reclaiming a shared VNC desktop preserves its document', async ({ app, browser }) => {
  const id = 'ad22dcbaa6';
  let mine = false;
  let takes = 0;
  let documents = 0;
  await browser.route('**/registerSW.js', route => route.fulfill({ body: '' }));
  await browser.route('**/api/**', route => {
    const path = new URL(route.request.url).pathname;
    if (path.endsWith('/control/take')) {
      takes++;
      mine = true;
    }
    return route.fulfill({ json: path === '/api/auth/me'
      ? { user: { id: 'test', role: 'admin' } }
      : path === '/api/instances'
      ? { instances: [{ id, name: '微信', runtime: 'running', appType: 'wechat', wechat: { installed: true, phase: 'done' } }] }
      : {
        mine, free: false, holder: 'viewer', sharedVnc: true, ok: true, quality: 'standard', phase: 'ready',
        superseded: mine ? null : { by: 'other viewer', at: 1 },
      } });
  });
  await browser.route('**/desktop/**', route => {
    if (new URL(route.request.url).pathname.endsWith('/disconnected.html')) {
      return route.fulfill({ contentType: 'text/html', body: '<p>Disconnected</p>' });
    }
    documents++;
    return route.fulfill({
      contentType: 'text/html',
      // During a cold boot the entry page can load before its first socket succeeds.
      body: '<html class="' + (documents === 2 ? 'noVNC_disconnected' : 'noVNC_connected') + '"><div id="noVNC_container"><canvas></canvas></div></html>',
    });
  });
  const surface = browser.locator('.iv-native-spectator button');
  await app.open(`/i/${id}`);
  await expect.poll(() => surface.isVisible()).toBe(true);
  await browser.evaluate(() => {
    (window as Window & { originalFrame?: Document | null }).originalFrame = document.querySelector('iframe')!.contentDocument;
  });
  expect(takes).toBe(0);
  await surface.click();
  await expect.poll(() => surface.isVisible()).toBe(false);
  mine = false; // The other device takes control.
  await expect.poll(() => surface.isVisible(), { timeout: 8000 }).toBe(true);
  expect(await browser.evaluate(() =>
    document.querySelector('iframe')!.contentDocument === (window as Window & { originalFrame?: Document | null }).originalFrame
  )).toBe(true);
  expect(documents).toBe(1);
  expect(takes).toBe(1);
  await browser.evaluate(() => {
    const frame = document.querySelector('iframe')!;
    frame.contentWindow!.location.replace('disconnected.html');
  });
  await expect.poll(() => documents, { timeout: 25000 }).toBe(3);
  await expect.poll(() => browser.evaluate(() =>
    document.querySelector('iframe')?.contentDocument?.documentElement.classList.contains('noVNC_connected')
  )).toBe(true);
  expect(takes).toBe(1);
});
