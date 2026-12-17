// The Mac panel stays logged in while the Kasm document sleeps or disconnects.
// A loaded iframe alone does not mean its viewer has a live transport.
(() => {
  if (window.top !== window || location.origin !== 'https://wechat.tail.lixinrui000.cn') return;
  let frame, entry, root, timer, banner, retry, failedRoot, stack;
  let nativeHidden = false;
  let lastRecovery = -Infinity;
  const watch = new MutationObserver(check);
  // The remote panel reports a rejected claim in its own notification stack.
  // Watch only this container and keep messages unrelated to connection loss.
  const notices = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!node.matches?.('.toast-error') || node.textContent.trim() !== '桌面还在连接，请稍后再试') continue;
        // The server already lost the viewer, even if the old document still
        // says connected. Collapse stale control requests into one recovery.
        if (!frame || frame !== current() || frame.src !== entry || !visible()) continue;
        node.hidden = true;
        failedRoot = root;
        check();
      }
    }
  });
  const current = () => document.querySelector('iframe.iv-frame');
  const visible = () => !nativeHidden && !document.hidden && !window.__yunweiDisplaySuspended;
  const live = () => root && root !== failedRoot && root.classList.contains('noVNC_connected');
  function clear() {
    clearTimeout(timer);
    timer = undefined;
    banner?.remove();
    banner = retry = undefined;
  }
  function message(stuck) {
    if (!banner) {
      banner = document.createElement('div');
      banner.setAttribute('role', 'status');
      banner.style.cssText = 'position:absolute;inset:0;z-index:3;display:flex;align-items:center;justify-content:center;gap:14px;color:white;background:#101816dc;font:14px system-ui';
      const label = document.createElement('span');
      retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '重新连接';
      retry.style.cssText = 'background:#087a47;color:white;border:0;padding:9px 16px;border-radius:20px;cursor:pointer;font:inherit';
      retry.onclick = () => reconnect(true);
      banner.append(label, retry);
      frame.parentElement.append(banner);
    }
    banner.firstChild.textContent = stuck ? '桌面连接中断' : '正在连接桌面…';
    retry.hidden = !stuck;
  }
  function reconnect(manual) {
    clearTimeout(timer);
    timer = undefined;
    if (!frame || frame !== current() || frame.src !== entry || frame.hidden || !visible() || live()) {
      check();
      return;
    }
    if (navigator.onLine === false || (!manual && performance.now() - lastRecovery < 45000)) {
      message(true);
      return;
    }
    // Navigate the existing frame only. Never recreate the window, restart
    // the WeChat instance or automatically claim another device's controls.
    lastRecovery = performance.now();
    failedRoot = root;
    message(false);
    timer = setTimeout(() => reconnect(false), 15000);
    frame.src = entry;
  }
  function check() {
    const next = current();
    const url = next?.src && new URL(next.src, location.href);
    if (!visible() || !next || next.hidden || !url || url.origin !== location.origin ||
        !/^\/desktop\/[^/]+\/(?:(?:weflow|files)\/)?vnc\/index\.html$/.test(url.pathname)) {
      watch.disconnect();
      notices.disconnect();
      clear();
      stack = frame = root = failedRoot = undefined;
      return;
    }
    const doc = next.contentDocument;
    if (frame !== next || entry !== next.src) {
      clear();
      failedRoot = undefined;
      frame = next;
      entry = frame.src;
      lastRecovery = -Infinity;
    }
    if (root !== doc?.documentElement) {
      watch.disconnect();
      failedRoot = undefined;
      root = doc?.documentElement;
      if (root) watch.observe(root, { attributes: true, attributeFilter: ['class'] });
    }
    const toasts = document.querySelector('.toast-stack');
    if (stack !== toasts) {
      notices.disconnect();
      stack = toasts;
      if (stack) notices.observe(stack, { childList: true });
    }
    // Leave sign-in redirects and cross-origin pages to the panel.
    if (!doc || (doc.URL !== 'about:blank' && !doc.URL.startsWith(new URL('.', url).href))) {
      notices.disconnect();
      stack = undefined;
      clear();
      return;
    }
    if (live()) {
      clear();
      return;
    }
    if (timer !== undefined || (retry && !retry.hidden)) return;
    message(false);
    const terminal = doc.URL.startsWith(new URL('disconnected.html', url).href);
    timer = setTimeout(() => reconnect(false), terminal || (root && root === failedRoot) ? 1500 : 12000);
  }
  document.addEventListener('load', event => {
    if (event.target.matches?.('iframe.iv-frame')) check();
  }, true);
  document.addEventListener('click', event => {
    if (!event.target.closest?.('.iv-native-spectator .iv-shared-surface')) return;
    check();
    if (!frame || live() || !banner) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  window.addEventListener('woc-native-visibility', event => {
    nativeHidden = event.detail?.visible === false;
    check();
  });
  window.addEventListener('woc-display-suspended', check);
  window.addEventListener('pageshow', check);
  window.addEventListener('online', () => {
    check();
    if (retry && !retry.hidden) reconnect(true);
  });
  document.addEventListener('visibilitychange', check);
})();
