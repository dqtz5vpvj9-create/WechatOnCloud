import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { PreviewFrames } from './previewFrames';

export function SharedDesktop({ id, controller, takeControl, takingControl }: {
  id: string;
  controller: string;
  takeControl: () => Promise<void>;
  takingControl: boolean;
}) {
  const image = useRef<HTMLImageElement>(null);
  const [hasFrame, setHasFrame] = useState(false);

  useEffect(() => {
    let request: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout>;
    let imageUrl: string | undefined;
    let disposed = false;
    const element = image.current;
    const releaseFrame = () => {
      element?.removeAttribute('src');
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      imageUrl = undefined;
      if (!disposed) setHasFrame(false);
    };
    async function connect() {
      if (disposed || document.hidden || request) return;
      const active = new AbortController();
      request = active;
      try {
        const response = await api.sharedDesktop(id, active.signal);
        if (!response.ok || !response.body) throw new Error('Preview unavailable');
        const reader = response.body.getReader();
        const frames = new PreviewFrames();
        while (!active.signal.aborted) {
          const { done, value } = await reader.read();
          if (done || active.signal.aborted) break;
          const frame = frames.push(value);
          if (frame && element) {
            const url = URL.createObjectURL(new Blob([frame], { type: 'image/jpeg' }));
            element.src = url;
            if (imageUrl) URL.revokeObjectURL(imageUrl);
            imageUrl = url;
            setHasFrame(true);
          }
        }
      } catch { /* Retry when the capture restarts or the network returns. */ }
      finally {
        active.abort();
        if (request === active) {
          request = undefined;
          if (!disposed && !document.hidden) retry = setTimeout(connect, 1500);
        }
      }
    }
    function visibilityChanged() {
      clearTimeout(retry);
      if (document.hidden) {
        request?.abort();
        request = undefined;
        releaseFrame();
      }
      else void connect();
    }
    document.addEventListener('visibilitychange', visibilityChanged);
    void connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      request?.abort();
      document.removeEventListener('visibilitychange', visibilityChanged);
      releaseFrame();
    };
  }, [id]);

  return <div className="iv-shared-desktop">
    <button
      className="iv-shared-surface"
      type="button"
      aria-label="操作共享桌面"
      disabled={takingControl}
      onClick={takeControl}
    >
      <img ref={image} alt="" hidden={!hasFrame} draggable={false} />
    </button>
    {!hasFrame && <div className="iv-shared-wait" role="status">正在连接共享画面…</div>}
    <div className="iv-shared-controls" role="status" title={controller}>
      {takingControl ? '正在切换控制权…' : '观看中 · 点击画面操作'}
    </div>
  </div>;
}
