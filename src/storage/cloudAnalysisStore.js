'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { Worker } = require('worker_threads');
const { listCloudDates, listCloudClips } = require('../v380/cloudPlayback');
const { analyzeVideoFile, normalizeSensitivity, normalizeMinSize, normalizeZones, buildZoneFingerprint, ANALYZER_VERSION } = require('../v380/videoAnalyzer');

const WORKER_SCRIPT = path.join(__dirname, '..', 'v380', 'videoAnalyzerWorker.js');

function getDefaultWorkerCount() {
  const cores = (os.cpus() || []).length || 4;
  return Math.max(2, Math.min(8, Math.floor(cores / 2)));
}

function sanitizeNum(v) {
  return String(v == null ? '' : v).replace(/[^0-9]/g, '');
}

/**
 * Persistent storage & background batch scanner for Cloud Playback Video Analysis.
 *  - Stores per-clip analysis summaries + detailed segment/frame coordinates under data/cloud_analysis/
 *  - Supports analyzing Selected clips, Selected Day, or All Dates (reuses locally downloaded MP4s when available!)
 *  - Streams live progress and per-clip analysis badges over EventEmitter -> WebSocket
 */
class CloudAnalysisStore extends EventEmitter {
  constructor(dataDir, { ffmpegPath = 'ffmpeg' } = {}) {
    super();
    this.dataDir = dataDir || path.join(process.cwd(), 'data');
    this.analysisDir = path.join(this.dataDir, 'cloud_analysis');
    this.indexPath = path.join(this.analysisDir, 'index.json');
    this.ffmpegPath = ffmpegPath;
    this.index = {}; // `${deviceId}:${clipId}` -> summary metadata
    this.job = null;
    this.jobCancelFlag = false;
    this.activeAbort = null;
    this.activeWorkers = new Set();
    this.indexDirty = false;
    this.lastIndexSaveTs = 0;
    this.lastEmitTs = 0;

    if (!fs.existsSync(this.analysisDir)) {
      fs.mkdirSync(this.analysisDir, { recursive: true });
    }
    this.loadIndex();
  }

  getClipKey(deviceId, clipId) {
    const dev = sanitizeNum(deviceId);
    const cid = sanitizeNum(clipId);
    if (!dev || !cid) return '';
    return `${dev}:${cid}`;
  }

  getDetailPath(deviceId, clipId) {
    const dev = sanitizeNum(deviceId);
    const cid = sanitizeNum(clipId);
    return path.join(this.analysisDir, `clip_${dev}_${cid}.json`);
  }

  loadIndex() {
    if (!fs.existsSync(this.indexPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
      this.index = raw && typeof raw === 'object' ? raw : {};
    } catch {
      this.index = {};
    }
  }

  saveIndex() {
    if (!fs.existsSync(this.analysisDir)) {
      fs.mkdirSync(this.analysisDir, { recursive: true });
    }
    const tmp = `${this.indexPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.index, null, 2), 'utf8');
    fs.renameSync(tmp, this.indexPath);
  }

  getSummary(deviceId, clipId) {
    const key = this.getClipKey(deviceId, clipId);
    return key ? this.index[key] || null : null;
  }

  getDetail(deviceId, clipId) {
    const detailPath = this.getDetailPath(deviceId, clipId);
    if (!fs.existsSync(detailPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(detailPath, 'utf8'));
    } catch {
      return null;
    }
  }

  saveAnalysis(deviceId, clipId, result, { deferIndexSave = false } = {}) {
    const dev = sanitizeNum(deviceId);
    const cid = Number(sanitizeNum(clipId));
    const key = this.getClipKey(dev, cid);
    if (!key) return null;

    const full = {
      deviceId: dev,
      clipId: cid,
      analyzedAt: Date.now(),
      ...result,
    };

    const detailPath = this.getDetailPath(dev, cid);
    const tmpDetail = `${detailPath}.tmp`;
    fs.writeFileSync(tmpDetail, JSON.stringify(full), 'utf8');
    fs.renameSync(tmpDetail, detailPath);

    const summary = {
      deviceId: dev,
      clipId: cid,
      analyzed: true,
      analyzedAt: full.analyzedAt,
      analyzerVersion: Number(full.analyzerVersion) || ANALYZER_VERSION,
      sensitivity: normalizeSensitivity(full.sensitivity),
      minSize: normalizeMinSize(full.minSize),
      zoneKey: full.zoneKey || 'full',
      hasMovement: Boolean(full.hasMovement),
      slowMovement: Boolean(full.slowMovement),
      movementCount: Number(full.movementCount) || 0,
      maxScore: Number(full.maxScore) || 0,
      durationSec: Number(full.durationSec) || 0,
    };
    this.index[key] = summary;
    if (deferIndexSave) {
      this.indexDirty = true;
      const now = Date.now();
      if (now - this.lastIndexSaveTs > 2000) {
        this.saveIndex();
        this.indexDirty = false;
        this.lastIndexSaveTs = now;
      }
    } else {
      this.saveIndex();
      this.indexDirty = false;
      this.lastIndexSaveTs = Date.now();
    }

    this.emit('clip_analysis', { ...summary, analysis: full });
    return full;
  }

  annotateClips(deviceId, clips) {
    const dev = sanitizeNum(deviceId);
    return (clips || []).map((c) => {
      const sum = this.getSummary(dev, c.id);
      if (!sum) {
        return {
          ...c,
          analyzed: false,
          hasMovement: false,
          slowMovement: false,
          movementCount: 0,
          maxScore: 0,
        };
      }
      return {
        ...c,
        analyzed: true,
        hasMovement: Boolean(sum.hasMovement),
        slowMovement: Boolean(sum.slowMovement),
        movementCount: Number(sum.movementCount) || 0,
        maxScore: Number(sum.maxScore) || 0,
      };
    });
  }

  getJobStatus() {
    if (!this.job) return { status: 'idle' };
    return { ...this.job, activeClipIds: Array.from(this.job.activeClipIds || []) };
  }

  emitJobStatus(force = false) {
    const now = Date.now();
    if (!force && now - this.lastEmitTs < 220) return;
    this.lastEmitTs = now;
    this.emit('job_status', this.getJobStatus());
  }

  isRunning() {
    return Boolean(this.job && (this.job.status === 'scanning' || this.job.status === 'analyzing'));
  }

  cancelJob() {
    if (!this.isRunning()) return this.getJobStatus();
    this.jobCancelFlag = true;
    this.job.cancelling = true;
    if (this.activeAbort) {
      try { this.activeAbort.abort(); } catch {}
    }
    for (const w of this.activeWorkers) {
      try { w.postMessage({ type: 'abort' }); } catch {}
    }
    this.emitJobStatus(true);
    return this.getJobStatus();
  }

  /**
   * Start a background video movement analysis job:
   *  - scope === 'selected': analyzes the explicitly provided clip objects/IDs
   *  - scope === 'day': analyzes all clips for `date` (YYYY-MM-DD)
   *  - scope === 'all': analyzes all clips across all available cloud dates
   */
  startAnalysisJob({
    deviceId,
    scope = 'day',
    date = '',
    clips = [],
    channel = 0,
    sensitivity = 75,
    minSize = 10,
    zones = [],
    zoneMode = 'include',
    localOnly = false,
    forceReanalyze = false,
    cloudConfig,
    cloudCache,
    cloudDownloads,
    concurrency = 0,
  }) {
    const dev = sanitizeNum(deviceId);
    if (!dev) throw new Error('A valid numeric V380 Device ID is required.');
    const hasCloudAuth = Boolean(cloudConfig && cloudConfig.userId && cloudConfig.accessToken);
    const hasLocalClips = Boolean(cloudDownloads && Object.keys(cloudDownloads.getDownloadedCountsByDate(dev)).length > 0);
    const effectiveLocalOnly = Boolean(localOnly) || (!hasCloudAuth && hasLocalClips);
    if (!effectiveLocalOnly && !hasCloudAuth) {
      throw new Error('V380 Cloud Playback is not configured yet.');
    }
    if (this.isRunning()) {
      throw new Error('A video analysis job is already running. Stop it first or wait for it to finish.');
    }

    const cleanScope = scope === 'all' ? 'all' : scope === 'selected' ? 'selected' : 'day';
    const cleanDate = String(date || '').trim();
    if (cleanScope === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      throw new Error('A valid date (YYYY-MM-DD) is required to analyze a day.');
    }
    if (cleanScope === 'selected' && (!Array.isArray(clips) || clips.length === 0)) {
      throw new Error('Select at least one recording to analyze.');
    }

    const cleanSens = normalizeSensitivity(sensitivity);
    const cleanMinSize = normalizeMinSize(minSize);
    const cleanZones = normalizeZones(zones);
    const cleanZoneMode = zoneMode === 'exclude' ? 'exclude' : 'include';
    const zoneKey = buildZoneFingerprint(cleanZones, cleanZoneMode);
    const workerCount = Math.max(1, Math.min(8, Number(concurrency) || getDefaultWorkerCount()));
    this.jobCancelFlag = false;
    this.activeAbort = new AbortController();

    this.job = {
      id: `an_${Date.now().toString(36)}`,
      deviceId: dev,
      scope: cleanScope,
      targetDate: cleanDate || null,
      sensitivity: cleanSens,
      minSize: cleanMinSize,
      localOnly: effectiveLocalOnly,
      workers: workerCount,
      zoneMode: cleanZoneMode,
      zoneCount: cleanZones.length,
      zoneKey,
      status: 'scanning',
      cancelling: false,
      totalDates: cleanScope === 'day' ? 1 : 0,
      completedDates: 0,
      currentDate: cleanDate || '',
      totalClips: Array.isArray(clips) ? clips.length : 0,
      analyzedClips: 0,
      skippedClips: 0,
      skippedNotDownloaded: 0,
      localClips: 0,
      cloudClips: 0,
      movementFoundClips: 0,
      failedClips: 0,
      activeClipIds: new Set(),
      startedAt: Date.now(),
      finishedAt: null,
      lastError: '',
    };

    this.emitJobStatus(true);

    this._runJob({
      deviceId: dev,
      scope: cleanScope,
      date: cleanDate,
      selectedClips: clips,
      channel: Number(channel) || 0,
      sensitivity: cleanSens,
      minSize: cleanMinSize,
      zones: cleanZones,
      zoneMode: cleanZoneMode,
      zoneKey,
      localOnly: effectiveLocalOnly,
      forceReanalyze: Boolean(forceReanalyze),
      cloudConfig,
      cloudCache,
      cloudDownloads,
      concurrency: workerCount,
    }).catch((err) => {
      if (this.indexDirty) {
        try { this.saveIndex(); this.indexDirty = false; } catch {}
      }
      if (this.job) {
        this.job.status = 'error';
        this.job.lastError = err.message || 'Video analysis failed';
        this.job.finishedAt = Date.now();
        this.job.activeClipIds.clear();
        this.emitJobStatus(true);
      }
    });

    return this.getJobStatus();
  }

  async _runJob({
    deviceId,
    scope,
    date,
    selectedClips,
    channel,
    sensitivity,
    minSize,
    zones,
    zoneMode,
    zoneKey,
    localOnly,
    forceReanalyze,
    cloudConfig,
    cloudCache,
    cloudDownloads,
    concurrency,
  }) {
    const job = this.job;
    const queue = [];

    if (scope === 'selected' || (scope === 'day' && Array.isArray(selectedClips) && selectedClips.length > 0)) {
      for (const c of selectedClips) {
        if (!c || !c.id) continue;
        queue.push({
          id: Number(c.id),
          recTime: Number(c.recTime) || 0,
          channel: Number(c.channel) || channel,
          date: c.date || date || '',
          timeLabel: c.timeLabel || '',
        });
      }
      job.totalDates = 1;
      job.totalClips = queue.length;
    } else if (localOnly && cloudDownloads) {
      // Zero network calls in Local Only mode: read downloaded clips directly off local disk!
      const localList = cloudDownloads.listDownloadedClips(deviceId, scope === 'day' ? date : '');
      const dateSet = new Set();
      for (const c of localList) {
        if (c.date) dateSet.add(c.date);
        queue.push(c);
      }
      job.totalDates = scope === 'day' ? 1 : dateSet.size;
      job.totalClips = queue.length;
    } else {
      const localDateCounts = cloudDownloads ? cloudDownloads.getDownloadedCountsByDate(deviceId) : {};
      const localDates = Object.keys(localDateCounts);
      let datesToScan = [];
      if (scope === 'day') {
        datesToScan = [date];
      } else {
        const dateSet = new Set(localDates);
        if (cloudConfig && cloudConfig.userId && cloudConfig.accessToken) {
          try {
            const dates = await listCloudDates({
              userId: cloudConfig.userId,
              accessToken: cloudConfig.accessToken,
              deviceId,
              listHost: cloudConfig.listHost,
              channel,
            });
            for (const d of dates || []) {
              if (d && d.date) dateSet.add(d.date);
            }
          } catch (err) {
            if (dateSet.size === 0) throw err;
            job.lastError = `Cloud dates unavailable (${err.message}); scanning local archive`;
          }
        }
        datesToScan = Array.from(dateSet).sort((a, b) => String(b).localeCompare(String(a)));
      }
      job.totalDates = datesToScan.length;
      for (const d of datesToScan) {
        if (this.jobCancelFlag) break;
        job.currentDate = d;
        this.emitJobStatus(true);
        const seenIds = new Set();
        if (cloudConfig && cloudConfig.userId && cloudConfig.accessToken) {
          try {
            const listed = await listCloudClips({
              userId: cloudConfig.userId,
              accessToken: cloudConfig.accessToken,
              deviceId,
              date: d,
              listHost: cloudConfig.listHost,
              channel,
            });
            const list = Array.isArray(listed.clips) ? listed.clips : [];
            for (const clip of list) {
              seenIds.add(Number(clip.id));
              queue.push({ ...clip, date: clip.date || d });
            }
          } catch (err) {
            if (!localDateCounts[d]) {
              job.lastError = `Date ${d}: ${err.message}`;
            }
          }
        }
        if (cloudDownloads) {
          const localForDate = cloudDownloads.listDownloadedClips(deviceId, d);
          for (const lc of localForDate) {
            if (seenIds.has(Number(lc.id))) continue;
            seenIds.add(Number(lc.id));
            queue.push(lc);
          }
        }
        job.totalClips = queue.length;
        this.emitJobStatus(true);
      }
    }

    if (this.jobCancelFlag) {
      job.status = 'cancelled';
      job.cancelling = false;
      job.finishedAt = Date.now();
      job.activeClipIds.clear();
      this.emitJobStatus(true);
      return;
    }

    if (queue.length === 0) {
      job.status = 'completed';
      job.finishedAt = Date.now();
      this.emitJobStatus(true);
      return;
    }

    const nWorkers = Math.min(concurrency, Math.max(1, queue.length));
    job.workers = nWorkers;
    job.status = 'analyzing';
    this.emitJobStatus(true);

    // Semaphore limiting concurrent cloud TCP downloads to 2 while allowing up to 8 local CPU workers!
    let cloudInFlight = 0;
    const cloudWaiters = [];
    const withCloudSlot = async (fn) => {
      if (cloudInFlight >= 2) {
        await new Promise((r) => cloudWaiters.push(r));
      }
      cloudInFlight += 1;
      try {
        return await fn();
      } finally {
        cloudInFlight -= 1;
        const next = cloudWaiters.shift();
        if (next) next();
      }
    };

    let msgSeq = 1;
    let cursor = 0;
    const runWorkerLoop = async () => {
      let thread = null;
      const ensureThread = () => {
        if (thread) return thread;
        thread = new Worker(WORKER_SCRIPT);
        this.activeWorkers.add(thread);
        return thread;
      };
      const runInThread = (mp4Path) =>
        new Promise((resolve, reject) => {
          const w = ensureThread();
          const id = msgSeq++;
          const onMsg = (msg) => {
            if (!msg || msg.id !== id) return;
            cleanup();
            if (msg.ok) resolve(msg.result);
            else reject(new Error(msg.error || 'Video analysis failed'));
          };
          const onErr = (err) => {
            cleanup();
            reject(err);
          };
          const onExit = (code) => {
            cleanup();
            reject(new Error(`Analyzer worker exited (${code})`));
          };
          const cleanup = () => {
            w.off('message', onMsg);
            w.off('error', onErr);
            w.off('exit', onExit);
          };
          w.on('message', onMsg);
          w.on('error', onErr);
          w.on('exit', onExit);
          w.postMessage({
            type: 'analyze',
            id,
            mp4Path,
            ffmpegPath: this.ffmpegPath,
            sensitivity,
            minSize,
            zones,
            zoneMode,
          });
        });

      try {
        while (!this.jobCancelFlag) {
          const idx = cursor++;
          if (idx >= queue.length) break;
          const clip = queue[idx];
          job.currentDate = clip.date || job.currentDate;

          const existing = this.getSummary(deviceId, clip.id);
          if (
            !forceReanalyze &&
            existing &&
            (Number(existing.analyzerVersion) || 1) === ANALYZER_VERSION &&
            normalizeSensitivity(existing.sensitivity) === sensitivity &&
            normalizeMinSize(existing.minSize) === minSize &&
            (existing.zoneKey || 'full') === zoneKey
          ) {
            job.skippedClips += 1;
            if (existing.hasMovement) job.movementFoundClips += 1;
            this.emitJobStatus(false);
            continue;
          }

          // Check permanently downloaded local disk first (zero cloud traffic!)
          let mp4Path = clip.filePath || (cloudDownloads ? cloudDownloads.getDownloadedFilePath(deviceId, clip.id) : null);
          const isLocal = Boolean(mp4Path);

          if (!isLocal && localOnly) {
            job.skippedClips += 1;
            job.skippedNotDownloaded += 1;
            this.emitJobStatus(false);
            continue;
          }

          job.activeClipIds.add(clip.id);
          this.emitJobStatus(false);

          try {
            if (!mp4Path) {
              mp4Path = await withCloudSlot(() =>
                cloudCache.getOrFetchMp4({
                  userId: cloudConfig.userId,
                  accessToken: cloudConfig.accessToken,
                  deviceId,
                  clipId: clip.id,
                  recTime: clip.recTime,
                  channel: clip.channel ?? channel,
                  streamHost: cloudConfig.streamHost,
                  streamPort: cloudConfig.streamPort,
                })
              );
            }
            if (this.jobCancelFlag) break;

            const result = await runInThread(mp4Path);
            this.saveAnalysis(deviceId, clip.id, result, { deferIndexSave: queue.length > 3 });
            job.analyzedClips += 1;
            if (isLocal) job.localClips += 1;
            else job.cloudClips += 1;
            if (result.hasMovement) job.movementFoundClips += 1;
          } catch (err) {
            if (!this.jobCancelFlag) {
              job.failedClips += 1;
              job.lastError = `Clip ${clip.timeLabel || clip.id}: ${err.message}`;
            }
          } finally {
            job.activeClipIds.delete(clip.id);
            this.emitJobStatus(false);
          }
        }
      } finally {
        if (thread) {
          this.activeWorkers.delete(thread);
          try { await thread.terminate(); } catch {}
        }
      }
    };

    const workers = [];
    for (let i = 0; i < nWorkers; i++) workers.push(runWorkerLoop());
    await Promise.all(workers);

    if (this.indexDirty) {
      try {
        this.saveIndex();
        this.indexDirty = false;
        this.lastIndexSaveTs = Date.now();
      } catch {}
    }

    job.activeClipIds.clear();
    job.cancelling = false;
    job.status = this.jobCancelFlag ? 'cancelled' : 'completed';
    job.finishedAt = Date.now();
    this.emitJobStatus(true);
  }
}

module.exports = { CloudAnalysisStore };
