'use strict';

const { parentPort } = require('worker_threads');
const { analyzeVideoFile } = require('./videoAnalyzer');

let activeAbort = null;

parentPort.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'abort') {
    if (activeAbort) {
      try { activeAbort.abort(); } catch {}
    }
    return;
  }
  if (msg.type === 'analyze') {
    const id = msg.id;
    activeAbort = new AbortController();
    try {
      const result = await analyzeVideoFile(msg.mp4Path, {
        ffmpegPath: msg.ffmpegPath || 'ffmpeg',
        sensitivity: msg.sensitivity,
        minSize: msg.minSize,
        zones: msg.zones,
        zoneMode: msg.zoneMode,
        abortSignal: activeAbort.signal,
      });
      parentPort.postMessage({ id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : 'Video analysis failed' });
    } finally {
      activeAbort = null;
    }
  }
});
