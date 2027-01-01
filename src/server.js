'use strict';

const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { CameraStore } = require('./storage/cameraStore');
const { MotionStore } = require('./storage/motionStore');
const { CloudStore, extractCloudAuthFromPcap } = require('./storage/cloudStore');
const { CloudDownloadStore, buildHourlySummary } = require('./storage/cloudDownloadStore');
const { CloudAnalysisStore } = require('./storage/cloudAnalysisStore');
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
  const cloudDownloads = new CloudDownloadStore(dataDir);
  const cloudAnalysis = new CloudAnalysisStore(dataDir, { ffmpegPath });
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
    res.json({
      ...cloudStore.getPublic(),
      downloadedDevices: cloudDownloads.listDownloadedDevices(),
    });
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
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    if (!deviceId) {
      return res.status(400).json({ error: 'A valid numeric V380 Device ID is required.' });
    }
    const dlCounts = cloudDownloads.getDownloadedCountsByDate(deviceId);
    const hasLocalDates = Object.keys(dlCounts).length > 0;
    const isConfigured = Boolean(cfg.userId && cfg.accessToken);

    if (!isConfigured && !hasLocalDates) {
      return res.status(400).json({ error: 'V380 Cloud Playback is not configured yet. Import a PCAP or enter your token.' });
    }

    let cloudDates = [];
    let cloudWarning = '';
    if (isConfigured) {
      try {
        cloudDates = await listCloudDates({
          userId: cfg.userId,
          accessToken: cfg.accessToken,
          deviceId,
          listHost: cfg.listHost,
          channel: Number(req.query.channel) || 0,
        });
      } catch (err) {
        if (!hasLocalDates) {
          return res.status(502).json({ error: err.message || 'Failed to load cloud recording dates' });
        }
        cloudWarning = err.message || 'Cloud unavailable — showing locally downloaded recordings';
      }
    }

    // Merge cloud dates + any locally downloaded dates (including older dates past V380's 24h cloud window!)
    const dateMap = new Map();
    for (const d of cloudDates) {
      if (!d || !d.date) continue;
      dateMap.set(d.date, {
        ...d,
        downloadedCount: dlCounts[d.date] || 0,
        localOnly: false,
      });
    }
    for (const [dStr, cnt] of Object.entries(dlCounts)) {
      if (!dateMap.has(dStr)) {
        dateMap.set(dStr, {
          id: 0,
          date: dStr,
          deviceId: Number(deviceId) || deviceId,
          channel: Number(req.query.channel) || 0,
          downloadedCount: cnt,
          localOnly: true,
        });
      }
    }
    const mergedDates = Array.from(dateMap.values()).sort((a, b) => String(b.date).localeCompare(String(a.date)));

    res.json({
      deviceId,
      dates: mergedDates,
      cloudWarning,
      downloadsDir: cloudDownloads.getDeviceDir(deviceId),
    });
  });

  app.get('/api/cloud/:deviceId/clips', async (req, res) => {
    const cfg = cloudStore.getInternal();
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    if (!deviceId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'Valid deviceId and date (YYYY-MM-DD) are required.' });
    }
    const localClips = cloudDownloads.listDownloadedClips(deviceId, date);
    const isConfigured = Boolean(cfg.userId && cfg.accessToken);

    if (!isConfigured && localClips.length === 0) {
      return res.status(400).json({ error: 'V380 Cloud Playback is not configured yet. Import a PCAP or enter your token.' });
    }

    let cloudClips = [];
    let cloudWarning = '';
    if (isConfigured) {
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
        cloudClips = Array.isArray(result.clips) ? result.clips : [];
      } catch (err) {
        if (localClips.length === 0) {
          return res.status(502).json({ error: err.message || 'Failed to load cloud clips' });
        }
        cloudWarning = err.message || 'Cloud unavailable — showing locally downloaded recordings';
      }
    }

    // Merge cloud clips + locally downloaded clips that rolled past V380's 24h cloud window
    const annotatedCloud = cloudDownloads.annotateClips(deviceId, cloudClips);
    const seenIds = new Set(annotatedCloud.map((c) => Number(c.id)));
    const merged = [...annotatedCloud];
    for (const lc of localClips) {
      if (seenIds.has(Number(lc.id))) continue;
      seenIds.add(Number(lc.id));
      const { filePath: _omit, ...publicLocal } = lc;
      const anSum = cloudAnalysis.getSummary(deviceId, lc.id);
      if (anSum && anSum.durationSec > 0) {
        publicLocal.durationSec = Math.round(anSum.durationSec);
      }
      merged.push(publicLocal);
    }
    merged.sort((a, b) => String(b.timeLabel || '').localeCompare(String(a.timeLabel || '')) || b.id - a.id);

    const annotatedClips = cloudAnalysis.annotateClips(deviceId, merged);
    res.json({
      deviceId,
      date,
      count: annotatedClips.length,
      clips: annotatedClips,
      hourly: buildHourlySummary(annotatedClips),
      cloudWarning,
      downloadsDir: cloudDownloads.getDeviceDir(deviceId),
    });
  });

  app.post('/api/cloud/:deviceId/clips/:clipId/viewed', (req, res) => {
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    const clipId = String(req.params.clipId || '').replace(/[^0-9]/g, '');
    if (!deviceId || !clipId) {
      return res.status(400).json({ error: 'Invalid deviceId or clipId.' });
    }
    const viewed = req.body && req.body.viewed === false ? false : true;
    const state = cloudDownloads.markViewed(deviceId, clipId, viewed);
    res.json({ ok: true, state });
  });

  app.post('/api/cloud/:deviceId/clips/:clipId/favorite', (req, res) => {
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    const clipId = String(req.params.clipId || '').replace(/[^0-9]/g, '');
    if (!deviceId || !clipId) {
      return res.status(400).json({ error: 'Invalid deviceId or clipId.' });
    }
    const favorite = req.body && req.body.favorite === false ? false : true;
    const clipMeta = req.body && typeof req.body.clip === 'object' && req.body.clip ? req.body.clip : {};
    const state = cloudDownloads.setFavorite(deviceId, clipId, favorite, clipMeta);
    res.json({ ok: true, state });
  });

  app.get('/api/cloud/favorites', (req, res) => {
    const deviceId = typeof req.query.deviceId === 'string'
      ? req.query.deviceId.replace(/[^0-9]/g, '')
      : '';
    const rawFavs = cloudDownloads.listFavorites(deviceId);
    const enriched = rawFavs.map((clip) => {
      const dev = String(clip.deviceId || deviceId);
      const anSum = cloudAnalysis.getSummary(dev, clip.id);
      const withDur = anSum && anSum.durationSec > 0 && !(clip.durationSec > 0)
        ? { ...clip, durationSec: Math.round(anSum.durationSec) }
        : clip;
      return cloudAnalysis.annotateClips(dev, [withDur])[0];
    });
    res.json({
      deviceId: deviceId || null,
      count: enriched.length,
      totalAllCameras: cloudDownloads.getFavoriteCount(''),
      clips: enriched,
    });
  });

  app.post('/api/cloud/:deviceId/download-all', (req, res) => {
    const cfg = cloudStore.getInternal();
    if (!cfg.userId || !cfg.accessToken) {
      return res.status(400).json({ error: 'V380 Cloud Playback is not configured yet.' });
    }
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    if (!deviceId) {
      return res.status(400).json({ error: 'A valid numeric V380 Device ID is required.' });
    }
    const scope = req.body && req.body.scope === 'all' ? 'all' : 'day';
    const date = req.body && typeof req.body.date === 'string' ? req.body.date.trim() : '';
    const channel = Number(req.body && req.body.channel) || 0;
    try {
      const job = cloudDownloads.startBulkDownload({
        deviceId,
        scope,
        date,
        channel,
        cloudConfig: cfg,
        cloudCache,
      });
      res.status(202).json({ ok: true, job });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to start bulk download' });
    }
  });

  app.get('/api/cloud/downloads/status', (req, res) => {
    res.json({ job: cloudDownloads.getJobStatus() });
  });

  app.post('/api/cloud/downloads/cancel', (req, res) => {
    const job = cloudDownloads.cancelJob();
    res.json({ ok: true, job });
  });

  app.get('/api/cloud/:deviceId/clips/:clipId/analysis', (req, res) => {
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    const clipId = String(req.params.clipId || '').replace(/[^0-9]/g, '');
    if (!deviceId || !clipId) {
      return res.status(400).json({ error: 'Invalid deviceId or clipId.' });
    }
    const detail = cloudAnalysis.getDetail(deviceId, clipId);
    res.json({ analyzed: Boolean(detail), analysis: detail });
  });

  app.post('/api/cloud/:deviceId/analyze', (req, res) => {
    const cfg = cloudStore.getInternal();
    const body = req.body || {};
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    if (!deviceId) {
      return res.status(400).json({ error: 'A valid numeric V380 Device ID is required.' });
    }
    const isConfigured = Boolean(cfg.userId && cfg.accessToken);
    const hasLocalClips = Object.keys(cloudDownloads.getDownloadedCountsByDate(deviceId)).length > 0;
    const localOnly = Boolean(body.localOnly) || (!isConfigured && hasLocalClips);
    if (!localOnly && !isConfigured) {
      return res.status(400).json({ error: 'V380 Cloud Playback is not configured yet.' });
    }
    try {
      const job = cloudAnalysis.startAnalysisJob({
        deviceId,
        scope: body.scope || 'day',
        date: body.date || '',
        clips: Array.isArray(body.clips) ? body.clips : [],
        channel: Number(body.channel) || 0,
        sensitivity: body.sensitivity !== undefined ? body.sensitivity : 75,
        minSize: body.minSize !== undefined ? body.minSize : 10,
        zones: Array.isArray(body.zones) ? body.zones : [],
        zoneMode: body.zoneMode === 'exclude' ? 'exclude' : 'include',
        localOnly,
        forceReanalyze: Boolean(body.forceReanalyze),
        cloudConfig: cfg,
        cloudCache,
        cloudDownloads,
      });
      res.status(202).json({ ok: true, job });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Failed to start video analysis' });
    }
  });

  app.get('/api/cloud/analysis/status', (req, res) => {
    res.json({ job: cloudAnalysis.getJobStatus() });
  });

  app.post('/api/cloud/analysis/cancel', (req, res) => {
    const job = cloudAnalysis.cancelJob();
    res.json({ ok: true, job });
  });

  app.get('/api/cloud/:deviceId/clips/:clipId/video.mp4', async (req, res) => {
    const cfg = cloudStore.getInternal();
    const deviceId = String(req.params.deviceId || '').replace(/[^0-9]/g, '');
    const clipId = String(req.params.clipId || '').replace(/[^0-9]/g, '');
    if (!deviceId || !clipId) {
      return res.status(400).json({ error: 'Invalid deviceId or clipId.' });
    }
    try {
      const isSingleDownload = req.query.download === '1';
      // Always serve permanently downloaded local MP4 first (works offline & even if cloud token expired!)
      let mp4Path = cloudDownloads.getDownloadedFilePath(deviceId, clipId);

      if (!mp4Path) {
        if (!cfg.userId || !cfg.accessToken) {
          return res.status(400).json({ error: 'V380 Cloud Playback is not configured yet.' });
        }
        if (isSingleDownload) {
          const clipDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
          const timeLabel = typeof req.query.time === 'string' ? req.query.time.trim() : '';
          const recType = Number(req.query.recType) || 1;
          const outPath = cloudDownloads.buildTargetMp4Path({
            deviceId,
            clipId,
            date: clipDate,
            timeLabel,
            recType,
          });
          mp4Path = await cloudCache.downloadToPath({
            userId: cfg.userId,
            accessToken: cfg.accessToken,
            deviceId,
            clipId,
            recTime: Number(req.query.recTime) || 0,
            channel: Number(req.query.channel) || 0,
            streamHost: cfg.streamHost,
            streamPort: cfg.streamPort,
            outPath,
          });
          cloudDownloads.markDownloaded({
            deviceId,
            clipId,
            date: clipDate,
            timeLabel,
            recType,
            filePath: mp4Path,
          });
        } else {
          mp4Path = await cloudCache.getOrFetchMp4({
            userId: cfg.userId,
            accessToken: cfg.accessToken,
            deviceId,
            clipId,
            recTime: Number(req.query.recTime) || 0,
            channel: Number(req.query.channel) || 0,
            streamHost: cfg.streamHost,
            streamPort: cfg.streamPort,
          });
        }
      }

      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      if (isSingleDownload) {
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
    sendJson(ws, { type: 'cloud_download_status', job: cloudDownloads.getJobStatus() });
    sendJson(ws, { type: 'cloud_analysis_status', job: cloudAnalysis.getJobStatus() });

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

  cloudDownloads.on('job_status', (job) => {
    broadcastJson({ type: 'cloud_download_status', job });
  });

  cloudDownloads.on('clip_state', (payload) => {
    broadcastJson({ type: 'cloud_clip_state', ...payload });
  });

  cloudAnalysis.on('job_status', (job) => {
    broadcastJson({ type: 'cloud_analysis_status', job });
  });

  cloudAnalysis.on('clip_analysis', (payload) => {
    broadcastJson({ type: 'cloud_clip_analysis', ...payload });
  });

  const shutdown = () => {
    cloudDownloads.cancelJob();
    cloudAnalysis.cancelJob();
    manager.stopAll();
    for (const ws of wss.clients) {
      try { ws.terminate(); } catch {}
    }
    wss.close();
    server.close();
  };

  return { app, server, wss, store, motionStore, cloudStore, cloudCache, cloudDownloads, cloudAnalysis, manager, shutdown };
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
