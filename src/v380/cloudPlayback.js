'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const MAX_CACHE_FILES = 30;
const DEFAULT_PAGE_SIZE = 200;
const CLIP_LIST_CACHE_TTL_MS = 45000;
const clipListCache = new Map(); // key -> { ts, data }

function formatClipTime(timeInt) {
  const s = String(timeInt || 0).padStart(6, '0');
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
}

function formatClipDate(dateInt) {
  const s = String(dateInt || '');
  if (s.length === 8) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return s;
}

function encodeListParam(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function httpGetJsonOnce(listHost, paramObj, timeoutMs = 6000, abortSignal = null) {
  return new Promise((resolve, reject) => {
    const cleanHost = String(listHost || '47.75.159.225:8080').replace(/^https?:\/\//i, '');
    const colonIdx = cleanHost.lastIndexOf(':');
    const hostname = colonIdx > 0 ? cleanHost.slice(0, colonIdx) : cleanHost;
    const port = colonIdx > 0 ? Number(cleanHost.slice(colonIdx + 1)) || 80 : 80;
    const reqPath = `/list.php?param=${encodeListParam(paramObj)}`;

    let settled = false;
    let req = null;

    const onAbort = () => {
      if (req) req.destroy(new Error('Aborted'));
      done(new Error('Aborted'));
    };

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };

    if (abortSignal && abortSignal.aborted) {
      return done(new Error('Aborted'));
    }
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

    req = http.get(
      {
        hostname,
        port,
        path: reqPath,
        headers: {
          'User-Agent': 'okhttp/4.12.0',
          'Cache-Control': 'no-cache',
          Connection: 'close',
        },
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return done(new Error(`V380 Cloud API HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (json && json.result !== undefined && json.result !== 200) {
              const apiErr = new Error(`V380 Cloud API error (code ${json.result} — token may have expired)`);
              apiErr.noRetry = true;
              return done(apiErr);
            }
            done(null, json);
          } catch (e) {
            done(new Error(`Invalid JSON from V380 Cloud API: ${e.message}`));
          }
        });
        res.on('error', (err) => done(err));
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`V380 Cloud API timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    req.on('error', (err) => done(err));
  });
}

/**
 * Hedged HTTP JSON call: if the first worker stalls past hedgeAfterMs, launches a backup attempt in parallel
 * and resolves with whichever healthy worker responds first, immediately aborting the stalled one.
 */
function hedgedGetJson(listHost, paramObj, { timeoutMs = 5500, hedgeAfterMs = 2200 } = {}) {
  return new Promise((resolve, reject) => {
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let settled = false;
    let failures = 0;
    let expected = 1;
    let lastErr = null;
    let hedgeTimer = null;

    const finishOk = (val) => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      ac1.abort();
      ac2.abort();
      resolve(val);
    };

    const onFail = (err) => {
      if (settled) return;
      if (err && err.noRetry) {
        settled = true;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        ac1.abort();
        ac2.abort();
        return reject(err);
      }
      lastErr = err;
      failures += 1;
      if (failures >= expected) {
        settled = true;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        reject(lastErr);
      }
    };

    httpGetJsonOnce(listHost, paramObj, timeoutMs, ac1.signal).then(finishOk, onFail);

    hedgeTimer = setTimeout(() => {
      if (settled) return;
      expected = 2;
      httpGetJsonOnce(listHost, paramObj, timeoutMs, ac2.signal).then(finishOk, onFail);
    }, hedgeAfterMs);
  });
}

async function callListApi(listHost, paramObj, { timeoutMs = 5500, hedgeAfterMs = 2200, retries = 3 } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await hedgedGetJson(listHost, paramObj, { timeoutMs, hedgeAfterMs });
    } catch (err) {
      lastErr = err;
      if (err && err.noRetry) throw err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 150 * attempt));
      }
    }
  }
  throw lastErr || new Error('V380 Cloud API request failed');
}

async function listCloudDates({ userId, accessToken, deviceId, listHost, channel = 0 }) {
  const json = await callListApi(
    listHost,
    {
      access_token: accessToken,
      user_id: Number(userId),
      type: 2,
      device_id: Number(deviceId),
      channel: Number(channel) || 0,
      page: 1,
      pageSize: 365,
    },
    { timeoutMs: 8000, retries: 3 }
  );
  const rows = Array.isArray(json && json.data) ? json.data : [];
  return rows.map((r) => ({
    id: r.id,
    date: r.date,
    deviceId: String(r.device_id || deviceId),
    channel: r.channel || 0,
  }));
}

async function listCloudClips({ userId, accessToken, deviceId, date, listHost, channel = 0, forceRefresh = false }) {
  const cacheKey = `${listHost}|${userId}|${deviceId}|${channel}|${date}`;
  const cached = !forceRefresh && clipListCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CLIP_LIST_CACHE_TTL_MS) {
    return cached.data;
  }

  const pageSize = DEFAULT_PAGE_SIZE;
  const baseParam = {
    access_token: accessToken,
    user_id: Number(userId),
    type: 4,
    device_id: Number(deviceId),
    date: String(date),
    channel: Number(channel) || 0,
    pageSize,
  };

  // Fetch page 1 first to learn total count
  const firstJson = await callListApi(listHost, { ...baseParam, page: 1 }, { timeoutMs: 5500, hedgeAfterMs: 2200, retries: 3 });
  const firstRows = Array.isArray(firstJson && firstJson.data) ? firstJson.data : [];
  const totalCount = Number(firstJson && firstJson.count) || firstRows.length;

  const allRows = [...firstRows];
  let partialPagesFailed = 0;

  if (totalCount > firstRows.length && firstRows.length > 0) {
    const totalPages = Math.min(40, Math.ceil(totalCount / pageSize));
    const pendingPages = [];
    for (let p = 2; p <= totalPages; p++) pendingPages.push(p);

    // Fetch remaining pages in parallel (4 workers) with hedged retries
    const concurrency = Math.min(4, pendingPages.length);
    const workers = Array.from({ length: concurrency }, async () => {
      while (pendingPages.length > 0) {
        const p = pendingPages.shift();
        try {
          const pj = await callListApi(listHost, { ...baseParam, page: p }, { timeoutMs: 5500, hedgeAfterMs: 2200, retries: 3 });
          if (Array.isArray(pj && pj.data)) {
            allRows.push(...pj.data);
          }
        } catch {
          partialPagesFailed += 1;
        }
      }
    });
    await Promise.all(workers);
  }

  // Deduplicate by clip id in case new clips shifted pagination mid-fetch
  const seenIds = new Set();
  const clips = [];
  for (const r of allRows) {
    const id = Number(r.id);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const timeStr = formatClipTime(r.time);
    const hour = Number(timeStr.slice(0, 2)) || 0;
    const recType = Number(r.rec_type) || 1;
    clips.push({
      id,
      deviceId: String(r.device_id || deviceId),
      channel: Number(r.channel) || 0,
      date: formatClipDate(r.date),
      time: Number(r.time) || 0,
      timeLabel: timeStr,
      hour,
      recTime: Number(r.rec_time) || 0,
      durationSec: Number(r.rec_time_length) || 0,
      recType,
      recTypeLabel: recType === 3 ? 'Motion / Event' : 'Continuous',
      sizeLabel: r.rec_size || '',
      fileName: r.file_name || `${r.id}.mp4`,
    });
  }

  // Sort newest first
  clips.sort((a, b) => b.recTime - a.recTime || b.id - a.id);

  // Build 24-hour bucket summary for timeline bar
  const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, total: 0, events: 0, continuous: 0 }));
  for (const c of clips) {
    if (c.hour >= 0 && c.hour < 24) {
      hourly[c.hour].total += 1;
      if (c.recType === 3) hourly[c.hour].events += 1;
      else hourly[c.hour].continuous += 1;
    }
  }

  const result = {
    count: totalCount || clips.length,
    loadedCount: clips.length,
    partialPagesFailed,
    date: String(date),
    clips,
    hourly,
  };

  if (partialPagesFailed === 0) {
    clipListCache.set(cacheKey, { ts: Date.now(), data: result });
  }
  return result;
}

/**
 * Downloads raw H.264 video + G.711 A-law audio frames for one cloud clip from V380's playback server.
 */
function downloadCloudClipRaw({ userId, accessToken, deviceId, clipId, recTime, channel = 0, streamHost = '47.86.94.130', streamPort = 443 }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: streamHost, port: Number(streamPort) || 443 });
    let recv = Buffer.alloc(0);
    let stage = 0;
    let cur = [];
    const videoFrames = [];
    const audioFrames = [];
    let firstTs = null;
    let lastTs = null;
    let lastAckSeq = -1;
    let width = 1280;
    let height = 720;
    let serverDuration = 0;
    let settled = false;
    let idleTimer = null;

    const cleanup = () => {
      clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      try { sock.destroy(); } catch {}
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      flushFrame();
      cleanup();
      if (videoFrames.length === 0) {
        return reject(new Error('Cloud playback returned no video frames (clip may have expired or token is invalid).'));
      }
      const dur = firstTs && lastTs && lastTs > firstTs ? (lastTs - firstTs) / 1000 : serverDuration || 10;
      const fps = Math.max(5, Math.min(30, videoFrames.length / Math.max(0.5, dur)));
      resolve({
        h264: Buffer.concat(videoFrames),
        alaw: audioFrames.length ? Buffer.concat(audioFrames) : Buffer.alloc(0),
        width,
        height,
        durationSec: dur,
        fps,
        videoFrameCount: videoFrames.length,
        audioFrameCount: audioFrames.length,
      });
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (videoFrames.length > 0) finishOk();
        else finishErr(new Error('Cloud playback server timed out waiting for data.'));
      }, 4500);
    };

    const sendAck = (subCmd, seq, startRecTime) => {
      if (sock.destroyed) return;
      const ack = Buffer.alloc(32, 0);
      ack.writeUInt32LE(201, 0);
      ack.writeUInt16LE(subCmd, 4);
      ack.writeUInt16LE(200, 6);
      ack.writeUInt32LE(seq >>> 0, 8);
      ack.writeUInt32LE(Number(clipId) >>> 0, 12);
      ack.writeUInt32LE((Number(startRecTime) || 0) >>> 0, 16);
      sock.write(ack);
    };

    const flushFrame = () => {
      if (!cur.length) return;
      const full = Buffer.concat(cur);
      cur = [];
      if (full.length < 22) return;
      const seq = full.readUInt32LE(0);
      const frameType = full[4];
      const ts = Number(full.readBigUInt64LE(10));
      const dataLen = full.readUInt32LE(18);
      if (dataLen === 0 || 22 + dataLen > full.length + 16) return;
      const body = full.subarray(22, Math.min(full.length, 22 + dataLen));

      if (frameType === 0 || frameType === 1) {
        videoFrames.push(body);
        if (firstTs === null) firstTs = ts;
        lastTs = ts;
      } else if (frameType === 26 || frameType === 0x1a) {
        audioFrames.push(body);
      }

      if (seq - lastAckSeq >= 25) {
        lastAckSeq = seq;
        sendAck(2, seq, 0);
      }
    };

    const hardTimer = setTimeout(() => {
      if (videoFrames.length > 0) finishOk();
      else finishErr(new Error('Cloud playback download timed out.'));
    }, 45000);

    sock.on('connect', () => {
      resetIdle();
      const openReq = Buffer.alloc(128, 0);
      openReq.writeUInt32LE(200, 0);
      openReq.writeUInt32LE(Number(userId) >>> 0, 4);
      Buffer.from(String(accessToken), 'ascii').copy(openReq, 8, 0, 64);
      openReq.writeUInt32LE(Number(deviceId) >>> 0, 72);
      openReq.writeUInt16LE(Number(channel) || 0, 76);
      openReq.writeUInt32LE(Number(clipId) >>> 0, 78);
      openReq.writeUInt32LE(Number(recTime) >>> 0, 82);
      sock.write(openReq);
    });

    sock.on('data', (chunk) => {
      resetIdle();
      recv = recv.length ? Buffer.concat([recv, chunk]) : chunk;

      if (stage === 0) {
        if (recv.length < 128) return;
        const cmd = recv.readUInt32LE(0);
        const res = recv.readUInt32LE(4);
        if (cmd !== 300 || res !== 1000) {
          return finishErr(new Error(`Cloud playback rejected clip (cmd=${cmd}, code=${res})`));
        }
        width = recv.readUInt16LE(14) || 1280;
        height = recv.readUInt16LE(16) || 720;
        serverDuration = recv.readUInt32LE(32) || 0;
        recv = recv.subarray(128);
        stage = 1;
        sendAck(1, 0, recTime);
      }

      while (recv.length >= 8) {
        const marker = recv[0];
        if (marker !== 0x7f && marker !== 0xef) {
          return finishOk();
        }
        const chunkSeq = recv.readUInt16LE(2);
        const plen = recv.readUInt16LE(4);
        if (plen > 4096) {
          return finishOk();
        }
        if (recv.length < 8 + plen) return;
        const pay = Buffer.from(recv.subarray(8, 8 + plen));
        recv = recv.subarray(8 + plen);

        if (chunkSeq === 0) flushFrame();
        cur.push(pay);

        if (marker === 0xef && plen < 504) {
          return finishOk();
        }
      }
    });

    sock.on('end', () => finishOk());
    sock.on('error', (err) => finishErr(err));
  });
}

function remuxToMp4({ h264, alaw, fps, outMp4, ffmpegPath = 'ffmpeg' }) {
  return new Promise((resolve, reject) => {
    const tmpH264 = `${outMp4}.h264`;
    const tmpAlaw = `${outMp4}.alaw`;
    const tmpMp4 = `${outMp4}.tmp.mp4`;
    fs.writeFileSync(tmpH264, h264);

    const hasAudio = alaw && alaw.length >= 480;
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-r', fps.toFixed(2), '-f', 'h264', '-i', tmpH264];

    if (hasAudio) {
      fs.writeFileSync(tmpAlaw, alaw);
      args.push('-f', 'alaw', '-ar', '8000', '-ac', '1', '-i', tmpAlaw);
      args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k', '-shortest');
    } else {
      args.push('-c:v', 'copy', '-an');
    }
    args.push('-movflags', '+faststart', tmpMp4);

    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

    const cleanupTemps = () => {
      try { fs.unlinkSync(tmpH264); } catch {}
      try { fs.unlinkSync(tmpAlaw); } catch {}
    };

    proc.on('error', (err) => {
      cleanupTemps();
      try { fs.unlinkSync(tmpMp4); } catch {}
      reject(err);
    });

    proc.on('close', (code) => {
      cleanupTemps();
      if (code === 0 && fs.existsSync(tmpMp4)) {
        fs.renameSync(tmpMp4, outMp4);
        resolve(outMp4);
      } else {
        try { fs.unlinkSync(tmpMp4); } catch {}
        reject(new Error(stderr.trim() || `FFmpeg remux failed (code ${code})`));
      }
    });
  });
}

class CloudClipCache {
  constructor(dataDir, { ffmpegPath = 'ffmpeg' } = {}) {
    this.cacheDir = path.join(dataDir || path.join(process.cwd(), 'data'), 'cloud_cache');
    this.ffmpegPath = ffmpegPath;
    this.inFlight = new Map();
    if (!fs.existsSync(this.cacheDir)) {
      fs.mkdirSync(this.cacheDir, { recursive: true });
    }
  }

  prune() {
    try {
      const files = fs
        .readdirSync(this.cacheDir)
        .filter((f) => f.endsWith('.mp4'))
        .map((f) => {
          const full = path.join(this.cacheDir, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);

      for (const old of files.slice(MAX_CACHE_FILES)) {
        try { fs.unlinkSync(old.full); } catch {}
      }
    } catch {
      // ignore
    }
  }

  async getOrFetchMp4({ userId, accessToken, deviceId, clipId, recTime, channel = 0, streamHost, streamPort }) {
    const safeDev = String(deviceId).replace(/[^0-9]/g, '');
    const safeClip = String(clipId).replace(/[^0-9]/g, '');
    if (!safeDev || !safeClip) {
      throw new Error('Invalid deviceId or clipId');
    }

    const outPath = path.join(this.cacheDir, `cloud_${safeDev}_${safeClip}.mp4`);
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 500) {
      return outPath;
    }

    const key = `${safeDev}_${safeClip}`;
    if (this.inFlight.has(key)) {
      return this.inFlight.get(key);
    }

    const job = (async () => {
      const raw = await downloadCloudClipRaw({
        userId,
        accessToken,
        deviceId: Number(safeDev),
        clipId: Number(safeClip),
        recTime: Number(recTime) || 0,
        channel,
        streamHost,
        streamPort,
      });
      await remuxToMp4({
        h264: raw.h264,
        alaw: raw.alaw,
        fps: raw.fps,
        outMp4: outPath,
        ffmpegPath: this.ffmpegPath,
      });
      this.prune();
      return outPath;
    })().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, job);
    return job;
  }

  /**
   * Fetch (or reuse from temporary cache) a clip and save it permanently to `outPath` without cache pruning.
   */
  async downloadToPath({ userId, accessToken, deviceId, clipId, recTime, channel = 0, streamHost, streamPort, outPath }) {
    const safeDev = String(deviceId).replace(/[^0-9]/g, '');
    const safeClip = String(clipId).replace(/[^0-9]/g, '');
    if (!safeDev || !safeClip) {
      throw new Error('Invalid deviceId or clipId');
    }
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 500) {
      return outPath;
    }

    const dir = path.dirname(outPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Reuse already-remuxed clip from temporary cache if present
    const cachedPath = path.join(this.cacheDir, `cloud_${safeDev}_${safeClip}.mp4`);
    if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 500) {
      const tmpCopy = `${outPath}.tmp`;
      fs.copyFileSync(cachedPath, tmpCopy);
      fs.renameSync(tmpCopy, outPath);
      return outPath;
    }

    const raw = await downloadCloudClipRaw({
      userId,
      accessToken,
      deviceId: Number(safeDev),
      clipId: Number(safeClip),
      recTime: Number(recTime) || 0,
      channel,
      streamHost,
      streamPort,
    });
    await remuxToMp4({
      h264: raw.h264,
      alaw: raw.alaw,
      fps: raw.fps,
      outMp4: outPath,
      ffmpegPath: this.ffmpegPath,
    });
    return outPath;
  }
}

module.exports = {
  listCloudDates,
  listCloudClips,
  downloadCloudClipRaw,
  CloudClipCache,
  formatClipTime,
  formatClipDate,
};
