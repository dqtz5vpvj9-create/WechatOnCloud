const maxFrameSize = 4 * 1024 * 1024;

// Shared previews have a four-byte, big-endian length before each JPEG.
// Copy each byte once. Never pin a network chunk behind a partial subarray.
export class PreviewFrames {
  private header = new Uint8Array(4);
  private frame: Uint8Array<ArrayBuffer> | undefined;
  private written = 0;

  push(chunk: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
    let latest: Uint8Array<ArrayBuffer> | undefined;
    let offset = 0;
    while (offset < chunk.length) {
      const target = this.frame ?? this.header;
      const count = Math.min(target.length - this.written, chunk.length - offset);
      target.set(chunk.subarray(offset, offset + count), this.written);
      offset += count;
      this.written += count;
      if (this.written !== target.length) continue;
      this.written = 0;
      if (this.frame) {
        // A batch can contain several complete images. Only the last can paint.
        latest = this.frame;
        this.frame = undefined;
      } else {
        const length = new DataView(this.header.buffer).getUint32(0);
        if (!length || length > maxFrameSize) throw new Error('Invalid preview size');
        this.frame = new Uint8Array(length);
      }
    }
    return latest;
  }
}
