'use strict';

const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { CameraStore } = require('./storage/cameraStore');
const { MotionStore } = require('./storage/motionStore');
const { CloudStore, extractCloudAuthFromPcap } = require('./storage/cloudStore');
const { StreamManager } = require('./stream/streamManager');
const { discoverV380Cameras } = require('./v380/discovery');
const { parseV380Qr } = require('./v380/qrParser');
const { isSupportedCommand } = require('./v380/commands');
const { listCloudDates, listCloudClips, CloudClipCache } = require('./v380/cloudPlayback');

// Multiplexed binary WebSocket frame types
const WS_FRAME_INIT = 1;
const WS_FRAME_SEGMENT = 2;
const WS_FRAME_JPEG = 3;
const WS_FRAME_AUDIO = 4;

function encodeBinaryFrame(frameType, cameraId, payload) {
  const idBuf = Buffer.from(cameraId, 'utf8');
  const header = Buffer.alloc(2 + idBuf.length);
  header[0] = frameType;
  header[1] = idBuf.length;
  idBuf.copy(header, 2);
  return Buffer.concat([header, payload]);
}

function checkFfmpeg(ffmpegPath = 'ffmpeg') {
  try {
    const out = execFileSync(ffmpegPath, ['-version'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const firstLine = (out.split(/\r?\n/)[0] || '').trim();
    return { available: true, version: firstLine };
  } catch {
    return { available: false, version: '' };
  }
}

function createAppServer({ dataDir, ffmpegPath = 'ffmpeg', autoInitStreams = true } = {}) {
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  const store = new CameraStore(dataDir);
  const motionStore = new MotionStore(dataDir);
  const cloudStore = new CloudStore(dataDir);
  const cloudCache = new CloudClipCache(dataDir, { ffmpegPath });
  const manager = new StreamManager(store, { ffmpegPath });
  const ffmpegInfo = checkFfmpeg(ffmpegPath);

  if (autoInitStreams) {
    manager.initFromStore();
  }

  // Dedicated high-limit route for PCAP token import (supports raw binary or base64 JSON)
  app.post(
    '/api/cloud/import-pcap',
    express.raw({ type: 'application/octet-stream', limit: '30mb' }),
    express.json({ limit: '30mb' }),
    (req, res) => {
      try {
        let pcapBuf = null;
        if (Buffer.isBuffer(req.body) && req.body.length > 0) {
          pcapBuf = req.body;
        } else if (req.body && typeof req.body.pcapBase64 === 'string' && req.body.pcapBase64.length > 0) {
          pcapBuf = Buffer.from(req.body.pcapBase64, 'base64');
        }
        if (!pcapBuf || pcapBuf.length < 64) {
          return res.status(400).json({ error: 'Upload a valid .pcap or .pcapng file captured from V380 Pro.' });
        }
        const extracted = extractCloudAuthFromPcap(pcapBuf);
        const config = cloudStore.save(extracted);
        res.json({ ok: true, config, detectedDeviceId: extracted.deviceId });
      } catch (err) {
        res.status(400).json({ error: err.message || 'Failed to parse PCAP file' });
      }
    }
  );

  app.use(express.json({ limit: '4mb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // --- REST API ---

  app.get('/api/health', (req, res) => {
    const cameras = manager.listWithStatus();
    const streaming = cameras.filter((c) => c.status && c.status.state === 'streaming').length;
    res.json({
      ok: true,
      uptimeSec: Math.floor(process.uptime()),
      ffmpeg: ffmpegInfo,
      cameraCount: cameras.length,
      streamingCount: streaming,
    });
  });

  app.post('/api/qr/parse', (req, res) => {
    const raw = req.body && typeof req.body.qr === 'string' ? req.body.qr : '';
    const parsed = parseV380Qr(raw);
    if (!parsed) {
      return res.status(400).json({ error: 'Could not recognize a V380 QR code or Device ID.' });
    }
    res.json(parsed);
  });

  app.get('/api/discover', async (req, res) => {
    try {
      const timeoutMs = Math.min(8000, Math.max(800, Number(req.query.timeout) || 2400));
      const devices = await discoverV380Cameras({ timeoutMs, retries: 4 });
      res.json({ devices });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Discovery failed' });
    }
  });

  app.get('/api/cameras', (req, res) => {
    res.json({ cameras: manager.listWithStatus() });
  });

  app.post('/api/cameras/reorder', (req, res) => {
    try {
      const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
      if (!ids) return res.status(400).json({ error: 'ids array is required' });
      const cameras = manager.reorderCameras(ids);
      broadcastCameraList();
      res.json({ cameras });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to reorder cameras' });
    }
  });

  app.post('/api/cameras', (req, res) => {
    try {
      const cam = manager.addCamera(req.body || {});
      broadcastCameraList();
      res.status(201).json({ camera: cam });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Invalid camera configuration' });
    }
  });

  app.patch('/api/cameras/:id', (req, res) => {
    try {
      const cam = manager.updateCamera(req.params.id, req.body || {});
      if (!cam) return res.status(404).json({ error: 'Camera not found' });
      broadcastCameraList();
      res.json({ camera: cam });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to update camera' });
    }
  });

  app.delete('/api/cameras/:id', (req, res) => {
    const removed = manager.removeCamera(req.params.id);
    if (!removed) return res.status(404).json({ error: 'Camera not found' });
    broadcastCameraList();
    res.json({ ok: true });
  });

  app.post('/api/cameras/:id/start', (req, res) => {
    const status = manager.startCamera(req.params.id);
    if (!status) return res.status(404).json({ error: 'Camera not found' });
    res.json({ status });
  });

  app.post('/api/cameras/:id/stop', (req, res) => {
    const status = manager.stopCamera(req.params.id);
    if (!status) return res.status(404).json({ error: 'Camera not found' });
    res.json({ status });
  });

  app.post('/api/cameras/:id/restart', (req, res) => {
    const status = manager.restartCamera(req.params.id);
    if (!status) return res.status(404).json({ error: 'Camera not found' });
    res.json({ status });
  });

  app.post('/api/cameras/:id/control', (req, res) => {
    const command = req.body && typeof req.body.command === 'string' ? req.body.command : '';
    const durationMs = req.body && req.body.durationMs ? Number(req.body.durationMs) : 0;
    const presetId = req.body && req.body.presetId ? Number(req.body.presetId) : 1;
    if (!isSupportedCommand(command)) {
      return res.status(400).json({ error: `Unsupported command: ${command}` });
    }
    const ok = manager.sendControl(req.params.id, command, { durationMs, presetId });
    if (!ok) {
      return res.status(409).json({ error: 'Camera stream is not active or does not support V380 controls' });
    }
    res.json({ ok: true, command, presetId });
  });

  app.post('/api/cameras/:id/mic', (req, res) => {
    const enabled = Boolean(req.body && req.body.enabled);
    const cam = manager.setMicEnabled(req.params.id, enabled);
    if (!cam) return res.status(404).json({ error: 'Camera not found' });
    res.json({ ok: true, camera: cam });
  });

  app.get('/api/motion/events', (req, res) => {
    const cameraId = typeof req.query.cameraId === 'string' ? req.query.cameraId : null;
    res.json({ events: motionStore.list(cameraId) });
  });

  app.post('/api/cameras/:id/motion-event', (req, res) => {
    const cam = store.get(req.params.id);
    if (!cam) return res.status(404).json({ error: 'Camera not found' });
    const score = req.body && req.body.score ? Number(req.body.score) : 0;
    const imageBase64 = req.body && typeof req.body.imageBase64 === 'string' ? req.body.imageBase64 : '';
    const evt = motionStore.add({
      cameraId: cam.id,
      cameraName: cam.name,
      score,
      imageBase64,
    });
    broadcastJson({ type: 'motion_event', event: evt });
    res.status(201).json({ event: evt });
  });

  app.get('/api/motion/events/:eventId/image.jpg', (req, res) => {
    const fp = motionStore.getImagePath(req.params.eventId);
    if (!fp) return res.status(404).json({ error: 'Snapshot not found' });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(fp);
  });

  app.delete('/api/motion/events', (req, res) => {
    const cameraId = typeof req.query.cameraId === 'string' ? req.query.cameraId : null;
    motionStore.clear(cameraId);
    broadcastJson({ type: 'motion_cleared', cameraId });
    res.json({ ok: true });
  });

  // --- V380 24h Cloud Playback API ---

  app.get('/api/cloud/config', (req, res) => {
    res.json(cloudStore.getPublic());
  });

  app.post('/api/cloud/config', (req, res) => {
    try {
      const config = cloudStore.save(req.body || {});
      res.json({ ok: true, config });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Invalid cloud playback configuration' });
    }
  });

  app.get('/api/cloud/:deviceId/dates', async (req, res) => {
    const cfg = cloudStore.getInternal();
    if (!cfg.userId || !cfg.accessToken) {
      return res.status(400).json({ error: 'V380 Cloud Playback is not configured yet. Import a PCAP or enter your token.' });
    }
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    if (!deviceId) {
      return res.status(400).json({ error: 'A valid numeric V380 Device ID is required.' });
    }
    try {
      const dates = await listCloudDates({
        userId: cfg.userId,
        accessToken: cfg.accessToken,
        deviceId,
        listHost: cfg.listHost,
        channel: Number(req.query.channel) || 0,
      });
      res.json({ deviceId, dates });
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to load cloud recording dates' });
    }
  });

  app.get('/api/cloud/:deviceId/clips', async (req, res) => {
    const cfg = cloudStore.getInternal();
    if (!cfg.userId || !cfg.accessToken) {
      return res.status(400).json({ error: 'V380 Cloud Playback is not configured yet. Import a PCAP or enter your token.' });
    }
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    if (!deviceId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'Valid deviceId and date (YYYY-MM-DD) are required.' });
    }
    try {
      const result = await listCloudClips({
        userId: cfg.userId,
        accessToken: cfg.accessToken,
        deviceId,
        date,
        listHost: cfg.listHost,
        channel: Number(req.query.channel) || 0,
        forceRefresh: req.query.refresh === '1',
      });
      res.json({ deviceId, ...result });
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to load cloud clips' });
    }
  });

  app.get('/api/cloud/:deviceId/clips/:clipId/video.mp4', async (req, res) => {
    const cfg = cloudStore.getInternal();
    if (!cfg.userId || !cfg.accessToken) {
      return res.status(400).json({ error: 'V380 Cloud Playback is not configured yet.' });
    }
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    const clipId = String(req.params.clipId || '').replace(/[^0-9]/g, '');
    if (!deviceId || !clipId) {
      return res.status(400).json({ error: 'Invalid deviceId or clipId.' });
    }
    try {
      const mp4Path = await cloudCache.getOrFetchMp4({
        userId: cfg.userId,
        accessToken: cfg.accessToken,
        deviceId,
        clipId,
        recTime: Number(req.query.recTime) || 0,
        channel: Number(req.query.channel) || 0,
        streamHost: cfg.streamHost,
        streamPort: cfg.streamPort,
      });
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      if (req.query.download === '1') {
        const safeLabel = String(req.query.label || clipId).replace(/[^0-9A-Za-z_-]/g, '_');
        res.setHeader('Content-Disposition', `attachment; filename="V380_${deviceId}_${safeLabel}.mp4"`);
      }
      res.sendFile(mp4Path);
    } catch (err) {
      res.status(502).json({ error: err.message || 'Failed to fetch cloud clip video' });
    }
  });

  app.get('/api/cameras/:id/snapshot.jpg', async (req, res) => {
    const session = manager.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Camera not found' });
    try {
      const jpg = await session.getSnapshot();
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(jpg);
    } catch (err) {
      res.status(503).json({ error: err.message || 'Snapshot unavailable' });
    }
  });

  // HTTP multipart MJPEG endpoint for external viewers (VLC, Home Assistant, etc.)
  app.get('/api/cameras/:id/mjpeg', (req, res) => {
    const session = manager.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Camera not found' });

    const boundary = 'v380frameboundary';
    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Connection: 'close',
      Pragma: 'no-cache',
    });

    const writeFrame = (buf) => {
      if (res.writableEnded) return;
      res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
      res.write(buf);
      res.write('\r\n');
    };

    if (session.latestJpeg) {
      writeFrame(session.latestJpeg);
    }

    const onJpeg = ({ data }) => writeFrame(data);
    session.on('jpeg', onJpeg);

    req.on('close', () => {
      session.removeListener('jpeg', onJpeg);
    });
  });

  // --- WebSocket Multiplexer ---

  const clientSubs = new Map(); // ws -> Set<cameraId>

  function sendJson(ws, obj) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function sendBinarySafe(ws, buf) {
    if (ws.readyState !== WebSocket.OPEN) return;
    // Drop frames for slow browsers rather than growing RAM unboundedly
    if (ws.bufferedAmount > 4 * 1024 * 1024) return;
    ws.send(buf, { binary: true });
  }

  function broadcastJson(obj) {
    const text = JSON.stringify(obj);
    for (const ws of wss.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(text);
      }
    }
  }

  function broadcastCameraList() {
    broadcastJson({ type: 'cameras', cameras: manager.listWithStatus() });
  }

  function primeClientForCamera(ws, cameraId) {
    const session = manager.getSession(cameraId);
    if (!session) return;
    if ((session.camera.renderMode || 'mse') === 'mjpeg') {
      if (session.latestJpeg) {
        sendBinarySafe(ws, encodeBinaryFrame(WS_FRAME_JPEG, cameraId, session.latestJpeg));
      }
      return;
    }
    if (session.initSegment) {
      sendJson(ws, { type: 'codec', cameraId, mimeType: session.mimeType });
      sendBinarySafe(ws, encodeBinaryFrame(WS_FRAME_INIT, cameraId, session.initSegment));
      for (const seg of session.recentSegments) {
        sendBinarySafe(ws, encodeBinaryFrame(WS_FRAME_SEGMENT, cameraId, seg));
      }
    }
  }

  wss.on('connection', (ws) => {
    const subs = new Set();
    clientSubs.set(ws, subs);

    sendJson(ws, { type: 'cameras', cameras: manager.listWithStatus() });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'subscribe' && Array.isArray(msg.cameraIds)) {
          const prev = new Set(subs);
          subs.clear();
          for (const id of msg.cameraIds) {
            if (typeof id === 'string') {
              subs.add(id);
              if (!prev.has(id)) {
                primeClientForCamera(ws, id);
              }
            }
          }
        } else if (msg.type === 'prime' && typeof msg.cameraId === 'string') {
          subs.add(msg.cameraId);
          primeClientForCamera(ws, msg.cameraId);
        } else if (msg.type === 'control' && typeof msg.cameraId === 'string' && typeof msg.command === 'string') {
          if (isSupportedCommand(msg.command)) {
            const ok = manager.sendControl(msg.cameraId, msg.command, {
              durationMs: msg.durationMs ? Number(msg.durationMs) : 0,
              presetId: msg.presetId ? Number(msg.presetId) : 1,
            });
            sendJson(ws, { type: 'control_ack', cameraId: msg.cameraId, command: msg.command, ok });
          }
        }
      } catch {
        // ignore malformed client messages
      }
    });

    ws.on('close', () => {
      clientSubs.delete(ws);
    });
  });

  manager.on('status', (status) => {
    broadcastJson({ type: 'status', status });
  });

  manager.on('control_progress', (evt) => {
    broadcastJson({ type: 'control_progress', ...evt });
  });

  manager.on('init', ({ cameraId, data, mimeType }) => {
    const frame = encodeBinaryFrame(WS_FRAME_INIT, cameraId, data);
    for (const [ws, subs] of clientSubs.entries()) {
      if (subs.has(cameraId)) {
        sendJson(ws, { type: 'codec', cameraId, mimeType });
        sendBinarySafe(ws, frame);
      }
    }
  });

  manager.on('segment', ({ cameraId, data }) => {
    const frame = encodeBinaryFrame(WS_FRAME_SEGMENT, cameraId, data);
    for (const [ws, subs] of clientSubs.entries()) {
      if (subs.has(cameraId)) {
        sendBinarySafe(ws, frame);
      }
    }
  });

  manager.on('jpeg', ({ cameraId, data }) => {
    const frame = encodeBinaryFrame(WS_FRAME_JPEG, cameraId, data);
    for (const [ws, subs] of clientSubs.entries()) {
      if (subs.has(cameraId)) {
        sendBinarySafe(ws, frame);
      }
    }
  });

  manager.on('audio', ({ cameraId, codec, data }) => {
    const payload = Buffer.alloc(1 + data.length);
    payload[0] = codec & 0xff;
    data.copy(payload, 1);
    const frame = encodeBinaryFrame(WS_FRAME_AUDIO, cameraId, payload);
    for (const [ws, subs] of clientSubs.entries()) {
      if (subs.has(cameraId)) {
        sendBinarySafe(ws, frame);
      }
    }
  });

  const shutdown = () => {
    manager.stopAll();
    for (const ws of wss.clients) {
      try { ws.terminate(); } catch {}
    }
    wss.close();
    server.close();
  };

  return { app, server, wss, store, motionStore, cloudStore, cloudCache, manager, shutdown };
}

if (require.main === module) {
  const HOST = process.env.HOST || '127.0.0.1';
  const PORT = Number(process.env.PORT) || 3000;
  const { server, shutdown } = createAppServer();

  server.listen(PORT, HOST, () => {
    console.log(`V380 CCTV Streaming Hub listening on http://${HOST}:${PORT}`);
  });

  process.on('SIGINT', () => {
    console.log('\nShutting down V380 CCTV Hub...');
    shutdown();
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    shutdown();
    process.exit(0);
  });
}

module.exports = { createAppServer, encodeBinaryFrame };
