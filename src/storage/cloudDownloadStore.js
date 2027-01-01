'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { listCloudDates, listCloudClips } = require('../v380/cloudPlayback');

function sanitizeNum(v) {
  return String(v == null ? '' : v).replace(/[^0-9]/g, '');
}

function sanitizeDate(d) {
  const s = String(d || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : 'unknown-date';
}

function sanitizeTimeForFile(t) {
  const digits = String(t || '').replace(/[^0-9]/g, '');
  return digits.padStart(6, '0').slice(0, 6);
}

function formatSizeMb(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)}M`;
  return `${Math.max(1, Math.round(n / 1024))}K`;
}

function buildHourlySummary(clips) {
  const hourly = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    total: 0,
    events: 0,
    continuous: 0,
  }));
  for (const c of clips || []) {
    const h = Number(c.hour);
    if (Number.isInteger(h) && h >= 0 && h < 24) {
      hourly[h].total += 1;
      if (Number(c.recType) === 3) hourly[h].events += 1;
      else hourly[h].continuous += 1;
    }
  }
  return hourly;
}

/**
 * Persistent local archive & watch-state tracker for V380 Cloud Playback recordings.
 *  - Permanently saves downloaded MP4 clips under data/cloud_downloads/<deviceId>/<YYYY-MM-DD>/
 *  - Tracks both Downloaded and Viewed status in data/cloud_downloads/state.json
 *  - Orchestrates resumable, cancellable background bulk downloads (selected day OR all available dates)
 */
class CloudDownloadStore extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dataDir = dataDir || path.join(process.cwd(), 'data');
    this.downloadsDir = path.join(this.dataDir, 'cloud_downloads');
    this.statePath = path.join(this.downloadsDir, 'state.json');
    this.state = { viewed: {}, downloaded: {}, favorites: {} };
    this.job = null;
    this.jobCancelFlag = false;
    this.lastEmitTs = 0;

    if (!fs.existsSync(this.downloadsDir)) {
      fs.mkdirSync(this.downloadsDir, { recursive: true });
    }
    this.load();
  }

  getClipKey(deviceId, clipId) {
    const dev = sanitizeNum(deviceId);
    const cid = sanitizeNum(clipId);
    if (!dev || !cid) return '';
    return `${dev}:${cid}`;
  }

  load() {
    if (!fs.existsSync(this.statePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      this.state = {
        viewed: raw && typeof raw.viewed === 'object' && raw.viewed ? raw.viewed : {},
        downloaded: raw && typeof raw.downloaded === 'object' && raw.downloaded ? raw.downloaded : {},
        favorites: raw && typeof raw.favorites === 'object' && raw.favorites ? raw.favorites : {},
      };
    } catch {
      this.state = { viewed: {}, downloaded: {}, favorites: {} };
    }
  }

  save() {
    if (!fs.existsSync(this.downloadsDir)) {
      fs.mkdirSync(this.downloadsDir, { recursive: true });
    }
    const tmp = `${this.statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.statePath);
  }

  getDeviceDir(deviceId) {
    const dev = sanitizeNum(deviceId);
    return path.join(this.downloadsDir, dev || 'unknown');
  }

  buildTargetMp4Path({ deviceId, clipId, date, timeLabel, recType }) {
    const dev = sanitizeNum(deviceId);
    const cid = sanitizeNum(clipId);
    if (!dev || !cid) throw new Error('Invalid deviceId or clipId');
    const safeDate = sanitizeDate(date);
    const safeTime = sanitizeTimeForFile(timeLabel);
    const tag = Number(recType) === 3 ? 'event' : 'cont';
    const dayDir = path.join(this.downloadsDir, dev, safeDate);
    if (!fs.existsSync(dayDir)) {
      fs.mkdirSync(dayDir, { recursive: true });
    }
    return path.join(dayDir, `V380_${dev}_${safeDate}_${safeTime}_${tag}_${cid}.mp4`);
  }

  getDownloadedFilePath(deviceId, clipId) {
    const key = this.getClipKey(deviceId, clipId);
    if (!key) return null;
    const entry = this.state.downloaded[key];
    if (!entry || !entry.relPath) return null;
    const abs = path.join(this.downloadsDir, entry.relPath);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).size > 500) {
        return abs;
      }
    } catch {
      // ignore
    }
    // File removed externally from disk -> prune stale record
    delete this.state.downloaded[key];
    try { this.save(); } catch {}
    return null;
  }

  isDownloaded(deviceId, clipId) {
    return Boolean(this.getDownloadedFilePath(deviceId, clipId));
  }

  isViewed(deviceId, clipId) {
    const key = this.getClipKey(deviceId, clipId);
    return Boolean(key && this.state.viewed[key]);
  }

  isFavorite(deviceId, clipId) {
    const key = this.getClipKey(deviceId, clipId);
    return Boolean(key && this.state.favorites[key]);
  }

  markDownloaded({ deviceId, clipId, date, timeLabel, recType, filePath }) {
    const dev = sanitizeNum(deviceId);
    const cid = Number(sanitizeNum(clipId));
    const key = this.getClipKey(dev, cid);
    if (!key || !filePath || !fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    const relPath = path.relative(this.downloadsDir, filePath).replace(/\\/g, '/');
    const rec = {
      deviceId: dev,
      clipId: cid,
      date: sanitizeDate(date),
      timeLabel: String(timeLabel || ''),
      recType: Number(recType) || 1,
      relPath,
      sizeBytes: stat.size,
      downloadedAt: Date.now(),
    };
    this.state.downloaded[key] = rec;
    this.save();
    this.emit('clip_state', {
      deviceId: dev,
      clipId: cid,
      date: rec.date,
      downloaded: true,
      viewed: this.isViewed(dev, cid),
      favorite: this.isFavorite(dev, cid),
    });
    return rec;
  }

  markViewed(deviceId, clipId, viewed = true) {
    const dev = sanitizeNum(deviceId);
    const cid = Number(sanitizeNum(clipId));
    const key = this.getClipKey(dev, cid);
    if (!key) return null;
    if (viewed) {
      this.state.viewed[key] = Date.now();
    } else {
      delete this.state.viewed[key];
    }
    this.save();
    const payload = {
      deviceId: dev,
      clipId: cid,
      downloaded: this.isDownloaded(dev, cid),
      viewed: Boolean(viewed),
      favorite: this.isFavorite(dev, cid),
    };
    this.emit('clip_state', payload);
    return payload;
  }

  setFavorite(deviceId, clipId, favorite = true, meta = {}) {
    const dev = sanitizeNum(deviceId);
    const cid = Number(sanitizeNum(clipId));
    const key = this.getClipKey(dev, cid);
    if (!key) return null;
    const dl = this.state.downloaded[key] || null;
    const prev = this.state.favorites[key] || null;
    const cleanMeta = meta && typeof meta === 'object' ? meta : {};

    let favRecord = null;
    if (favorite) {
      const dateRaw = cleanMeta.date || (dl && dl.date) || (prev && prev.date) || '';
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(dateRaw)) ? String(dateRaw) : '';
      const timeLabel = String(cleanMeta.timeLabel || (dl && dl.timeLabel) || (prev && prev.timeLabel) || '00:00:00');
      const hour = Number.isInteger(Number(cleanMeta.hour))
        ? Math.max(0, Math.min(23, Number(cleanMeta.hour)))
        : Math.max(0, Math.min(23, Number(timeLabel.slice(0, 2)) || 0));
      const recType = Number(cleanMeta.recType || (dl && dl.recType) || (prev && prev.recType) || 1);
      const sizeBytes = Number(cleanMeta.sizeBytes || (dl && dl.sizeBytes) || (prev && prev.sizeBytes) || 0);
      favRecord = {
        deviceId: dev,
        clipId: cid,
        channel: Number(cleanMeta.channel || (prev && prev.channel) || 0),
        date,
        timeLabel,
        hour,
        recTime: Number(cleanMeta.recTime || (prev && prev.recTime) || 0),
        durationSec: Number(cleanMeta.durationSec || (prev && prev.durationSec) || 0),
        recType,
        recTypeLabel: String(cleanMeta.recTypeLabel || (recType === 3 ? 'Motion / Event' : 'Continuous')),
        sizeBytes,
        sizeLabel: String(cleanMeta.sizeLabel || (sizeBytes > 0 ? formatSizeMb(sizeBytes) : '') || (prev && prev.sizeLabel) || ''),
        favoritedAt: (prev && prev.favoritedAt) || Date.now(),
      };
      this.state.favorites[key] = favRecord;
    } else {
      delete this.state.favorites[key];
    }

    this.save();
    const payload = {
      deviceId: dev,
      clipId: cid,
      date: (favRecord && favRecord.date) || (dl && dl.date) || (prev && prev.date) || '',
      downloaded: this.isDownloaded(dev, cid),
      viewed: this.isViewed(dev, cid),
      favorite: Boolean(favorite),
    };
    this.emit('clip_state', payload);
    return payload;
  }

  listFavorites(deviceId = '') {
    const devFilter = sanitizeNum(deviceId);
    const out = [];
    for (const entry of Object.values(this.state.favorites)) {
      if (!entry || !entry.deviceId || !entry.clipId) continue;
      const dev = sanitizeNum(entry.deviceId);
      if (devFilter && dev !== devFilter) continue;
      const cid = Number(entry.clipId);
      const dlPath = this.getDownloadedFilePath(dev, cid);
      const downloaded = Boolean(dlPath);
      let sizeBytes = Number(entry.sizeBytes) || 0;
      if (dlPath) {
        try {
          sizeBytes = fs.statSync(dlPath).size;
        } catch {}
      }
      const timeLabel = String(entry.timeLabel || '00:00:00');
      const hour = Number.isInteger(Number(entry.hour))
        ? Math.max(0, Math.min(23, Number(entry.hour)))
        : Math.max(0, Math.min(23, Number(timeLabel.slice(0, 2)) || 0));
      const recType = Number(entry.recType) || 1;
      out.push({
        id: cid,
        deviceId: dev,
        channel: Number(entry.channel) || 0,
        date: entry.date || '',
        timeLabel,
        hour,
        recTime: Number(entry.recTime) || 0,
        durationSec: Number(entry.durationSec) || 0,
        recType,
        recTypeLabel: entry.recTypeLabel || (recType === 3 ? 'Motion / Event' : 'Continuous'),
        sizeBytes,
        sizeLabel: sizeBytes > 0 ? formatSizeMb(sizeBytes) : String(entry.sizeLabel || ''),
        downloaded,
        viewed: this.isViewed(dev, cid),
        favorite: true,
        favoritedAt: Number(entry.favoritedAt) || 0,
        localOnly: downloaded && !(Number(entry.recTime) > 0),
      });
    }
    out.sort(
      (a, b) =>
        (b.favoritedAt || 0) - (a.favoritedAt || 0) ||
        `${b.date} ${b.timeLabel}`.localeCompare(`${a.date} ${a.timeLabel}`) ||
        b.id - a.id
    );
    return out;
  }

  getFavoriteCount(deviceId = '') {
    const devFilter = sanitizeNum(deviceId);
    let count = 0;
    for (const entry of Object.values(this.state.favorites)) {
      if (!entry || !entry.deviceId || !entry.clipId) continue;
      if (devFilter && sanitizeNum(entry.deviceId) !== devFilter) continue;
      count += 1;
    }
    return count;
  }

  getDownloadedCountsByDate(deviceId) {
    const dev = sanitizeNum(deviceId);
    if (!dev) return {};
    this.syncDeviceFromDisk(dev);
    const counts = {};
    let dirty = false;
    for (const [key, entry] of Object.entries(this.state.downloaded)) {
      if (!entry || entry.deviceId !== dev) continue;
      const abs = entry.relPath ? path.join(this.downloadsDir, entry.relPath) : '';
      let exists = false;
      try {
        exists = Boolean(abs && fs.existsSync(abs) && fs.statSync(abs).size > 500);
      } catch {
        exists = false;
      }
      if (!exists) {
        delete this.state.downloaded[key];
        dirty = true;
        continue;
      }
      const d = entry.date || 'unknown-date';
      counts[d] = (counts[d] || 0) + 1;
    }
    if (dirty) {
      try { this.save(); } catch {}
    }
    return counts;
  }

  /**
   * Self-healing scan of data/cloud_downloads/<deviceId>/<YYYY-MM-DD>/*.mp4:
   * registers any valid MP4 clip on disk that is missing from state.json.
   */
  syncDeviceFromDisk(deviceId) {
    const dev = sanitizeNum(deviceId);
    if (!dev) return;
    const devDir = path.join(this.downloadsDir, dev);
    if (!fs.existsSync(devDir)) return;

    let added = false;
    let dateDirs = [];
    try {
      dateDirs = fs.readdirSync(devDir);
    } catch {
      return;
    }

    const nameRe = /^V380_(\d+)_(\d{4}-\d{2}-\d{2})_(\d{6})_(event|cont)_(\d+)\.mp4$/i;
    for (const dName of dateDirs) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dName)) continue;
      const dayDir = path.join(devDir, dName);
      let stDir;
      try {
        stDir = fs.statSync(dayDir);
      } catch {
        continue;
      }
      if (!stDir.isDirectory()) continue;

      let files = [];
      try {
        files = fs.readdirSync(dayDir);
      } catch {
        continue;
      }
      for (const fname of files) {
        if (!fname.toLowerCase().endsWith('.mp4')) continue;
        const m = nameRe.exec(fname);
        if (!m) continue;
        const fileDev = sanitizeNum(m[1]);
        const fileDate = m[2];
        const hhmmss = m[3];
        const recType = m[4].toLowerCase() === 'event' ? 3 : 1;
        const cid = Number(m[5]);
        if (fileDev !== dev || !cid) continue;
        const key = this.getClipKey(dev, cid);
        if (!key || this.state.downloaded[key]) continue;

        const abs = path.join(dayDir, fname);
        let st;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        if (st.size <= 500) continue;

        const relPath = path.relative(this.downloadsDir, abs).replace(/\\/g, '/');
        const timeLabel = `${hhmmss.slice(0, 2)}:${hhmmss.slice(2, 4)}:${hhmmss.slice(4, 6)}`;
        this.state.downloaded[key] = {
          deviceId: dev,
          clipId: cid,
          date: fileDate,
          timeLabel,
          recType,
          relPath,
          sizeBytes: st.size,
          downloadedAt: Math.round(st.mtimeMs || Date.now()),
        };
        added = true;
      }
    }

    if (added) {
      try { this.save(); } catch {}
    }
  }

  listDownloadedDevices() {
    const devSet = new Set();
    for (const entry of Object.values(this.state.downloaded)) {
      if (entry && entry.deviceId) devSet.add(sanitizeNum(entry.deviceId));
    }
    try {
      if (fs.existsSync(this.downloadsDir)) {
        for (const name of fs.readdirSync(this.downloadsDir)) {
          if (!/^\d+$/.test(name)) continue;
          const p = path.join(this.downloadsDir, name);
          if (fs.statSync(p).isDirectory()) devSet.add(name);
        }
      }
    } catch {
      // ignore
    }

    const out = [];
    for (const dev of devSet) {
      const counts = this.getDownloadedCountsByDate(dev);
      const dates = Object.keys(counts);
      if (dates.length === 0) continue;
      const clipCount = Object.values(counts).reduce((sum, n) => sum + n, 0);
      out.push({ deviceId: dev, clipCount, dateCount: dates.length });
    }
    out.sort((a, b) => b.clipCount - a.clipCount || a.deviceId.localeCompare(b.deviceId));
    return out;
  }

  listDownloadedClips(deviceId, date = '') {
    const dev = sanitizeNum(deviceId);
    if (!dev) return [];
    this.syncDeviceFromDisk(dev);
    const filterDate = String(date || '').trim();
    const out = [];
    for (const entry of Object.values(this.state.downloaded)) {
      if (!entry || entry.deviceId !== dev) continue;
      if (filterDate && entry.date !== filterDate) continue;
      const abs = entry.relPath ? path.join(this.downloadsDir, entry.relPath) : '';
      let sizeBytes = Number(entry.sizeBytes) || 0;
      try {
        if (!abs || !fs.existsSync(abs)) continue;
        const st = fs.statSync(abs);
        if (st.size <= 500) continue;
        sizeBytes = st.size;
      } catch {
        continue;
      }
      const cid = Number(entry.clipId);
      const timeLabel = String(entry.timeLabel || '00:00:00');
      const hour = Math.max(0, Math.min(23, Number(timeLabel.slice(0, 2)) || 0));
      const recType = Number(entry.recType) || 1;
      out.push({
        id: cid,
        deviceId: Number(dev) || dev,
        channel: 0,
        date: entry.date || '',
        timeLabel,
        hour,
        recTime: 0,
        durationSec: 0,
        recType,
        recTypeLabel: recType === 3 ? 'Motion / Event' : 'Continuous',
        sizeBytes,
        sizeLabel: formatSizeMb(sizeBytes),
        downloaded: true,
        viewed: this.isViewed(dev, cid),
        favorite: this.isFavorite(dev, cid),
        localOnly: true,
        filePath: abs,
      });
    }
    out.sort((a, b) => `${b.date} ${b.timeLabel}`.localeCompare(`${a.date} ${a.timeLabel}`) || b.id - a.id);
    return out;
  }

  annotateClips(deviceId, clips) {
    const dev = sanitizeNum(deviceId);
    let dirty = false;
    const out = (clips || []).map((c) => {
      const key = this.getClipKey(dev, c.id);
      let downloaded = false;
      const entry = key ? this.state.downloaded[key] : null;
      if (entry && entry.relPath) {
        const abs = path.join(this.downloadsDir, entry.relPath);
        try {
          downloaded = fs.existsSync(abs) && fs.statSync(abs).size > 500;
        } catch {
          downloaded = false;
        }
        if (!downloaded) {
          delete this.state.downloaded[key];
          dirty = true;
        }
      }
      const viewed = Boolean(key && this.state.viewed[key]);
      const favorite = Boolean(key && this.state.favorites[key]);
      return { ...c, downloaded, viewed, favorite };
    });
    if (dirty) {
      try { this.save(); } catch {}
    }
    return out;
  }

  getJobStatus() {
    if (!this.job) {
      return { status: 'idle', downloadsDir: this.downloadsDir };
    }
    return { ...this.job, activeClipIds: Array.from(this.job.activeClipIds || []) };
  }

  emitJobStatus(force = false) {
    const now = Date.now();
    if (!force && now - this.lastEmitTs < 250) return;
    this.lastEmitTs = now;
    this.emit('job_status', this.getJobStatus());
  }

  isRunning() {
    return Boolean(this.job && (this.job.status === 'scanning' || this.job.status === 'downloading'));
  }

  cancelJob() {
    if (!this.isRunning()) return this.getJobStatus();
    this.jobCancelFlag = true;
    this.job.cancelling = true;
    this.emitJobStatus(true);
    return this.getJobStatus();
  }

  /**
   * Start a resumable background bulk download of Cloud Playback recordings.
   *  - scope === 'day': downloads every clip for `date` (YYYY-MM-DD)
   *  - scope === 'all': enumerates every available date for the device and downloads ALL clips
   */
  startBulkDownload({
    deviceId,
    scope = 'day',
    date = '',
    channel = 0,
    cloudConfig,
    cloudCache,
    concurrency = 3,
  }) {
    const dev = sanitizeNum(deviceId);
    if (!dev) throw new Error('A valid numeric V380 Device ID is required.');
    if (!cloudConfig || !cloudConfig.userId || !cloudConfig.accessToken) {
      throw new Error('V380 Cloud Playback is not configured yet.');
    }
    if (this.isRunning()) {
      throw new Error('A bulk cloud download is already in progress. Stop it first or wait for it to finish.');
    }
    const cleanScope = scope === 'all' ? 'all' : 'day';
    const cleanDate = cleanScope === 'day' ? String(date || '').trim() : '';
    if (cleanScope === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      throw new Error('A valid date (YYYY-MM-DD) is required for Download Day.');
    }

    this.jobCancelFlag = false;
    this.job = {
      id: `dl_${Date.now().toString(36)}`,
      deviceId: dev,
      scope: cleanScope,
      targetDate: cleanDate || null,
      status: 'scanning',
      cancelling: false,
      totalDates: cleanScope === 'day' ? 1 : 0,
      completedDates: 0,
      currentDate: cleanDate || '',
      totalClips: 0,
      completedClips: 0,
      skippedClips: 0,
      failedClips: 0,
      activeClipIds: new Set(),
      saveDir: cleanScope === 'day' ? path.join(this.downloadsDir, dev, cleanDate) : path.join(this.downloadsDir, dev),
      startedAt: Date.now(),
      finishedAt: null,
      lastError: '',
    };

    this.emitJobStatus(true);

    // Run asynchronously in the background
    this._runBulkJob({
      deviceId: dev,
      scope: cleanScope,
      date: cleanDate,
      channel: Number(channel) || 0,
      cloudConfig,
      cloudCache,
      concurrency: Math.max(1, Math.min(4, Number(concurrency) || 3)),
    }).catch((err) => {
      if (this.job) {
        this.job.status = 'error';
        this.job.lastError = err.message || 'Bulk download failed';
        this.job.finishedAt = Date.now();
        this.job.activeClipIds.clear();
        this.emitJobStatus(true);
      }
    });

    return this.getJobStatus();
  }

  async _runBulkJob({ deviceId, scope, date, channel, cloudConfig, cloudCache, concurrency }) {
    const job = this.job;
    let datesToFetch = [];

    if (scope === 'day') {
      datesToFetch = [date];
    } else {
      const dates = await listCloudDates({
        userId: cloudConfig.userId,
        accessToken: cloudConfig.accessToken,
        deviceId,
        listHost: cloudConfig.listHost,
        channel,
      });
      datesToFetch = (dates || []).map((d) => d.date).filter(Boolean);
    }

    job.totalDates = datesToFetch.length;
    if (datesToFetch.length === 0) {
      job.status = 'completed';
      job.finishedAt = Date.now();
      this.emitJobStatus(true);
      return;
    }

    // Collect clip manifests for each date (scanning phase)
    const queue = [];
    for (let i = 0; i < datesToFetch.length; i++) {
      if (this.jobCancelFlag) break;
      const d = datesToFetch[i];
      job.currentDate = d;
      this.emitJobStatus(true);
      try {
        const listed = await listCloudClips({
          userId: cloudConfig.userId,
          accessToken: cloudConfig.accessToken,
          deviceId,
          date: d,
          listHost: cloudConfig.listHost,
          channel,
        });
        const clips = Array.isArray(listed.clips) ? listed.clips : [];
        // Download chronologically oldest -> newest within each day
        const chronological = [...clips].reverse();
        for (const clip of chronological) {
          queue.push({ ...clip, date: clip.date || d });
        }
        job.totalClips = queue.length;
        this.emitJobStatus(true);
      } catch (err) {
        job.lastError = `Date ${d}: ${err.message}`;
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

    job.status = 'downloading';
    this.emitJobStatus(true);

    // Track per-date completion cleanly
    const remainingPerDate = new Map();
    for (const item of queue) {
      remainingPerDate.set(item.date, (remainingPerDate.get(item.date) || 0) + 1);
    }
    const markDateProgress = (d) => {
      const rem = (remainingPerDate.get(d) || 1) - 1;
      remainingPerDate.set(d, rem);
      if (rem === 0) job.completedDates += 1;
    };

    let cursor = 0;
    const worker = async () => {
      while (!this.jobCancelFlag) {
        const idx = cursor++;
        if (idx >= queue.length) break;
        const clip = queue[idx];
        job.currentDate = clip.date;

        if (this.isDownloaded(deviceId, clip.id)) {
          job.skippedClips += 1;
          markDateProgress(clip.date);
          this.emitJobStatus(false);
          continue;
        }

        job.activeClipIds.add(clip.id);
        this.emitJobStatus(false);

        const outPath = this.buildTargetMp4Path({
          deviceId,
          clipId: clip.id,
          date: clip.date,
          timeLabel: clip.timeLabel,
          recType: clip.recType,
        });

        let ok = false;
        let lastErr = null;
        for (let attempt = 0; attempt < 2 && !this.jobCancelFlag; attempt++) {
          try {
            await cloudCache.downloadToPath({
              userId: cloudConfig.userId,
              accessToken: cloudConfig.accessToken,
              deviceId,
              clipId: clip.id,
              recTime: clip.recTime,
              channel: clip.channel ?? channel,
              streamHost: cloudConfig.streamHost,
              streamPort: cloudConfig.streamPort,
              outPath,
            });
            ok = true;
            break;
          } catch (err) {
            lastErr = err;
            if (attempt === 0 && !this.jobCancelFlag) {
              await new Promise((r) => setTimeout(r, 450));
            }
          }
        }

        job.activeClipIds.delete(clip.id);
        if (ok) {
          this.markDownloaded({
            deviceId,
            clipId: clip.id,
            date: clip.date,
            timeLabel: clip.timeLabel,
            recType: clip.recType,
            filePath: outPath,
          });
          job.completedClips += 1;
        } else if (!this.jobCancelFlag) {
          job.failedClips += 1;
          if (lastErr) job.lastError = `Clip ${clip.timeLabel || clip.id}: ${lastErr.message}`;
        }
        markDateProgress(clip.date);
        this.emitJobStatus(false);
      }
    };

    const workers = [];
    const count = Math.min(concurrency, Math.max(1, queue.length));
    for (let i = 0; i < count; i++) workers.push(worker());
    await Promise.all(workers);

    job.activeClipIds.clear();
    job.cancelling = false;
    job.status = this.jobCancelFlag ? 'cancelled' : 'completed';
    job.finishedAt = Date.now();
    this.emitJobStatus(true);
  }
}

module.exports = { CloudDownloadStore, buildHourlySummary };
