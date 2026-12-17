// macOS only. Keep the authenticated panel, drafts, transfers and notification
// EventSource alive. The remote display has its own connection and can sleep.
(() => {
  if (window.top !== window || location.origin !== 'https://wechat.tail.lixinrui000.cn') return;
  let enabled = false;
  let nativeHidden = false;
  let timer;
  let parked;
  const hidden = () => nativeHidden || document.hidden;

  function entry(frame) {
    if (!frame || frame.hidden || !frame.src) return;
    const url = new URL(frame.src, location.href);
    if (url.origin === location.origin &&
        /^\/desktop\/[^/]+\/(?:weflow\/|files\/)?vnc\/index\.html$/.test(url.pathname)) return url.href;
  }

  // Only supervise a resumed display. Keep a single deadline, cancel on
  // hide/route changes, and leave normal Kasm reconnects to the panel.
  let retry;
  function watchResume(frame, url, attempt = 0) {
    clearTimeout(retry);
    if (attempt >= 3) return;
    retry = setTimeout(() => {
      retry = undefined;
      if (hidden() || window.__yunweiDisplaySuspended || !frame.isConnected ||
          frame.hidden || frame !== document.querySelector('iframe.iv-frame') ||
          frame.src !== url) return;
      const doc = frame.contentDocument;
      if (!doc || doc.documentElement?.classList.contains('noVNC_connected')) return;
      const blank = doc.URL === 'about:blank';
      const terminal = doc.URL === new URL('disconnected.html', url).href;
      const stalled = doc.URL === url && doc.documentElement?.classList.contains('noVNC_loading');
      if (!blank && !terminal && !stalled) return;
      // Let slow asset loads finish before replacing the document.
      if (!stalled || attempt > 0) frame.src = url;
      watchResume(frame, url, attempt + 1);
    }, [2500, 8000, 16000][attempt]);
  }

  // The hosted panel polls control on focus. A free desktop automatically
  // grants the first socket ownership, but polling before that registration
  // causes a spurious takeover and 409. Sequence only this viewer's control
  // requests behind its real Kasm connection, never behind a fixed sleep.
  let cancelResume;
  function beginResume(frame, url) {
    if (!frame || !url || !window.fetch) return;
    cancelResume?.();
    const start = performance.now();
    const control = '/api/instances/' + new URL(url).pathname.split('/')[2] + '/control';
    const original = window.fetch;
    const current = () => frame.isConnected && !frame.hidden && frame.src === url &&
      frame === document.querySelector('iframe.iv-frame');
    let resolve;
    const ready = new Promise(done => { resolve = done; });
    function duringResume(input, init) {
      const path = typeof input === 'string' ? input.split('?')[0] : '';
      if (path !== control && path !== control + '/take') return original.call(window, input, init);
      return ready.then(() => {
        if (!current()) throw new DOMException('Desktop changed', 'AbortError');
        return original.call(window, input, init);
      });
    }
    function finish() {
      clearTimeout(deadline);
      observer.disconnect();
      frame.removeEventListener('load', observe);
      if (window.fetch === duringResume) window.fetch = original;
      cancelResume = undefined;
      resolve();
    }
    function check() {
      if (!current()) return finish();
      if (!frame.contentDocument?.documentElement?.classList.contains('noVNC_connected')) return;
      if (window.__yunweiMeasureResume) window.__yunweiResumeMs = Math.round(performance.now() - start);
      finish();
    }
    function observe() {
      observer.disconnect();
      const root = frame.contentDocument?.documentElement;
      if (root) observer.observe(root, { attributes: true, attributeFilter: ['class'] });
      check();
    }
    const observer = new MutationObserver(check);
    const deadline = setTimeout(finish, 12_000);
    if (window.__yunweiMeasureResume) window.__yunweiResumeMs = 0;
    cancelResume = finish;
    frame.addEventListener('load', observe);
    window.fetch = duringResume;
  }

  function setSuspended(value) {
    if (value === !!window.__yunweiDisplaySuspended) return;
    window.__yunweiDisplaySuspended = value;
    if (value) {
      cancelResume?.();
      const frame = document.querySelector('iframe.iv-frame');
      const url = entry(frame);
      parked = url ? { frame, url } : undefined;
    }
    const frame = parked?.frame;
    const restore = !value && frame?.isConnected && frame === document.querySelector('iframe.iv-frame') &&
      frame.src === 'about:blank' && (!frame.hidden || parked.managed);
    if (restore) beginResume(frame, parked.url);
    // Current panels own their VNC, read-only capture and audio lifecycle.
    const unhandled = window.dispatchEvent(new CustomEvent('woc-display-suspended', {
      cancelable: true, detail: { suspended: value },
    }));
    if (value) {
      if (parked) parked.managed = !unhandled;
      if (unhandled && parked) frame.src = 'about:blank';
      return;
    }
    const previous = parked;
    parked = undefined;
    if (!restore) return;
    // Older panels rely on the native shell for navigation. Reuse the
    // existing iframe and viewer key without duplicating sockets.
    if (unhandled && !frame.hidden) frame.src = previous.url;
    watchResume(frame, previous.url);
  }

  window.__yunweiSuspendNow = () => {
    if (!enabled || !hidden()) return;
    clearTimeout(timer);
    timer = undefined;
    clearTimeout(retry);
    setSuspended(true);
  };
  function sync() {
    if (!enabled || !hidden()) {
      clearTimeout(timer);
      timer = undefined;
      setSuspended(false);
    } else if (timer === undefined && !window.__yunweiDisplaySuspended) {
      timer = setTimeout(window.__yunweiSuspendNow, 20_000);
    }
  }
  window.__yunweiMemoryMode = (active, visible) => {
    enabled = active;
    nativeHidden = !visible;
    sync();
  };
  // NSWindow can become key before WebKit updates document.hidden. Begin
  // navigation now, even if visibilitychange is delayed or never delivered.
  function wake() {
    clearTimeout(timer);
    timer = undefined;
    nativeHidden = false;
    setSuspended(false);
  }
  window.__yunweiWakeDisplay = () => {
    if (nativeHidden) {
      // Also clear the panel's native-away flag, once per native hide.
      window.dispatchEvent(new CustomEvent('woc-native-visibility', { detail: { visible: true } }));
    } else wake();
  };
  window.addEventListener('woc-native-visibility', (event) => {
    if (event.detail?.visible === true) wake();
    if (event.detail?.visible === false) {
      nativeHidden = true;
      sync();
    }
  });
  function visibility() {
    if (document.hidden) sync();
    else window.__yunweiWakeDisplay();
  }
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pageshow', visibility);
  window.addEventListener('focus', event => {
    if (event.isTrusted && !document.hidden) window.__yunweiWakeDisplay();
  });
  function checkCurrent() {
    if (hidden()) return;
    const frame = document.querySelector('iframe.iv-frame');
    const url = entry(frame);
    if (url) watchResume(frame, url);
  }
  window.addEventListener('online', checkCurrent);
})();
