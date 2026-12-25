'use strict';

const EventEmitter = require('events');

/**
 * Extracts exact video MIME codec string from a moov box by locating the avcC box.
 */
function extractCodecFromMoov(moovBuf) {
  const marker = Buffer.from('avcC', 'ascii');
  const idx = moovBuf.indexOf(marker);
  if (idx !== -1 && idx + 8 <= moovBuf.length) {
    // avcC payload starts at idx + 4: [version(1), profile(1), compat(1), level(1)]
    const profile = moovBuf[idx + 5];
    const compat = moovBuf[idx + 6];
    const level = moovBuf[idx + 7];
    const hex = (n) => n.toString(16).padStart(2, '0');
    return `video/mp4; codecs="avc1.${hex(profile)}${hex(compat)}${hex(level)}"`;
  }
  return 'video/mp4; codecs="avc1.42e01e"';
}

/**
 * Splits a continuous FFmpeg fragmented-MP4 stream into clean ISO BMFF segments:
 *  - 'init'    ({ data: Buffer, mimeType: string })  -> ftyp + moov
 *  - 'segment' ({ data: Buffer })                    -> moof + mdat
 */
class Mp4BoxSplitter extends EventEmitter {
  constructor() {
    super();
    this.buf = Buffer.alloc(0);
    this.ftypBox = null;
    this.initSent = false;
    this.pendingMoof = null;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);

    while (this.buf.length >= 8) {
      let size = this.buf.readUInt32BE(0);
      const type = this.buf.toString('ascii', 4, 8);
      let headerSize = 8;

      if (size === 1) {
        if (this.buf.length < 16) return;
        const bigSize = this.buf.readBigUInt64BE(8);
        size = Number(bigSize);
        headerSize = 16;
      }

      if (size < headerSize || !Number.isFinite(size)) {
        // Corrupted stream - drop buffer to recover
        this.buf = Buffer.alloc(0);
        return;
      }

      if (this.buf.length < size) {
        return; // Wait for rest of box
      }

      const box = Buffer.from(this.buf.subarray(0, size));
      this.buf = this.buf.subarray(size);
      this.handleBox(type, box);
    }
  }

  handleBox(type, box) {
    if (type === 'ftyp') {
      this.ftypBox = box;
      return;
    }

    if (type === 'moov') {
      const initSegment = this.ftypBox ? Buffer.concat([this.ftypBox, box]) : box;
      const mimeType = extractCodecFromMoov(box);
      this.initSent = true;
      this.emit('init', { data: initSegment, mimeType });
      return;
    }

    if (type === 'moof') {
      this.pendingMoof = box;
      return;
    }

    if (type === 'mdat') {
      if (this.pendingMoof) {
        const segment = Buffer.concat([this.pendingMoof, box]);
        this.pendingMoof = null;
        this.emit('segment', { data: segment });
      }
    }
  }

  reset() {
    this.buf = Buffer.alloc(0);
    this.ftypBox = null;
    this.initSent = false;
    this.pendingMoof = null;
  }
}

module.exports = { Mp4BoxSplitter, extractCodecFromMoov };
