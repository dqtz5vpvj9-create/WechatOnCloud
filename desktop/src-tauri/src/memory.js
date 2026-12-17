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

  // Opt-in diagnostics: measure the real Kasm document, never page content.
  // The installed app enables this bounded probe via --memory-check.
  let probe;
  function measureResume() {
    const start = performance.now();
    window.__yunweiResumeMs = 0;
    clearInterval(probe);
    probe = setInterval(() => {
      const elapsed = performance.now() - start;
      const frame = document.querySelector('iframe.iv-frame');
      if (elapsed > 30000 || window.__yunweiDisplaySuspended) clearInterval(probe);
      else if (entry(frame) && frame.contentDocument?.documentElement?.classList.contains('noVNC_connected')) {
        window.__yunweiResumeMs = Math.round(elapsed);
        clearInterval(probe);
      }
    }, 50);
  }

  function setSuspended(value) {
    if (value === !!window.__yunweiDisplaySuspended) return;
    window.__yunweiDisplaySuspended = value;
    if (!value && window.__yunweiMeasureResume) measureResume();
    // Current panels own their VNC, read-only capture and audio lifecycle.
    const unhandled = window.dispatchEvent(new CustomEvent('woc-display-suspended', {
      cancelable: true, detail: { suspended: value },
    }));
    if (!value) {
      const previous = parked;
      parked = undefined;
      if (!previous) {
        if (!unhandled) setTimeout(checkCurrent, 0);
        return;
      }
      const { frame, url } = previous;
      // Never reopen a stale route, a superseded viewer or an unrelated frame.
      if (frame.isConnected && !frame.hidden && frame.src === 'about:blank') {
        frame.src = url;
        watchResume(frame, url);
      }
      return;
    }
    if (!unhandled) return;
    // Older deployed panels lack this event. Use the same navigation they use
    // on viewer handoff. Remounting the iframe risks overlapping VNC sockets.
    const frame = document.querySelector('iframe.iv-frame');
    const url = entry(frame);
    if (!url) return;
    parked = { frame, url };
    frame.src = 'about:blank';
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
