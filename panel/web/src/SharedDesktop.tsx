import { useEffect, useRef, useState } from 'react';
import { api } from './api';

const maxFrameSize = 4 * 1024 * 1024;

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
    async function connect() {
      if (disposed || document.hidden || request) return;
      const active = new AbortController();
      request = active;
      try {
        const response = await api.sharedDesktop(id, active.signal);
        if (!response.ok || !response.body) throw new Error('Preview unavailable');
        const reader = response.body.getReader();
        let data = new Uint8Array(0);
        while (!active.signal.aborted) {
          const { done, value } = await reader.read();
          if (done || active.signal.aborted) break;
          const merged = new Uint8Array(data.length + value.length);
          merged.set(data);
          merged.set(value, data.length);
          data = merged;
          while (data.length >= 4) {
            const length = new DataView(data.buffer, data.byteOffset, 4).getUint32(0);
            if (length < 1 || length > maxFrameSize) throw new Error('Invalid preview size');
            if (data.length < length + 4) break;
            const frame = data.slice(4, length + 4);
            data = data.subarray(length + 4);
            const url = URL.createObjectURL(new Blob([frame], { type: 'image/jpeg' }));
            if (image.current) image.current.src = url;
            if (imageUrl) URL.revokeObjectURL(imageUrl);
            imageUrl = url;
            setHasFrame(true);
          }
        }
      } catch { /* Retry when the capture restarts or the network returns. */ }
      finally {
        active.abort();
        if (request === active) request = undefined;
        if (!disposed && !document.hidden) retry = setTimeout(connect, 1500);
      }
    }
    function visibilityChanged() {
      clearTimeout(retry);
      if (document.hidden) request?.abort();
      else void connect();
    }
    document.addEventListener('visibilitychange', visibilityChanged);
    void connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      request?.abort();
      document.removeEventListener('visibilitychange', visibilityChanged);
      if (imageUrl) URL.revokeObjectURL(imageUrl);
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
