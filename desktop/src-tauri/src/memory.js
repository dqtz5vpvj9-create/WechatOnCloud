// macOS only. Keep the authenticated panel, drafts, transfers and notification
// EventSource alive. The remote display has its own connection and can sleep.
(() => {
  if (window.top !== window || location.origin !== 'https://wechat.tail.lixinrui000.cn') return;
  let enabled = false;
  let nativeHidden = false;
  let timer;
  let parked;
  const hidden = () => nativeHidden || document.hidden;

  function setSuspended(value) {
    if (value === !!window.__yunweiDisplaySuspended) return;
    window.__yunweiDisplaySuspended = value;
    // Current panels own their VNC, read-only capture and audio lifecycle.
    const unhandled = window.dispatchEvent(new CustomEvent('woc-display-suspended', {
      cancelable: true, detail: { suspended: value },
    }));
    if (!value) {
      const previous = parked;
      parked = undefined;
      if (!previous) return;
      const { frame, url } = previous;
      // Never reopen a stale route, a superseded viewer or an unrelated frame.
      if (frame.isConnected && !frame.hidden && frame.src === 'about:blank') {
        frame.src = url;
      }
      return;
    }
    if (!unhandled) return;
    // Older deployed panels lack this event. Use the same navigation they use
    // on viewer handoff. Remounting the iframe risks overlapping VNC sockets.
    const frame = document.querySelector('iframe.iv-frame');
    if (!frame || frame.hidden || !frame.src) return;
    const url = new URL(frame.src, location.href);
    if (url.origin !== location.origin ||
        !/^\/desktop\/[^/]+\/(?:weflow\/|files\/)?vnc\/index\.html$/.test(url.pathname)) return;
    parked = { frame, url: url.href };
    frame.src = 'about:blank';
  }

  window.__yunweiSuspendNow = () => {
    if (!enabled || !hidden()) return;
    clearTimeout(timer);
    timer = undefined;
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
  window.addEventListener('woc-native-visibility', (event) => {
    nativeHidden = event.detail?.visible === false;
    sync();
  });
  // macOS may restore the window through the Dock without the tray's show
  // callback. A trusted foreground focus is also evidence that hiding ended.
  function resume(event) {
    if (nativeHidden && event.isTrusted && !document.hidden && document.hasFocus()) {
      window.dispatchEvent(new CustomEvent('woc-native-visibility', { detail: { visible: true } }));
    } else sync();
  }
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', resume);
})();
