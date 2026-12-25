'use strict';

const WS_FRAME_INIT = 1;
const WS_FRAME_SEGMENT = 2;
const WS_FRAME_JPEG = 3;
const WS_FRAME_AUDIO = 4;

const STORAGE_IMAGE_KEY = 'v380_hub_image_prefs_v1';
const STORAGE_MOTION_KEY = 'v380_hub_motion_prefs_v1';

const COLOR_FILTERS = [
  { id: 'normal', label: 'Normal', css: '' },
  { id: 'heatmap', label: '🔥 Heatmap', css: 'url(#flt-heatmap)' },
  { id: 'jet', label: '🌈 Jet Thermal', css: 'url(#flt-jet)' },
  { id: 'nvg', label: '🟢 Night Vision', css: 'url(#flt-nvg)' },
  { id: 'grayscale', label: '⬛ Grayscale', css: 'grayscale(1)' },
  { id: 'lowlight', label: '⚡ Low-Light', css: 'url(#flt-lowlight)' },
  { id: 'amber', label: '🟠 Amber', css: 'url(#flt-amber)' },
  { id: 'edge', label: '📐 Edge Detect', css: 'url(#flt-edge)' },
  { id: 'invert', label: '🩻 Invert / X-Ray', css: 'invert(1)' },
];

const DEFAULT_IMAGE_PREF = {
  filter: 'normal',
  exposure: 0, // -100..+100 (-2.0..+2.0 EV)
  brightness: 100, // 50..200%
  saturation: 100, // 0..250%
  contrast: 100, // 50..200%
};

const DEFAULT_MOTION_PREF = {
  enabled: false,
  sensitivity: 55, // 10..100 (higher = more sensitive)
  showBoxes: true,
  beep: false,
  autoSnapshot: true,
};

// Precomputed ITU-T G.711 A-law -> Float32 PCM table
const ALAW_TABLE = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const a = i ^ 0x55;
  let t = (a & 0x0f) << 4;
  const seg = (a & 0x70) >> 4;
  if (seg === 0) t += 8;
  else if (seg === 1) t += 0x108;
  else t = (t + 0x108) << (seg - 1);
  ALAW_TABLE[i] = ((a & 0x80) ? t : -t) / 32768;
}

function loadJsonPref(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveJsonPref(key, obj) {
  try {
    localStorage.setItem(key, JSON.stringify(obj));
  } catch {
    // ignore storage quota errors
  }
}

const state = {
  cameras: new Map(), // id -> camera object with status
  players: new Map(), // id -> MsePlayer
  audioPlayers: new Map(), // id -> AlawAudioPlayer
  motionDetectors: new Map(), // id -> MotionDetector
  blobUrls: new Map(), // id -> latest MJPEG objectURL
  openControls: new Set(),
  activeTab: new Map(), // id -> 'ptz' | 'light' | 'filters' | 'motion'
  ptzOverlayHidden: new Set(),
  invertLr: new Set(),
  presetSaveMode: new Set(),
  zoomStates: new Map(), // id -> { scale: 1..6, tx: 0, ty: 0 }
  volumes: new Map(), // id -> 0..100
  hwStates: new Map(), // id -> { light: '', ir: '' }
  imagePrefs: loadJsonPref(STORAGE_IMAGE_KEY),
  motionPrefs: loadJsonPref(STORAGE_MOTION_KEY),
  motionEvents: [],
  toastTimers: new Map(),
  selectedCameraId: null,
  activeKeyDir: null,
  ws: null,
  wsReconnectTimer: null,
};

// DOM elements
const els = {
  grid: document.getElementById('cameraGrid'),
  emptyState: document.getElementById('emptyState'),
  liveSummary: document.getElementById('liveSummary'),
  wsBadge: document.getElementById('wsBadge'),
  ffmpegAlert: document.getElementById('ffmpegAlert'),
  motionCount: document.getElementById('motionCount'),

  // Add/Edit modal
  cameraModal: document.getElementById('cameraModal'),
  modalTitle: document.getElementById('modalTitle'),
  cameraForm: document.getElementById('cameraForm'),
  editCameraId: document.getElementById('editCameraId'),
  qrGroup: document.getElementById('qrGroup'),
  qrInput: document.getElementById('qrInput'),
  btnParseQr: document.getElementById('btnParseQr'),
  qrParseMsg: document.getElementById('qrParseMsg'),
  camName: document.getElementById('camName'),
  camProtocol: document.getElementById('camProtocol'),
  v380Fields: document.getElementById('v380Fields'),
  rtspFields: document.getElementById('rtspFields'),
  camDeviceId: document.getElementById('camDeviceId'),
  camIp: document.getElementById('camIp'),
  ipHint: document.getElementById('ipHint'),
  camRtspUrl: document.getElementById('camRtspUrl'),
  camUsername: document.getElementById('camUsername'),
  camPassword: document.getElementById('camPassword'),
  pwHint: document.getElementById('pwHint'),
  btnTogglePw: document.getElementById('btnTogglePw'),
  camPort: document.getElementById('camPort'),
  camQuality: document.getElementById('camQuality'),
  camRenderMode: document.getElementById('camRenderMode'),
  formError: document.getElementById('formError'),
  btnSaveCamera: document.getElementById('btnSaveCamera'),

  // Discover modal
  discoverModal: document.getElementById('discoverModal'),
  discoverStatus: document.getElementById('discoverStatus'),
  discoverList: document.getElementById('discoverList'),

  // Motion modal
  motionModal: document.getElementById('motionModal'),
  motionLogSummary: document.getElementById('motionLogSummary'),
  motionEventsGrid: document.getElementById('motionEventsGrid'),

  // Lightbox modal
  lightboxModal: document.getElementById('lightboxModal'),
  lbTitle: document.getElementById('lbTitle'),
  lbMeta: document.getElementById('lbMeta'),
  lbStage: document.getElementById('lbStage'),
  lbImage: document.getElementById('lbImage'),
  lbZoomVal: document.getElementById('lbZoomVal'),
  lbDownload: document.getElementById('lbDownload'),
  lbPrev: document.getElementById('lbPrev'),
  lbNext: document.getElementById('lbNext'),

  // Cloud Playback modal
  cloudModal: document.getElementById('cloudModal'),
  cloudAuthBadge: document.getElementById('cloudAuthBadge'),
  cloudSetupPanel: document.getElementById('cloudSetupPanel'),
  cloudPcapFile: document.getElementById('cloudPcapFile'),
  cloudPcapMsg: document.getElementById('cloudPcapMsg'),
  cloudConfigForm: document.getElementById('cloudConfigForm'),
  cloudUserId: document.getElementById('cloudUserId'),
  cloudAccessToken: document.getElementById('cloudAccessToken'),
  cloudTokenHint: document.getElementById('cloudTokenHint'),
  cloudListHost: document.getElementById('cloudListHost'),
  cloudStreamHost: document.getElementById('cloudStreamHost'),
  cloudStreamPort: document.getElementById('cloudStreamPort'),
  cloudConfigMsg: document.getElementById('cloudConfigMsg'),
  cloudDeviceSelect: document.getElementById('cloudDeviceSelect'),
  cloudDeviceCustom: document.getElementById('cloudDeviceCustom'),
  cloudDateSelect: document.getElementById('cloudDateSelect'),
  cloudSummary: document.getElementById('cloudSummary'),
  cloudError: document.getElementById('cloudError'),
  cloudHourFilterLabel: document.getElementById('cloudHourFilterLabel'),
  btnCloudClearHour: document.getElementById('btnCloudClearHour'),
  cloudTimelineBars: document.getElementById('cloudTimelineBars'),
  cloudVideo: document.getElementById('cloudVideo'),
  cloudVideoOverlay: document.getElementById('cloudVideoOverlay'),
  cloudSpinner: document.getElementById('cloudSpinner'),
  cloudVideoOverlayMsg: document.getElementById('cloudVideoOverlayMsg'),
  cloudClipTitle: document.getElementById('cloudClipTitle'),
  cloudClipMeta: document.getElementById('cloudClipMeta'),
  btnCloudPrev: document.getElementById('btnCloudPrev'),
  btnCloudNext: document.getElementById('btnCloudNext'),
  btnCloudAutoNext: document.getElementById('btnCloudAutoNext'),
  btnCloudDownload: document.getElementById('btnCloudDownload'),
  cloudTimeSearch: document.getElementById('cloudTimeSearch'),
  cloudClipList: document.getElementById('cloudClipList'),
  btnCloudLoadMore: document.getElementById('btnCloudLoadMore'),
};

function getImagePref(cameraId) {
  return { ...DEFAULT_IMAGE_PREF, ...(state.imagePrefs[cameraId] || {}) };
}

function setImagePref(cameraId, patch) {
  state.imagePrefs[cameraId] = { ...getImagePref(cameraId), ...patch };
  saveJsonPref(STORAGE_IMAGE_KEY, state.imagePrefs);
  applyImageStyle(cameraId);
}

function getMotionPref(cameraId) {
  return { ...DEFAULT_MOTION_PREF, ...(state.motionPrefs[cameraId] || {}) };
}

function setMotionPref(cameraId, patch) {
  state.motionPrefs[cameraId] = { ...getMotionPref(cameraId), ...patch };
  saveJsonPref(STORAGE_MOTION_KEY, state.motionPrefs);
  const det = state.motionDetectors.get(cameraId);
  if (det) det.updateConfig(state.motionPrefs[cameraId]);
}

function buildFilterCss(pref) {
  const expGain = Math.pow(2, (pref.exposure / 50) * 0.65);
  const combinedBright = (pref.brightness / 100) * expGain;
  const parts = [];
  if (Math.abs(combinedBright - 1) > 0.005) parts.push(`brightness(${combinedBright.toFixed(3)})`);
  if (pref.contrast !== 100) parts.push(`contrast(${(pref.contrast / 100).toFixed(3)})`);
  if (pref.saturation !== 100) parts.push(`saturate(${(pref.saturation / 100).toFixed(3)})`);
  const found = COLOR_FILTERS.find((f) => f.id === pref.filter);
  if (found && found.css) parts.push(found.css);
  return parts.join(' ') || 'none';
}

function applyImageStyle(cameraId) {
  const card = els.grid.querySelector(`[data-cam-id="${cameraId}"]`);
  if (!card) return;
  const media = card.querySelector('.cam-video, .cam-mjpeg');
  if (!media) return;
  const pref = getImagePref(cameraId);
  media.style.filter = buildFilterCss(pref);

  // Update active filter badge in HUD
  const filterHud = card.querySelector('[data-role="hud-filter"]');
  if (filterHud) {
    const found = COLOR_FILTERS.find((f) => f.id === pref.filter);
    const isCustom =
      pref.filter !== 'normal' ||
      pref.exposure !== 0 ||
      pref.brightness !== 100 ||
      pref.saturation !== 100 ||
      pref.contrast !== 100;
    filterHud.classList.toggle('hidden', !isCustom);
    filterHud.textContent =
      pref.filter !== 'normal' && found ? found.label : 'Custom Image';
  }
}

/**
 * Low-latency Web Audio API player for 8 kHz G.711 A-law camera microphone streams.
 */
class AlawAudioPlayer {
  constructor(cameraId, onLevel) {
    this.cameraId = cameraId;
    this.onLevel = onLevel;
    this.ctx = null;
    this.gainNode = null;
    this.nextTime = 0;
    this.volume = (state.volumes.get(cameraId) ?? 80) / 100;
    this.active = false;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return false;
      this.ctx = new AudioCtx();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.ctx.destination);
      this.nextTime = 0;
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return true;
  }

  enable() {
    this.active = true;
    this.ensureContext();
  }

  disable() {
    this.active = false;
    this.nextTime = 0;
    if (this.onLevel) this.onLevel(0);
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
      this.gainNode = null;
    }
  }

  setVolume(pct) {
    this.volume = Math.max(0, Math.min(1, Number(pct) / 100));
    if (this.gainNode) {
      this.gainNode.gain.value = this.volume;
    }
  }

  pushAlaw(bytes) {
    if (!this.active || !bytes || bytes.length === 0) return;
    if (!this.ensureContext() || !this.ctx || this.ctx.state !== 'running') return;

    const len = bytes.length;
    const buffer = this.ctx.createBuffer(1, len, 8000);
    const channel = buffer.getChannelData(0);
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      const s = ALAW_TABLE[bytes[i]];
      channel[i] = s;
      sumSq += s * s;
    }

    const rms = Math.sqrt(sumSq / len);
    if (this.onLevel) {
      this.onLevel(Math.min(100, Math.round(rms * 340)));
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gainNode);

    const now = this.ctx.currentTime;
    if (this.nextTime < now || this.nextTime > now + 0.4) {
      this.nextTime = now + 0.08;
    }
    src.start(this.nextTime);
    this.nextTime += buffer.duration;
  }

  destroy() {
    this.disable();
  }
}

/**
 * Play a short gentle motion-alert chime via Web Audio API.
 */
let sharedAlertCtx = null;
function playMotionBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAlertCtx) sharedAlertCtx = new AudioCtx();
    if (sharedAlertCtx.state === 'suspended') sharedAlertCtx.resume().catch(() => {});

    const now = sharedAlertCtx.currentTime;
    const osc = sharedAlertCtx.createOscillator();
    const gain = sharedAlertCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.setValueAtTime(1174, now + 0.08);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    osc.connect(gain);
    gain.connect(sharedAlertCtx.destination);
    osc.start(now);
    osc.stop(now + 0.23);
  } catch {
    // ignore autoplay errors
  }
}

/**
 * Per-camera adaptive background-subtraction motion detector running on a 160x90 offscreen canvas.
 */
class MotionDetector {
  constructor(cameraId, getMediaEl, overlayCanvas, config) {
    this.cameraId = cameraId;
    this.getMediaEl = getMediaEl;
    this.overlayCanvas = overlayCanvas;
    this.config = { ...DEFAULT_MOTION_PREF, ...config };

    this.sampleW = 160;
    this.sampleH = 90;
    this.workCanvas = document.createElement('canvas');
    this.workCanvas.width = this.sampleW;
    this.workCanvas.height = this.sampleH;
    this.workCtx = this.workCanvas.getContext('2d', { willReadFrequently: true });

    this.bgLuma = null;
    this.timer = null;
    this.lastEventAt = 0;
    this.alertClearTimer = null;

    if (this.config.enabled) this.start();
  }

  updateConfig(cfg) {
    const wasEnabled = this.config.enabled;
    this.config = { ...DEFAULT_MOTION_PREF, ...cfg };
    if (this.config.enabled && !wasEnabled) {
      this.start();
    } else if (!this.config.enabled && wasEnabled) {
      this.stop();
    } else if (!this.config.showBoxes) {
      this.clearOverlay();
    }
  }

  start() {
    if (this.timer) return;
    this.bgLuma = null;
    this.timer = setInterval(() => this.tick(), 250);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.bgLuma = null;
    this.clearOverlay();
    this.setAlertState(false, 0);
  }

  clearOverlay() {
    if (!this.overlayCanvas) return;
    const ctx = this.overlayCanvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
  }

  setAlertState(triggered, scorePct) {
    const card = els.grid.querySelector(`[data-cam-id="${this.cameraId}"]`);
    if (!card) return;
    const pill = card.querySelector('[data-role="motion-pill"]');
    const meter = card.querySelector('[data-role="motion-meter"]');
    const scoreText = card.querySelector('[data-role="motion-score"]');

    if (meter) meter.style.width = `${Math.min(100, Math.round(scorePct * 3.5))}%`;
    if (scoreText) scoreText.textContent = `${scorePct.toFixed(1)}%`;

    if (triggered) {
      card.classList.add('motion-alert');
      if (pill) pill.classList.remove('hidden');
      if (this.alertClearTimer) clearTimeout(this.alertClearTimer);
      this.alertClearTimer = setTimeout(() => {
        card.classList.remove('motion-alert');
        if (pill) pill.classList.add('hidden');
      }, 2400);
    } else if (scorePct === 0) {
      card.classList.remove('motion-alert');
      if (pill) pill.classList.add('hidden');
    }
  }

  captureSnapshotDataUrl(mediaEl) {
    try {
      const w = mediaEl.videoWidth || mediaEl.naturalWidth || 1280;
      const h = mediaEl.videoHeight || mediaEl.naturalHeight || 720;
      const maxW = 1280;
      const scale = w > maxW ? maxW / w : 1;
      const c = document.createElement('canvas');
      c.width = Math.round(w * scale);
      c.height = Math.round(h * scale);
      const ctx = c.getContext('2d');
      ctx.drawImage(mediaEl, 0, 0, c.width, c.height);
      // Stamp timestamp in bottom-left of snapshot
      const barH = Math.max(24, Math.round(c.height * 0.045));
      ctx.fillStyle = 'rgba(0,0,0,0.62)';
      ctx.fillRect(0, c.height - barH, c.width, barH);
      ctx.fillStyle = '#fff';
      ctx.font = `${Math.max(12, Math.round(barH * 0.58))}px monospace`;
      ctx.fillText(new Date().toLocaleString(), 10, c.height - Math.round(barH * 0.28));
      return c.toDataURL('image/jpeg', 0.86);
    } catch {
      return '';
    }
  }

  tick() {
    const media = this.getMediaEl();
    if (!media) return;
    if (media.tagName === 'VIDEO' && (media.readyState < 2 || media.videoWidth === 0)) return;
    if (media.tagName === 'IMG' && (!media.complete || media.naturalWidth === 0)) return;

    try {
      this.workCtx.drawImage(media, 0, 0, this.sampleW, this.sampleH);
    } catch {
      return;
    }

    const imgData = this.workCtx.getImageData(0, 0, this.sampleW, this.sampleH).data;
    const pixels = this.sampleW * this.sampleH;

    if (!this.bgLuma) {
      this.bgLuma = new Float32Array(pixels);
      for (let i = 0; i < pixels; i++) {
        const p = i * 4;
        this.bgLuma[i] = imgData[p] * 0.299 + imgData[p + 1] * 0.587 + imgData[p + 2] * 0.114;
      }
      return;
    }

    // Sensitivity 10..100 -> pixel delta threshold 48..14, area trigger 4.5%..0.6%
    const sens = Math.max(10, Math.min(100, Number(this.config.sensitivity) || 55));
    const pixelThresh = Math.round(52 - sens * 0.36);
    const areaTriggerPct = Math.max(0.5, 4.6 - sens * 0.04);

    const cols = 16;
    const rows = 9;
    const cellW = this.sampleW / cols;
    const cellH = this.sampleH / rows;
    const cellHits = new Uint16Array(cols * rows);
    let totalChanged = 0;

    for (let y = 0; y < this.sampleH; y++) {
      const cy = Math.floor(y / cellH);
      for (let x = 0; x < this.sampleW; x++) {
        const idx = y * this.sampleW + x;
        const p = idx * 4;
        const luma = imgData[p] * 0.299 + imgData[p + 1] * 0.587 + imgData[p + 2] * 0.114;
        const diff = Math.abs(luma - this.bgLuma[idx]);
        // Adaptive background blend so slow daylight shifts don't false-trigger
        this.bgLuma[idx] = this.bgLuma[idx] * 0.86 + luma * 0.14;
        if (diff > pixelThresh) {
          totalChanged += 1;
          const cx = Math.floor(x / cellW);
          cellHits[cy * cols + cx] += 1;
        }
      }
    }

    const scorePct = (totalChanged / pixels) * 100;
    const triggered = scorePct >= areaTriggerPct;

    // Draw motion highlight boxes on overlay canvas
    if (this.overlayCanvas) {
      const octx = this.overlayCanvas.getContext('2d');
      if (octx) {
        if (this.overlayCanvas.width !== 320 || this.overlayCanvas.height !== 180) {
          this.overlayCanvas.width = 320;
          this.overlayCanvas.height = 180;
        }
        octx.clearRect(0, 0, 320, 180);

        if (this.config.showBoxes && scorePct >= areaTriggerPct * 0.45) {
          const sx = 320 / cols;
          const sy = 180 / rows;
          let minX = cols, maxX = -1, minY = rows, maxY = -1;
          const minCellPixels = Math.max(6, Math.floor((cellW * cellH) * 0.14));

          octx.fillStyle = triggered ? 'rgba(239, 68, 68, 0.22)' : 'rgba(245, 158, 11, 0.14)';
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              if (cellHits[r * cols + c] >= minCellPixels) {
                octx.fillRect(c * sx, r * sy, sx, sy);
                if (c < minX) minX = c;
                if (c > maxX) maxX = c;
                if (r < minY) minY = r;
                if (r > maxY) maxY = r;
              }
            }
          }

          if (maxX >= minX && maxY >= minY) {
            octx.strokeStyle = triggered ? '#ef4444' : '#f59e0b';
            octx.lineWidth = 2;
            octx.strokeRect(minX * sx, minY * sy, (maxX - minX + 1) * sx, (maxY - minY + 1) * sy);
          }
        }
      }
    }

    this.setAlertState(triggered, scorePct);

    if (triggered) {
      const now = Date.now();
      if (now - this.lastEventAt > 4500) {
        this.lastEventAt = now;
        if (this.config.beep) playMotionBeep();
        if (this.config.autoSnapshot) {
          const dataUrl = this.captureSnapshotDataUrl(media);
          api(`/api/cameras/${this.cameraId}/motion-event`, {
            method: 'POST',
            body: JSON.stringify({ score: scorePct, imageBase64: dataUrl }),
          }).catch(() => {});
        }
      }
    }
  }

  destroy() {
    this.stop();
    if (this.alertClearTimer) clearTimeout(this.alertClearTimer);
  }
}

/**
 * Per-camera MediaSource (fMP4) player with automatic live-edge sync and buffer eviction.
 */
class MsePlayer {
  constructor(cameraId, videoEl, onFatalError) {
    this.cameraId = cameraId;
    this.videoEl = videoEl;
    this.onFatalError = onFatalError;
    this.mimeType = 'video/mp4; codecs="avc1.42e01e"';
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.queue = [];
    this.initData = null;
    this.objectUrl = null;
    this.destroyed = false;
    this.errorCount = 0;

    this.onVideoError = () => {
      this.errorCount += 1;
      if (this.errorCount >= 2 && this.onFatalError) {
        this.onFatalError('Browser could not decode H.264 fMP4 stream');
      }
    };
    this.videoEl.addEventListener('error', this.onVideoError);
  }

  setMimeType(mimeType) {
    if (mimeType && mimeType !== this.mimeType) {
      this.mimeType = mimeType;
    }
  }

  reset(mimeType) {
    if (mimeType) this.mimeType = mimeType;
    this.cleanupMediaSource();
    this.queue = [];

    if (!window.MediaSource || !MediaSource.isTypeSupported(this.mimeType)) {
      if (this.onFatalError) {
        this.onFatalError(`Codec ${this.mimeType} unsupported by browser MSE`);
      }
      return;
    }

    const ms = new MediaSource();
    this.mediaSource = ms;
    this.objectUrl = URL.createObjectURL(ms);
    this.videoEl.src = this.objectUrl;

    ms.addEventListener('sourceopen', () => {
      if (this.destroyed || this.mediaSource !== ms) return;
      try {
        const sb = ms.addSourceBuffer(this.mimeType);
        sb.mode = 'segments';
        this.sourceBuffer = sb;
        sb.addEventListener('updateend', () => this.onUpdateEnd());
        sb.addEventListener('error', () => {
          this.errorCount += 1;
          if (this.errorCount >= 2 && this.onFatalError) {
            this.onFatalError('MSE SourceBuffer error');
          }
        });
        if (this.initData) {
          this.queue.unshift(this.initData);
        }
        this.flush();
      } catch (err) {
        if (this.onFatalError) this.onFatalError(err.message);
      }
    });

    this.videoEl.play().catch(() => {});
  }

  appendInit(buf, mimeType) {
    this.initData = buf;
    this.reset(mimeType || this.mimeType);
  }

  appendSegment(buf) {
    if (this.destroyed) return;
    if (!this.mediaSource) {
      if (this.initData) this.reset(this.mimeType);
      else return;
    }
    if (this.queue.length > 8) {
      this.queue = this.queue.slice(-2);
    }
    this.queue.push(buf);
    this.flush();
  }

  flush() {
    if (this.destroyed || !this.sourceBuffer || this.sourceBuffer.updating) return;
    if (!this.mediaSource || this.mediaSource.readyState !== 'open') return;
    if (this.queue.length === 0) return;

    const next = this.queue.shift();
    try {
      this.sourceBuffer.appendBuffer(next);
    } catch (err) {
      if (err.name === 'QuotaExceededError') {
        this.evictBuffer(true);
        this.queue.unshift(next);
      } else if (this.initData) {
        this.reset(this.mimeType);
      }
    }
  }

  onUpdateEnd() {
    if (this.destroyed || !this.sourceBuffer) return;
    this.evictBuffer(false);
    this.keepLiveEdge();
    if (this.videoEl.paused) {
      this.videoEl.play().catch(() => {});
    }
    this.flush();
  }

  evictBuffer(force) {
    const sb = this.sourceBuffer;
    if (!sb || sb.updating || !sb.buffered || sb.buffered.length === 0) return;
    const start = sb.buffered.start(0);
    const end = sb.buffered.end(sb.buffered.length - 1);
    const maxWindow = force ? 2 : 12;
    if (end - start > maxWindow) {
      const removeEnd = Math.max(start, end - (force ? 1 : 6));
      if (removeEnd > start) {
        try {
          sb.remove(start, removeEnd);
        } catch {
          // ignore
        }
      }
    }
  }

  keepLiveEdge() {
    const sb = this.sourceBuffer;
    if (!sb || !sb.buffered || sb.buffered.length === 0) return;
    const end = sb.buffered.end(sb.buffered.length - 1);
    if (end - this.videoEl.currentTime > 2.5) {
      try {
        this.videoEl.currentTime = Math.max(0, end - 0.35);
      } catch {
        // ignore
      }
    }
  }

  cleanupMediaSource() {
    this.sourceBuffer = null;
    this.mediaSource = null;
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.videoEl.removeAttribute('src');
    this.videoEl.load();
  }

  destroy() {
    this.destroyed = true;
    this.videoEl.removeEventListener('error', this.onVideoError);
    this.cleanupMediaSource();
  }
}

// --- API Helpers ---

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function checkHealth() {
  try {
    const health = await api('/api/health');
    if (health.ffmpeg && !health.ffmpeg.available) {
      els.ffmpegAlert.classList.remove('hidden');
    } else {
      els.ffmpegAlert.classList.add('hidden');
    }
  } catch {
    // ignore
  }
}

async function loadMotionEvents() {
  try {
    const { events } = await api('/api/motion/events');
    state.motionEvents = Array.isArray(events) ? events : [];
    updateMotionBadge();
    if (!els.motionModal.classList.contains('hidden')) {
      renderMotionModal();
    }
  } catch {
    // ignore
  }
}

function updateMotionBadge() {
  const n = state.motionEvents.length;
  els.motionCount.textContent = String(n);
  els.motionCount.classList.toggle('has-alerts', n > 0);
}

// --- WebSocket Connection ---

function connectWs() {
  if (state.wsReconnectTimer) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  els.wsBadge.textContent = 'Connecting...';

  ws.addEventListener('open', () => {
    els.wsBadge.textContent = 'Server Connected';
    sendSubscriptions();
  });

  ws.addEventListener('message', (evt) => {
    if (typeof evt.data === 'string') {
      handleJsonMessage(JSON.parse(evt.data));
    } else {
      handleBinaryFrame(evt.data);
    }
  });

  ws.addEventListener('close', () => {
    els.wsBadge.textContent = 'Reconnecting...';
    state.wsReconnectTimer = setTimeout(connectWs, 2000);
  });

  ws.addEventListener('error', () => {
    ws.close();
  });
}

function sendSubscriptions() {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const cameraIds = Array.from(state.cameras.keys());
  state.ws.send(JSON.stringify({ type: 'subscribe', cameraIds }));
}

function handleJsonMessage(msg) {
  if (msg.type === 'cameras' && Array.isArray(msg.cameras)) {
    syncCameras(msg.cameras);
  } else if (msg.type === 'status' && msg.status) {
    const cam = state.cameras.get(msg.status.id);
    if (cam) {
      cam.status = msg.status;
      if (msg.status.micEnabled !== undefined) {
        cam.micEnabled = msg.status.micEnabled;
        syncMicAudioState(cam.id, cam.micEnabled);
      }
      updateCardStatus(cam);
      updateSummary();
    }
  } else if (msg.type === 'codec' && msg.cameraId) {
    const player = state.players.get(msg.cameraId);
    if (player) player.setMimeType(msg.mimeType);
  } else if (msg.type === 'control_ack' && msg.cameraId && !msg.ok) {
    showCardToast(msg.cameraId, 'Camera not ready for control');
  } else if (msg.type === 'control_progress' && msg.cameraId && msg.message) {
    showCardToast(msg.cameraId, msg.message, msg.done ? 2600 : 4500);
  } else if (msg.type === 'motion_event' && msg.event) {
    state.motionEvents.unshift(msg.event);
    if (state.motionEvents.length > 60) state.motionEvents.pop();
    updateMotionBadge();
    if (!els.motionModal.classList.contains('hidden')) {
      renderMotionModal();
    }
  } else if (msg.type === 'motion_cleared') {
    state.motionEvents = msg.cameraId
      ? state.motionEvents.filter((e) => e.cameraId !== msg.cameraId)
      : [];
    updateMotionBadge();
    if (!els.motionModal.classList.contains('hidden')) {
      renderMotionModal();
    }
  }
}

function handleBinaryFrame(arrayBuffer) {
  const view = new Uint8Array(arrayBuffer);
  if (view.length < 3) return;
  const frameType = view[0];
  const idLen = view[1];
  if (view.length < 2 + idLen) return;

  const cameraId = new TextDecoder().decode(view.subarray(2, 2 + idLen));
  const payload = view.subarray(2 + idLen);

  if (frameType === WS_FRAME_AUDIO) {
    if (payload.length < 2) return;
    const codecId = payload[0];
    if (codecId === 1) {
      const audioPlayer = state.audioPlayers.get(cameraId);
      if (audioPlayer) audioPlayer.pushAlaw(payload.subarray(1));
    }
    return;
  }

  if (frameType === WS_FRAME_JPEG) {
    renderJpegFrame(cameraId, payload);
    return;
  }

  const player = state.players.get(cameraId);
  if (!player) return;

  const cam = state.cameras.get(cameraId);
  const mimeType = cam && cam.status && cam.status.mimeType ? cam.status.mimeType : undefined;

  if (frameType === WS_FRAME_INIT) {
    player.appendInit(payload, mimeType);
  } else if (frameType === WS_FRAME_SEGMENT) {
    player.appendSegment(payload);
  }
}

function renderJpegFrame(cameraId, bytes) {
  const img = document.querySelector(`[data-cam-id="${cameraId}"] .cam-mjpeg`);
  if (!img) return;
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  const nextUrl = URL.createObjectURL(blob);
  const prevUrl = state.blobUrls.get(cameraId);
  img.src = nextUrl;
  state.blobUrls.set(cameraId, nextUrl);
  if (prevUrl) URL.revokeObjectURL(prevUrl);
}

function syncMicAudioState(cameraId, enabled) {
  const audioPlayer = state.audioPlayers.get(cameraId);
  if (audioPlayer) {
    if (enabled) audioPlayer.enable();
    else audioPlayer.disable();
  }
  const card = els.grid.querySelector(`[data-cam-id="${cameraId}"]`);
  if (!card) return;
  const micToolbarBtn = card.querySelector('[data-action="toggle-mic"]');
  const micPaneBtn = card.querySelector('[data-role="mic-toggle-btn"]');
  const micHud = card.querySelector('[data-role="hud-mic"]');
  if (micToolbarBtn) {
    micToolbarBtn.classList.toggle('active-green', enabled);
    micToolbarBtn.textContent = enabled ? '🎙 Mic On' : '🔇 Mic';
  }
  if (micPaneBtn) {
    micPaneBtn.classList.toggle('active-green', enabled);
    micPaneBtn.textContent = enabled ? 'Disable Camera Mic' : 'Enable Camera Mic';
  }
  if (micHud) {
    micHud.classList.toggle('hidden', !enabled);
  }
}

// --- Rendering Cameras ---

function syncCameras(cameraList) {
  const nextIds = new Set(cameraList.map((c) => c.id));

  for (const id of Array.from(state.cameras.keys())) {
    if (!nextIds.has(id)) {
      destroyCameraCard(id);
      state.cameras.delete(id);
    }
  }

  for (const cam of cameraList) {
    const prev = state.cameras.get(cam.id);
    state.cameras.set(cam.id, cam);
    if (!prev) {
      createCameraCard(cam);
    } else if (
      prev.renderMode !== cam.renderMode ||
      prev.name !== cam.name ||
      prev.protocol !== cam.protocol ||
      prev.deviceId !== cam.deviceId ||
      prev.ip !== cam.ip ||
      prev.quality !== cam.quality
    ) {
      destroyCameraCard(cam.id);
      createCameraCard(cam);
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({ type: 'prime', cameraId: cam.id }));
      }
    } else {
      updateCardStatus(cam);
      syncMicAudioState(cam.id, Boolean(cam.micEnabled));
    }
  }

  els.emptyState.classList.toggle('hidden', state.cameras.size > 0);
  if (!state.selectedCameraId || !state.cameras.has(state.selectedCameraId)) {
    const firstV380 = Array.from(state.cameras.values()).find((c) => c.protocol && c.protocol.startsWith('v380'));
    selectCamera(firstV380 ? firstV380.id : null);
  }
  updateSummary();
  sendSubscriptions();
}

function updateSummary() {
  const total = state.cameras.size;
  let live = 0;
  for (const cam of state.cameras.values()) {
    if (cam.status && cam.status.state === 'streaming') live += 1;
  }
  els.liveSummary.textContent = `${live} / ${total} Live`;
}

function destroyCameraCard(id) {
  const player = state.players.get(id);
  if (player) {
    player.destroy();
    state.players.delete(id);
  }
  const audioPlayer = state.audioPlayers.get(id);
  if (audioPlayer) {
    audioPlayer.destroy();
    state.audioPlayers.delete(id);
  }
  const detector = state.motionDetectors.get(id);
  if (detector) {
    detector.destroy();
    state.motionDetectors.delete(id);
  }
  const blobUrl = state.blobUrls.get(id);
  if (blobUrl) {
    URL.revokeObjectURL(blobUrl);
    state.blobUrls.delete(id);
  }
  const el = els.grid.querySelector(`[data-cam-id="${id}"]`);
  if (el) el.remove();
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function createCameraCard(cam) {
  const isV380 = cam.protocol && cam.protocol.startsWith('v380');
  const isMjpeg = (cam.renderMode || 'mse') === 'mjpeg';
  const zs = getZoomState(cam.id);
  const zoom = zs.scale;
  const vol = state.volumes.get(cam.id) ?? 80;
  const imgPref = getImagePref(cam.id);
  const motPref = getMotionPref(cam.id);
  const micOn = Boolean(cam.micEnabled);
  const overlayVisible = isV380 && !state.ptzOverlayHidden.has(cam.id);
  const panelOpen = state.openControls.has(cam.id);
  const activeTab = state.activeTab.get(cam.id) || (isV380 ? 'light' : 'filters');
  const hw = state.hwStates.get(cam.id) || { light: '', ir: '' };

  const subtitle = isV380
    ? `ID: ${cam.deviceId}${cam.ip ? ` · ${cam.ip}` : ''} · ${cam.protocol.toUpperCase()}`
    : `${cam.rtspUrl || cam.ip} · RTSP`;

  const filterButtonsHtml = COLOR_FILTERS.map(
    (f) => `<button class="chip-btn ${imgPref.filter === f.id ? 'active' : ''}" data-filter="${f.id}">${f.label}</button>`
  ).join('');

  const card = document.createElement('article');
  card.className = `cam-card ${state.selectedCameraId === cam.id ? 'selected' : ''}`;
  card.dataset.camId = cam.id;

  card.innerHTML = `
    <div class="cam-header">
      <div class="cam-title-wrap">
        <div class="cam-name">${escapeHtml(cam.name)}</div>
        <div class="cam-sub">${escapeHtml(subtitle)}</div>
      </div>
      <div class="status-badge stopped" data-role="badge">
        <span class="status-dot"></span>
        <span data-role="badge-text">Idle</span>
      </div>
    </div>

    <div class="cam-stage">
      ${
        isMjpeg
          ? `<img class="cam-mjpeg" alt="${escapeHtml(cam.name)}" draggable="false" style="transform: scale(${zoom});" />`
          : `<video class="cam-video" autoplay muted playsinline draggable="false" style="transform: scale(${zoom});"></video>`
      }
      <canvas class="motion-canvas" data-role="motion-canvas"></canvas>
      <div class="motion-pill hidden" data-role="motion-pill">● MOTION</div>
      <div class="cam-toast" data-role="toast"></div>
      <div class="cam-overlay" data-role="overlay">
        <div class="overlay-msg" data-role="overlay-msg">Waiting for stream...</div>
        <div class="overlay-err hidden" data-role="overlay-err"></div>
      </div>
      <div class="cam-hud">
        <span class="hud-tag" data-role="hud-info">${(cam.quality || 'hd').toUpperCase()}</span>
        <span class="hud-tag" data-role="hud-mode">${isMjpeg ? 'MJPEG' : 'fMP4'}</span>
        <span class="hud-tag hidden" data-role="hud-filter"></span>
        <span class="hud-tag ${micOn ? '' : 'hidden'}" data-role="hud-mic">🎙 LIVE AUDIO</span>
      </div>
      ${
        isV380
          ? `
      <div class="ptz-hud-overlay ${overlayVisible ? '' : 'hidden'}" data-role="ptz-hud">
        <div class="ptz-quick-row">
          <button class="ptz-quick-btn" data-cmd="ptz_home" title="Go to Saved Home / Preset #1 (H)">⌂ Home</button>
          <button class="ptz-quick-btn" data-cmd="ptz_set_home" title="Save current position as Home (Preset #1)">★ Set</button>
          <button class="ptz-quick-btn" data-cmd="ptz_recalibrate" title="Hardware PTZ Recalibrate &amp; Self-Check (0xAB/104)">⟳ Recalibrate</button>
        </div>
        <div class="ptz-zoom-pill">
          <button class="ptz-zoom-btn" data-zoom="out" title="Zoom Out (-)">−</button>
          <span data-role="zoom-val">${zoom.toFixed(1)}×</span>
          <button class="ptz-zoom-btn" data-zoom="in" title="Zoom In (+)">+</button>
          <button class="ptz-zoom-btn" data-zoom="reset" title="Reset Zoom (0)">↺</button>
        </div>
        <div class="ptz-hud-pad">
          <div></div>
          <button class="ptz-btn" data-ptz="ptz_up" title="Tilt Up (↑ / W)">▲</button>
          <div></div>
          <button class="ptz-btn" data-ptz="ptz_left" title="Pan Left (← / A)">◀</button>
          <button class="ptz-btn" data-cmd="ptz_stop" title="Stop (Space)">■</button>
          <button class="ptz-btn" data-ptz="ptz_right" title="Pan Right (→ / D)">▶</button>
          <div></div>
          <button class="ptz-btn" data-ptz="ptz_down" title="Tilt Down (↓ / S)">▼</button>
          <div></div>
        </div>
      </div>`
          : ''
      }
    </div>

    <div class="cam-toolbar">
      <div class="toolbar-group">
        <button class="chip-btn" data-action="toggle-run">Stop</button>
        <button class="chip-btn" data-action="restart" title="Reconnect stream">Reconnect</button>
        <button class="chip-btn" data-action="toggle-quality" title="Switch HD / SD">${(cam.quality || 'hd').toUpperCase()}</button>
        <button class="chip-btn" data-action="toggle-mode" title="Switch fMP4 / MJPEG">${isMjpeg ? 'MJPEG' : 'fMP4'}</button>
        <button class="chip-btn" data-action="snapshot" title="Download Snapshot">Snap</button>
        ${isV380 ? `<button class="chip-btn ${micOn ? 'active-green' : ''}" data-action="toggle-mic" title="Enable / Disable Camera Microphone Audio">${micOn ? '🎙 Mic On' : '🔇 Mic'}</button>` : ''}
        <button class="chip-btn ${motPref.enabled ? 'active-amber' : ''}" data-action="toggle-motion" title="Enable / Disable Real-Time Motion Detection">${motPref.enabled ? '👁 Motion On' : '👁 Motion'}</button>
      </div>
      <div class="toolbar-group">
        ${isV380 ? `<button class="chip-btn" data-action="cloud-playback" title="Browse V380 24h Cloud Playback Recordings">☁️ Cloud</button>` : ''}
        ${isV380 ? `<button class="chip-btn ${overlayVisible ? 'active' : ''}" data-action="toggle-hud" title="Toggle On-Video PTZ Pad">PTZ Pad</button>` : ''}
        <button class="chip-btn ${panelOpen ? 'active' : ''}" data-action="toggle-controls" title="Lights, IR, Color Filters, Exposure, Motion & Mic">Controls</button>
        <button class="chip-btn" data-action="fullscreen" title="Fullscreen (with PTZ & motion overlay)">Full</button>
        <button class="chip-btn" data-action="edit">Edit</button>
        <button class="chip-btn danger" data-action="delete">Del</button>
      </div>
    </div>

    <div class="controls-panel ${panelOpen ? '' : 'hidden'}" data-role="controls-panel">
      <div class="controls-tabs">
        ${isV380 ? `<button class="ctrl-tab ${activeTab === 'light' ? 'active' : ''}" data-tab="light">💡 Light &amp; IR</button>` : ''}
        <button class="ctrl-tab ${activeTab === 'filters' ? 'active' : ''}" data-tab="filters">🎨 Filters &amp; Image</button>
        <button class="ctrl-tab ${activeTab === 'motion' ? 'active' : ''}" data-tab="motion">👁 Motion &amp; Mic</button>
        ${isV380 ? `<button class="ctrl-tab ${activeTab === 'ptz' ? 'active' : ''}" data-tab="ptz">🕹 PTZ &amp; Presets</button>` : ''}
      </div>

      ${
        isV380
          ? `
      <div class="ctrl-pane ${activeTab === 'light' ? '' : 'hidden'}" data-pane="light">
        <div class="section-card">
          <div class="section-card-head">
            <span>Spotlight / White Light</span>
            <span class="hint">Hardware 0xC4</span>
          </div>
          <div class="ptz-row">
            <button class="chip-btn ${hw.light === 'light_on' ? 'active-amber' : ''}" data-hw-group="light" data-cmd="light_on">💡 Light On</button>
            <button class="chip-btn ${hw.light === 'light_auto' ? 'active' : ''}" data-hw-group="light" data-cmd="light_auto">Auto Light</button>
            <button class="chip-btn ${hw.light === 'light_off' ? 'active' : ''}" data-hw-group="light" data-cmd="light_off">Light Off</button>
          </div>
        </div>

        <div class="section-card">
          <div class="section-card-head">
            <span>Infrared (IR) &amp; Camera Color / Grayscale</span>
            <span class="hint">Hardware 0xC5</span>
          </div>
          <div class="ptz-row">
            <button class="chip-btn ${hw.ir === 'image_bw' ? 'active' : ''}" data-hw-group="ir" data-cmd="image_bw">🌙 IR On (Grayscale Night)</button>
            <button class="chip-btn ${hw.ir === 'image_color' ? 'active-green' : ''}" data-hw-group="ir" data-cmd="image_color">☀️ IR Off (Full Color)</button>
            <button class="chip-btn ${hw.ir === 'image_auto' ? 'active' : ''}" data-hw-group="ir" data-cmd="image_auto">Auto IR</button>
          </div>
          <div class="ptz-row">
            <button class="chip-btn ${imgPref.filter === 'grayscale' ? 'active' : ''}" data-action="quick-grayscale" title="Instant browser grayscale without toggling camera IR">View Grayscale / Color</button>
            <button class="chip-btn" data-cmd="image_flip">🔄 Flip Image 180°</button>
          </div>
        </div>
      </div>`
          : ''
      }

      <div class="ctrl-pane ${activeTab === 'filters' ? '' : 'hidden'}" data-pane="filters">
        <div class="section-card">
          <div class="section-card-head">
            <span>Color Filters &amp; Heatmaps</span>
            <button class="chip-btn" data-action="reset-image">Reset All</button>
          </div>
          <div class="filter-grid">${filterButtonsHtml}</div>
        </div>

        <div class="section-card">
          <div class="section-card-head">
            <span>Exposure, Brightness, Saturation &amp; Contrast</span>
            <span class="hint">Saved per camera</span>
          </div>
          <div class="sliders-grid">
            <div class="slider-item">
              <div class="slider-head">
                <span>Exposure</span>
                <strong data-val="exposure">${(imgPref.exposure / 50).toFixed(1)} EV</strong>
              </div>
              <input type="range" min="-100" max="100" step="5" value="${imgPref.exposure}" data-slider="exposure" />
            </div>
            <div class="slider-item">
              <div class="slider-head">
                <span>Brightness</span>
                <strong data-val="brightness">${imgPref.brightness}%</strong>
              </div>
              <input type="range" min="50" max="200" step="5" value="${imgPref.brightness}" data-slider="brightness" />
            </div>
            <div class="slider-item">
              <div class="slider-head">
                <span>Saturation</span>
                <strong data-val="saturation">${imgPref.saturation}%</strong>
              </div>
              <input type="range" min="0" max="250" step="5" value="${imgPref.saturation}" data-slider="saturation" />
            </div>
            <div class="slider-item">
              <div class="slider-head">
                <span>Contrast</span>
                <strong data-val="contrast">${imgPref.contrast}%</strong>
              </div>
              <input type="range" min="50" max="200" step="5" value="${imgPref.contrast}" data-slider="contrast" />
            </div>
          </div>
        </div>
      </div>

      <div class="ctrl-pane ${activeTab === 'motion' ? '' : 'hidden'}" data-pane="motion">
        ${
          isV380
            ? `
        <div class="section-card">
          <div class="section-card-head">
            <span>Camera Microphone (Live 8 kHz Audio)</span>
            <button class="chip-btn ${micOn ? 'active-green' : ''}" data-role="mic-toggle-btn" data-action="toggle-mic">${micOn ? 'Disable Camera Mic' : 'Enable Camera Mic'}</button>
          </div>
          <div class="slider-item">
            <div class="slider-head">
              <span>Speaker Volume</span>
              <strong data-val="volume">${vol}%</strong>
            </div>
            <input type="range" min="0" max="100" step="5" value="${vol}" data-slider="volume" />
          </div>
          <div class="slider-head">
            <span>Live Mic Level</span>
            <strong data-role="audio-level-text">0%</strong>
          </div>
          <div class="meter-bar"><div class="meter-fill audio" data-role="audio-meter"></div></div>
        </div>`
            : ''
        }

        <div class="section-card">
          <div class="section-card-head">
            <span>Real-Time Motion Detection</span>
            <button class="chip-btn ${motPref.enabled ? 'active-amber' : ''}" data-role="motion-toggle-btn" data-action="toggle-motion">${motPref.enabled ? 'Disable Motion' : 'Enable Motion'}</button>
          </div>
          <div class="slider-item">
            <div class="slider-head">
              <span>Sensitivity</span>
              <strong data-val="sensitivity">${motPref.sensitivity}%</strong>
            </div>
            <input type="range" min="10" max="100" step="5" value="${motPref.sensitivity}" data-slider="sensitivity" />
          </div>
          <div class="ptz-row">
            <button class="chip-btn ${motPref.showBoxes ? 'active' : ''}" data-motion-opt="showBoxes">Motion Boxes</button>
            <button class="chip-btn ${motPref.beep ? 'active' : ''}" data-motion-opt="beep">Alert Beep</button>
            <button class="chip-btn ${motPref.autoSnapshot ? 'active' : ''}" data-motion-opt="autoSnapshot">Auto-Save Snapshot</button>
            <button class="chip-btn" data-action="open-motion-log">View Events</button>
          </div>
          <div class="slider-head">
            <span>Motion Activity</span>
            <strong data-role="motion-score">0.0%</strong>
          </div>
          <div class="meter-bar"><div class="meter-fill motion" data-role="motion-meter"></div></div>
        </div>
      </div>

      ${
        isV380
          ? `
      <div class="ctrl-pane ptz-pane ${activeTab === 'ptz' ? '' : 'hidden'}" data-pane="ptz">
        <div class="ptz-pad">
          <div></div>
          <button class="ptz-btn" data-ptz="ptz_up" title="Tilt Up (↑ / W)">▲</button>
          <div></div>
          <button class="ptz-btn" data-ptz="ptz_left" title="Pan Left (← / A)">◀</button>
          <button class="ptz-btn" data-cmd="ptz_stop" title="Stop (Space)">■</button>
          <button class="ptz-btn" data-ptz="ptz_right" title="Pan Right (→ / D)">▶</button>
          <div></div>
          <button class="ptz-btn" data-ptz="ptz_down" title="Tilt Down (↓ / S)">▼</button>
          <div></div>
        </div>
        <div class="ptz-extras">
          <div class="ptz-row">
            <span class="ptz-label">Presets</span>
            <button class="chip-btn preset-btn" data-preset="1">1 (Home)</button>
            <button class="chip-btn preset-btn" data-preset="2">2</button>
            <button class="chip-btn preset-btn" data-preset="3">3</button>
            <button class="chip-btn preset-btn" data-preset="4">4</button>
            <button class="chip-btn preset-btn" data-preset="5">5</button>
            <button class="chip-btn preset-btn" data-preset="6">6</button>
            <button class="chip-btn" data-action="toggle-preset-save">Save Slot</button>
          </div>
          <div class="ptz-row">
            <span class="ptz-label">Sweep</span>
            <button class="chip-btn" data-cmd="ptz_recalibrate">⟳ Recalibrate</button>
            <button class="chip-btn" data-cmd="ptz_auto_h">Auto Pan</button>
            <button class="chip-btn" data-cmd="ptz_auto_v">Auto Tilt</button>
            <button class="chip-btn" data-cmd="ptz_stop">■ Stop</button>
          </div>
          <div class="ptz-row">
            <span class="ptz-label">Options</span>
            <button class="chip-btn ${state.invertLr.has(cam.id) ? 'active' : ''}" data-action="toggle-invert-lr">Invert L/R</button>
            <button class="chip-btn danger" data-cmd="siren_on">Siren 5s</button>
            <button class="chip-btn" data-cmd="siren_off">Silence</button>
          </div>
          <div class="ptz-kbd-hint">Tip: Arrow keys / WASD pan &amp; tilt, H = Home, Space = Stop, + / − = Zoom.</div>
        </div>
      </div>`
          : ''
      }
    </div>
  `;

  els.grid.appendChild(card);

  if (!isMjpeg) {
    const videoEl = card.querySelector('.cam-video');
    const player = new MsePlayer(cam.id, videoEl, async () => {
      try {
        await api(`/api/cameras/${cam.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ renderMode: 'mjpeg' }),
        });
      } catch {
        // ignore
      }
    });
    state.players.set(cam.id, player);
  }

  if (isV380) {
    const audioPlayer = new AlawAudioPlayer(cam.id, (lvl) => {
      const meter = card.querySelector('[data-role="audio-meter"]');
      const txt = card.querySelector('[data-role="audio-level-text"]');
      if (meter) meter.style.width = `${lvl}%`;
      if (txt) txt.textContent = `${lvl}%`;
    });
    state.audioPlayers.set(cam.id, audioPlayer);
    if (micOn) audioPlayer.enable();
  }

  const motionCanvas = card.querySelector('[data-role="motion-canvas"]');
  const detector = new MotionDetector(
    cam.id,
    () => card.querySelector('.cam-video, .cam-mjpeg'),
    motionCanvas,
    motPref
  );
  state.motionDetectors.set(cam.id, detector);

  applyImageStyle(cam.id);
  applyVideoZoomTransform(cam.id);
  wireCardEvents(card, cam.id);
  updateCardStatus(cam);
}

function getZoomState(cameraId) {
  let zs = state.zoomStates.get(cameraId);
  if (!zs) {
    zs = { scale: 1, tx: 0, ty: 0 };
    state.zoomStates.set(cameraId, zs);
  }
  return zs;
}

function clampVideoPan(stage, zs) {
  if (zs.scale <= 1.001) {
    zs.scale = 1;
    zs.tx = 0;
    zs.ty = 0;
    return;
  }
  const rect = stage.getBoundingClientRect();
  const maxX = (rect.width * (zs.scale - 1)) / 2;
  const maxY = (rect.height * (zs.scale - 1)) / 2;
  zs.tx = Math.max(-maxX, Math.min(maxX, zs.tx));
  zs.ty = Math.max(-maxY, Math.min(maxY, zs.ty));
}

function applyVideoZoomTransform(cameraId) {
  const card = els.grid.querySelector(`[data-cam-id="${cameraId}"]`);
  if (!card) return;
  const stage = card.querySelector('.cam-stage');
  const zs = getZoomState(cameraId);
  if (stage) {
    clampVideoPan(stage, zs);
    stage.classList.toggle('can-pan', zs.scale > 1);
  }
  const cssTransform = `translate3d(${zs.tx.toFixed(1)}px, ${zs.ty.toFixed(1)}px, 0) scale(${zs.scale.toFixed(3)})`;
  for (const el of card.querySelectorAll('.cam-video, .cam-mjpeg, .motion-canvas')) {
    el.style.transform = cssTransform;
  }
  const label = card.querySelector('[data-role="zoom-val"]');
  if (label) label.textContent = `${zs.scale.toFixed(1)}×`;
}

function zoomVideoAt(cameraId, nextScale, clientX = null, clientY = null, silent = false) {
  const card = els.grid.querySelector(`[data-cam-id="${cameraId}"]`);
  const stage = card ? card.querySelector('.cam-stage') : null;
  const zs = getZoomState(cameraId);
  const clamped = Math.max(1, Math.min(6, nextScale));

  if (clamped <= 1.001) {
    zs.scale = 1;
    zs.tx = 0;
    zs.ty = 0;
  } else if (stage && clientX !== null && clientY !== null) {
    const rect = stage.getBoundingClientRect();
    const cx = clientX - (rect.left + rect.width / 2);
    const cy = clientY - (rect.top + rect.height / 2);
    const ratio = clamped / zs.scale;
    zs.tx = cx - (cx - zs.tx) * ratio;
    zs.ty = cy - (cy - zs.ty) * ratio;
    zs.scale = clamped;
  } else {
    const ratio = clamped / zs.scale;
    zs.tx *= ratio;
    zs.ty *= ratio;
    zs.scale = clamped;
  }

  applyVideoZoomTransform(cameraId);
  if (!silent) {
    showCardToast(cameraId, zs.scale > 1 ? `Zoom ${zs.scale.toFixed(1)}× (drag to pan)` : 'Zoom 1.0× (Fit)');
  }
}

function selectCamera(cameraId) {
  state.selectedCameraId = cameraId;
  for (const el of els.grid.querySelectorAll('.cam-card')) {
    el.classList.toggle('selected', el.dataset.camId === cameraId);
  }
}

function showCardToast(cameraId, text, durationMs = 1500) {
  const card = els.grid.querySelector(`[data-cam-id="${cameraId}"]`);
  if (!card) return;
  const toast = card.querySelector('[data-role="toast"]');
  if (!toast) return;
  toast.textContent = text;
  toast.classList.add('show');
  const prev = state.toastTimers.get(cameraId);
  if (prev) clearTimeout(prev);
  state.toastTimers.set(
    cameraId,
    setTimeout(() => toast.classList.remove('show'), durationMs)
  );
}

function setDigitalZoom(cameraId, action) {
  const zs = getZoomState(cameraId);
  if (action === 'in') zoomVideoAt(cameraId, +(zs.scale + 0.5).toFixed(1));
  else if (action === 'out') zoomVideoAt(cameraId, +(zs.scale - 0.5).toFixed(1));
  else if (action === 'reset') zoomVideoAt(cameraId, 1);
}

function mapDirection(cameraId, dir) {
  if (state.invertLr.has(cameraId)) {
    if (dir === 'ptz_left') return 'ptz_right';
    if (dir === 'ptz_right') return 'ptz_left';
  }
  return dir;
}

const COMMAND_LABELS = {
  ptz_up: 'PTZ ▲ Up',
  ptz_down: 'PTZ ▼ Down',
  ptz_left: 'PTZ ◀ Left',
  ptz_right: 'PTZ ▶ Right',
  ptz_stop: 'PTZ ■ Stop',
  ptz_home: '⌂ Going to Home (Preset 1)',
  ptz_set_home: '★ Saved Home (Preset 1)',
  ptz_recalibrate: '⟳ Hardware PTZ Recalibrating...',
  ptz_auto_h: 'Auto Pan Cruise (Stop to halt)',
  ptz_auto_v: 'Auto Tilt Cruise (Stop to halt)',
  light_on: '💡 Light On',
  light_off: 'Light Off',
  light_auto: 'Light: Auto',
  image_color: '☀️ IR Off (Full Color)',
  image_bw: '🌙 IR On (Grayscale Night)',
  image_auto: 'IR / Vision: Auto',
  image_flip: '🔄 Image Flipped 180°',
  siren_on: 'Siren On (5s)',
  siren_off: 'Siren Silenced',
};

function updateFilterButtonsUi(card, cameraId) {
  const pref = getImagePref(cameraId);
  for (const btn of card.querySelectorAll('[data-filter]')) {
    btn.classList.toggle('active', btn.dataset.filter === pref.filter);
  }
  const qg = card.querySelector('[data-action="quick-grayscale"]');
  if (qg) qg.classList.toggle('active', pref.filter === 'grayscale');
}

function updateSlidersUi(card, cameraId) {
  const pref = getImagePref(cameraId);
  for (const key of ['exposure', 'brightness', 'saturation', 'contrast']) {
    const input = card.querySelector(`[data-slider="${key}"]`);
    const label = card.querySelector(`[data-val="${key}"]`);
    if (input) input.value = String(pref[key]);
    if (label) {
      label.textContent = key === 'exposure' ? `${(pref[key] / 50).toFixed(1)} EV` : `${pref[key]}%`;
    }
  }
}

function wireCardEvents(card, cameraId) {
  card.addEventListener('pointerdown', () => {
    selectCamera(cameraId);
  });

  // Live video digital Zoom & Pan on .cam-stage (works in grid and Fullscreen!)
  const stage = card.querySelector('.cam-stage');
  if (stage) {
    const pan = {
      dragging: false,
      startX: 0,
      startY: 0,
      startTx: 0,
      startTy: 0,
      pointers: new Map(),
      pinchStartDist: 0,
      pinchStartScale: 1,
    };

    const isControlTarget = (t) => Boolean(t && t.closest('.ptz-hud-overlay, .cam-overlay, button, a, input'));

    stage.addEventListener('dragstart', (e) => e.preventDefault());

    stage.addEventListener('dblclick', (e) => {
      if (isControlTarget(e.target)) return;
      e.preventDefault();
      const zs = getZoomState(cameraId);
      if (zs.scale > 1.2) {
        zoomVideoAt(cameraId, 1);
      } else {
        zoomVideoAt(cameraId, 2.5, e.clientX, e.clientY);
      }
    });

    stage.addEventListener(
      'wheel',
      (e) => {
        if (isControlTarget(e.target)) return;
        const zs = getZoomState(cameraId);
        const isFs = document.fullscreenElement === stage;
        // Zoom on wheel when already zoomed, in Fullscreen, or holding Ctrl/Shift (preserves normal page scroll otherwise)
        if (zs.scale > 1 || isFs || e.ctrlKey || e.shiftKey) {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
          zoomVideoAt(cameraId, zs.scale * factor, e.clientX, e.clientY, true);
        }
      },
      { passive: false }
    );

    stage.addEventListener('pointerdown', (e) => {
      if (isControlTarget(e.target)) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const zs = getZoomState(cameraId);
      if (zs.scale <= 1 && e.pointerType === 'mouse') return;

      e.preventDefault();
      stage.setPointerCapture(e.pointerId);
      pan.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pan.pointers.size === 2) {
        const pts = Array.from(pan.pointers.values());
        pan.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        pan.pinchStartScale = zs.scale;
        pan.dragging = false;
        stage.classList.remove('dragging');
        return;
      }

      if (zs.scale > 1) {
        pan.dragging = true;
        pan.startX = e.clientX;
        pan.startY = e.clientY;
        pan.startTx = zs.tx;
        pan.startTy = zs.ty;
        stage.classList.add('dragging');
      }
    });

    stage.addEventListener('pointermove', (e) => {
      if (!pan.pointers.has(e.pointerId)) return;
      pan.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pan.pointers.size === 2) {
        const pts = Array.from(pan.pointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (pan.pinchStartDist > 0) {
          const midX = (pts[0].x + pts[1].x) / 2;
          const midY = (pts[0].y + pts[1].y) / 2;
          zoomVideoAt(cameraId, pan.pinchStartScale * (dist / pan.pinchStartDist), midX, midY, true);
        }
        return;
      }

      if (!pan.dragging) return;
      const zs = getZoomState(cameraId);
      zs.tx = pan.startTx + (e.clientX - pan.startX);
      zs.ty = pan.startTy + (e.clientY - pan.startY);
      applyVideoZoomTransform(cameraId);
    });

    const endPan = (e) => {
      pan.pointers.delete(e.pointerId);
      if (pan.pointers.size < 2) pan.pinchStartDist = 0;
      if (pan.pointers.size === 0) {
        pan.dragging = false;
        stage.classList.remove('dragging');
      }
    };
    stage.addEventListener('pointerup', endPan);
    stage.addEventListener('pointercancel', endPan);
  }

  // Live sliders (Exposure, Brightness, Saturation, Contrast, Volume, Motion Sensitivity)
  card.addEventListener('input', (e) => {
    const slider = e.target.closest('[data-slider]');
    if (!slider) return;
    const key = slider.dataset.slider;
    const val = Number(slider.value);
    const label = card.querySelector(`[data-val="${key}"]`);

    if (key === 'exposure' || key === 'brightness' || key === 'saturation' || key === 'contrast') {
      setImagePref(cameraId, { [key]: val });
      if (label) {
        label.textContent = key === 'exposure' ? `${(val / 50).toFixed(1)} EV` : `${val}%`;
      }
    } else if (key === 'volume') {
      state.volumes.set(cameraId, val);
      if (label) label.textContent = `${val}%`;
      const ap = state.audioPlayers.get(cameraId);
      if (ap) ap.setVolume(val);
    } else if (key === 'sensitivity') {
      setMotionPref(cameraId, { sensitivity: val });
      if (label) label.textContent = `${val}%`;
    }
  });

  card.addEventListener('click', async (e) => {
    // Tab switch
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      const targetTab = tabBtn.dataset.tab;
      state.activeTab.set(cameraId, targetTab);
      for (const b of card.querySelectorAll('[data-tab]')) {
        b.classList.toggle('active', b.dataset.tab === targetTab);
      }
      for (const p of card.querySelectorAll('[data-pane]')) {
        p.classList.toggle('hidden', p.dataset.pane !== targetTab);
      }
      return;
    }

    // Color filter button
    const filterBtn = e.target.closest('[data-filter]');
    if (filterBtn) {
      const fId = filterBtn.dataset.filter;
      setImagePref(cameraId, { filter: fId });
      updateFilterButtonsUi(card, cameraId);
      const found = COLOR_FILTERS.find((f) => f.id === fId);
      showCardToast(cameraId, `Filter: ${found ? found.label : fId}`);
      return;
    }

    // Motion sub-options (boxes / beep / autoSnapshot)
    const motOptBtn = e.target.closest('[data-motion-opt]');
    if (motOptBtn) {
      const opt = motOptBtn.dataset.motionOpt;
      const cur = getMotionPref(cameraId);
      const nextVal = !cur[opt];
      setMotionPref(cameraId, { [opt]: nextVal });
      motOptBtn.classList.toggle('active', nextVal);
      showCardToast(cameraId, `${motOptBtn.textContent}: ${nextVal ? 'On' : 'Off'}`);
      return;
    }

    const zoomBtn = e.target.closest('[data-zoom]');
    if (zoomBtn) {
      setDigitalZoom(cameraId, zoomBtn.dataset.zoom);
      return;
    }

    const presetBtn = e.target.closest('[data-preset]');
    if (presetBtn) {
      const slot = Number(presetBtn.dataset.preset) || 1;
      const isSaving = state.presetSaveMode.has(cameraId);
      if (isSaving) {
        sendV380Command(cameraId, 'ptz_preset_save', {
          presetId: slot,
          toast: `★ Saved Preset #${slot}`,
        });
        state.presetSaveMode.delete(cameraId);
        const toggleBtn = card.querySelector('[data-action="toggle-preset-save"]');
        if (toggleBtn) toggleBtn.classList.remove('active');
        for (const b of card.querySelectorAll('.preset-btn')) b.classList.remove('save-mode');
      } else {
        sendV380Command(cameraId, 'ptz_preset_goto', {
          presetId: slot,
          toast: `⌂ Going to Preset #${slot}`,
        });
      }
      return;
    }

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      const action = actionBtn.dataset.action;
      const cam = state.cameras.get(cameraId);
      if (!cam) return;

      if (action === 'toggle-run') {
        const isStopped = !cam.status || cam.status.state === 'stopped' || cam.status.state === 'error';
        await api(`/api/cameras/${cameraId}/${isStopped ? 'start' : 'stop'}`, { method: 'POST' });
      } else if (action === 'restart') {
        await api(`/api/cameras/${cameraId}/restart`, { method: 'POST' });
      } else if (action === 'toggle-quality') {
        const nextQuality = cam.quality === 'sd' ? 'hd' : 'sd';
        await api(`/api/cameras/${cameraId}`, {
          method: 'PATCH',
          body: JSON.stringify({ quality: nextQuality }),
        });
      } else if (action === 'toggle-mode') {
        const nextMode = cam.renderMode === 'mjpeg' ? 'mse' : 'mjpeg';
        await api(`/api/cameras/${cameraId}`, {
          method: 'PATCH',
          body: JSON.stringify({ renderMode: nextMode }),
        });
      } else if (action === 'snapshot') {
        const link = document.createElement('a');
        link.href = `/api/cameras/${cameraId}/snapshot.jpg?t=${Date.now()}`;
        link.download = `${(cam.name || cameraId).replace(/[^a-z0-9_-]/gi, '_')}.jpg`;
        link.click();
        showCardToast(cameraId, 'Snapshot saved');
      } else if (action === 'toggle-mic') {
        const nextEnabled = !cam.micEnabled;
        cam.micEnabled = nextEnabled;
        // Unlock AudioContext immediately inside click gesture
        syncMicAudioState(cameraId, nextEnabled);
        showCardToast(cameraId, nextEnabled ? '🎙 Camera Mic Enabled' : '🔇 Camera Mic Muted');
        try {
          await api(`/api/cameras/${cameraId}/mic`, {
            method: 'POST',
            body: JSON.stringify({ enabled: nextEnabled }),
          });
        } catch (err) {
          showCardToast(cameraId, err.message);
        }
      } else if (action === 'toggle-motion') {
        const cur = getMotionPref(cameraId);
        const nextEnabled = !cur.enabled;
        setMotionPref(cameraId, { enabled: nextEnabled });
        const tbBtn = card.querySelector('.cam-toolbar [data-action="toggle-motion"]');
        const paneBtn = card.querySelector('[data-role="motion-toggle-btn"]');
        if (tbBtn) {
          tbBtn.classList.toggle('active-amber', nextEnabled);
          tbBtn.textContent = nextEnabled ? '👁 Motion On' : '👁 Motion';
        }
        if (paneBtn) {
          paneBtn.classList.toggle('active-amber', nextEnabled);
          paneBtn.textContent = nextEnabled ? 'Disable Motion' : 'Enable Motion';
        }
        showCardToast(cameraId, nextEnabled ? '👁 Motion Detection Active' : 'Motion Detection Off');
      } else if (action === 'quick-grayscale') {
        const cur = getImagePref(cameraId);
        const nextFilter = cur.filter === 'grayscale' ? 'normal' : 'grayscale';
        setImagePref(cameraId, { filter: nextFilter });
        updateFilterButtonsUi(card, cameraId);
        showCardToast(cameraId, nextFilter === 'grayscale' ? '⬛ View: Grayscale' : '🎨 View: Color');
      } else if (action === 'reset-image') {
        setImagePref(cameraId, { ...DEFAULT_IMAGE_PREF });
        updateFilterButtonsUi(card, cameraId);
        updateSlidersUi(card, cameraId);
        showCardToast(cameraId, 'Image settings reset');
      } else if (action === 'open-motion-log') {
        openMotionModal();
      } else if (action === 'cloud-playback') {
        openCloudModal(cam.deviceId || '');
      } else if (action === 'toggle-hud') {
        const hud = card.querySelector('[data-role="ptz-hud"]');
        if (hud) {
          const willShow = hud.classList.contains('hidden');
          hud.classList.toggle('hidden', !willShow);
          actionBtn.classList.toggle('active', willShow);
          if (willShow) state.ptzOverlayHidden.delete(cameraId);
          else state.ptzOverlayHidden.add(cameraId);
        }
      } else if (action === 'toggle-controls') {
        const panel = card.querySelector('[data-role="controls-panel"]');
        if (panel) {
          const willOpen = panel.classList.contains('hidden');
          panel.classList.toggle('hidden', !willOpen);
          actionBtn.classList.toggle('active', willOpen);
          if (willOpen) state.openControls.add(cameraId);
          else state.openControls.delete(cameraId);
        }
      } else if (action === 'toggle-invert-lr') {
        if (state.invertLr.has(cameraId)) {
          state.invertLr.delete(cameraId);
          actionBtn.classList.remove('active');
          showCardToast(cameraId, 'Normal L/R');
        } else {
          state.invertLr.add(cameraId);
          actionBtn.classList.add('active');
          showCardToast(cameraId, 'Inverted L/R');
        }
      } else if (action === 'toggle-preset-save') {
        const willSave = !state.presetSaveMode.has(cameraId);
        if (willSave) {
          state.presetSaveMode.add(cameraId);
          actionBtn.classList.add('active');
          for (const b of card.querySelectorAll('.preset-btn')) b.classList.add('save-mode');
          showCardToast(cameraId, 'Click a Preset (1–6) to save current angle', 2800);
        } else {
          state.presetSaveMode.delete(cameraId);
          actionBtn.classList.remove('active');
          for (const b of card.querySelectorAll('.preset-btn')) b.classList.remove('save-mode');
        }
      } else if (action === 'fullscreen') {
        const stage = card.querySelector('.cam-stage');
        if (stage && stage.requestFullscreen) {
          stage.requestFullscreen().catch(() => {});
        }
      } else if (action === 'edit') {
        openCameraModal(cam);
      } else if (action === 'delete') {
        if (confirm(`Remove camera "${cam.name}"?`)) {
          await api(`/api/cameras/${cameraId}`, { method: 'DELETE' });
        }
      }
      return;
    }

    const cmdBtn = e.target.closest('[data-cmd]');
    if (cmdBtn) {
      const cmd = cmdBtn.dataset.cmd;
      const hwGroup = cmdBtn.dataset.hwGroup;
      if (hwGroup) {
        const cur = state.hwStates.get(cameraId) || { light: '', ir: '' };
        cur[hwGroup] = cmd;
        state.hwStates.set(cameraId, cur);
        for (const b of card.querySelectorAll(`[data-hw-group="${hwGroup}"]`)) {
          b.classList.remove('active', 'active-amber', 'active-green');
        }
        cmdBtn.classList.add(cmd === 'light_on' ? 'active-amber' : cmd === 'image_color' ? 'active-green' : 'active');
      }
      sendV380Command(cameraId, cmd);
    }
  });

  // Tap-to-nudge + Press-and-hold PTZ buttons
  const ptzButtons = card.querySelectorAll('[data-ptz]');
  for (const btn of ptzButtons) {
    const rawDir = btn.dataset.ptz;
    let active = false;
    let downAt = 0;
    let nudgeTimer = null;

    const startMove = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      selectCamera(cameraId);
      if (nudgeTimer) {
        clearTimeout(nudgeTimer);
        nudgeTimer = null;
      }
      active = true;
      downAt = performance.now();
      btn.classList.add('pressing');
      try {
        btn.setPointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      const mapped = mapDirection(cameraId, rawDir);
      sendV380Command(cameraId, mapped, { toast: COMMAND_LABELS[rawDir] });
    };

    const stopMove = () => {
      if (!active) return;
      active = false;
      btn.classList.remove('pressing');
      const heldMs = performance.now() - downAt;
      const minStepMs = 300;
      if (heldMs < minStepMs) {
        nudgeTimer = setTimeout(() => {
          nudgeTimer = null;
          sendV380Command(cameraId, 'ptz_stop', { silentToast: true });
        }, Math.max(40, minStepMs - heldMs));
      } else {
        sendV380Command(cameraId, 'ptz_stop', { silentToast: true });
      }
    };

    btn.addEventListener('pointerdown', startMove);
    btn.addEventListener('pointerup', stopMove);
    btn.addEventListener('pointercancel', stopMove);
  }
}

async function sendV380Command(cameraId, command, { durationMs = 0, presetId = 1, toast = null, silentToast = false } = {}) {
  if (!silentToast) {
    showCardToast(cameraId, toast || COMMAND_LABELS[command] || command);
  }
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: 'control', cameraId, command, durationMs, presetId }));
    return;
  }
  try {
    await api(`/api/cameras/${cameraId}/control`, {
      method: 'POST',
      body: JSON.stringify({ command, durationMs, presetId }),
    });
  } catch (err) {
    showCardToast(cameraId, err.message);
  }
}

function updateCardStatus(cam) {
  const card = els.grid.querySelector(`[data-cam-id="${cam.id}"]`);
  if (!card) return;
  const st = cam.status || { state: 'stopped', message: 'Stopped' };

  const badge = card.querySelector('[data-role="badge"]');
  const badgeText = card.querySelector('[data-role="badge-text"]');
  const overlay = card.querySelector('[data-role="overlay"]');
  const overlayMsg = card.querySelector('[data-role="overlay-msg"]');
  const overlayErr = card.querySelector('[data-role="overlay-err"]');
  const hudInfo = card.querySelector('[data-role="hud-info"]');
  const runBtn = card.querySelector('[data-action="toggle-run"]');

  badge.className = `status-badge ${st.state || 'stopped'}`;
  badgeText.textContent = st.state === 'streaming' ? 'LIVE' : st.state || 'Idle';

  const isLive = st.state === 'streaming';
  overlay.classList.toggle('hidden', isLive);
  overlayMsg.textContent = st.message || 'Idle';

  if (st.lastError && !isLive) {
    overlayErr.textContent = st.lastError;
    overlayErr.classList.remove('hidden');
  } else {
    overlayErr.classList.add('hidden');
  }

  const parts = [];
  if (st.source) parts.push(st.source.toUpperCase());
  if (st.width && st.height) parts.push(`${st.width}×${st.height}`);
  if (st.fps > 0) parts.push(`${st.fps} fps`);
  if (parts.length === 0) parts.push((cam.quality || 'hd').toUpperCase());
  hudInfo.textContent = parts.join(' · ');

  if (runBtn) {
    runBtn.textContent = st.state === 'stopped' || st.state === 'error' ? 'Start' : 'Stop';
  }
}

// --- Motion Events Modal ---

function openMotionModal() {
  els.motionModal.classList.remove('hidden');
  loadMotionEvents();
  renderMotionModal();
}

function renderMotionModal() {
  const list = state.motionEvents;
  els.motionEventsGrid.innerHTML = '';
  if (!list || list.length === 0) {
    els.motionLogSummary.textContent =
      'No motion events recorded yet. Enable Motion on any camera to capture movement alerts and snapshots.';
    return;
  }
  els.motionLogSummary.textContent = `${list.length} motion event(s) captured — click any screenshot to preview, zoom & pan:`;
  list.forEach((evt, idx) => {
    const item = document.createElement('div');
    item.className = 'motion-event-card';
    const timeStr = new Date(evt.timestamp).toLocaleString();
    item.innerHTML = `
      ${
        evt.hasImage
          ? `<div class="motion-event-thumb" data-preview-idx="${idx}"><img src="${escapeHtml(evt.imageUrl)}" alt="Motion snapshot" loading="lazy" /></div>`
          : ''
      }
      <div class="motion-event-meta">
        <strong>${escapeHtml(evt.cameraName)}</strong>
        <span>${escapeHtml(timeStr)}</span>
        <div class="motion-event-actions">
          <span>Motion: ${evt.score}%</span>
          <div style="display:flex;gap:4px">
            ${evt.hasImage ? `<button type="button" class="chip-btn" data-preview-idx="${idx}">Preview</button>` : ''}
            ${evt.hasImage ? `<a class="chip-btn" href="${escapeHtml(evt.imageUrl)}" download="${escapeHtml(evt.id)}.jpg" style="text-decoration:none">Save</a>` : ''}
          </div>
        </div>
      </div>
    `;
    for (const trigger of item.querySelectorAll('[data-preview-idx]')) {
      trigger.addEventListener('click', () => openLightbox(idx));
    }
    els.motionEventsGrid.appendChild(item);
  });
}

// --- Enlarged Snapshot Lightbox (Zoom & Pan) ---

const lb = {
  open: false,
  index: 0,
  scale: 1,
  tx: 0,
  ty: 0,
  dragging: false,
  movedDuringDrag: false,
  startX: 0,
  startY: 0,
  startTx: 0,
  startTy: 0,
  pointers: new Map(),
  pinchStartDist: 0,
  pinchStartScale: 1,
};

function getImageEvents() {
  return state.motionEvents.filter((e) => e.hasImage);
}

function applyLightboxTransform() {
  if (lb.scale <= 1.001) {
    lb.scale = 1;
    lb.tx = 0;
    lb.ty = 0;
  } else {
    // Clamp pan so image can't be dragged completely off-screen
    const rect = els.lbStage.getBoundingClientRect();
    const maxX = (rect.width * (lb.scale - 1)) / 2 + 120;
    const maxY = (rect.height * (lb.scale - 1)) / 2 + 120;
    lb.tx = Math.max(-maxX, Math.min(maxX, lb.tx));
    lb.ty = Math.max(-maxY, Math.min(maxY, lb.ty));
  }
  els.lbImage.style.transform = `translate3d(${lb.tx.toFixed(1)}px, ${lb.ty.toFixed(1)}px, 0) scale(${lb.scale.toFixed(3)})`;
  els.lbZoomVal.textContent = `${Math.round(lb.scale * 100)}%`;
  els.lbStage.classList.toggle('can-pan', lb.scale > 1);
  els.lbStage.classList.toggle('dragging', lb.dragging);
}

function resetLightboxView() {
  lb.scale = 1;
  lb.tx = 0;
  lb.ty = 0;
  applyLightboxTransform();
}

function zoomLightboxAt(nextScale, clientX = null, clientY = null) {
  const clamped = Math.max(1, Math.min(8, nextScale));
  if (clamped === lb.scale) return;

  if (clamped === 1) {
    resetLightboxView();
    return;
  }

  if (clientX !== null && clientY !== null) {
    const rect = els.lbStage.getBoundingClientRect();
    const cx = clientX - (rect.left + rect.width / 2);
    const cy = clientY - (rect.top + rect.height / 2);
    const ratio = clamped / lb.scale;
    lb.tx = cx - (cx - lb.tx) * ratio;
    lb.ty = cy - (cy - lb.ty) * ratio;
  } else {
    const ratio = clamped / lb.scale;
    lb.tx *= ratio;
    lb.ty *= ratio;
  }
  lb.scale = clamped;
  applyLightboxTransform();
}

function showLightboxEventAt(index) {
  const imgEvents = getImageEvents();
  if (imgEvents.length === 0) {
    closeLightbox();
    return;
  }
  lb.index = ((index % imgEvents.length) + imgEvents.length) % imgEvents.length;
  const evt = imgEvents[lb.index];
  els.lbImage.src = evt.imageUrl;
  els.lbTitle.textContent = `${evt.cameraName} — Motion ${evt.score}%`;
  els.lbMeta.textContent = `${new Date(evt.timestamp).toLocaleString()} · Event ${lb.index + 1} of ${imgEvents.length}`;
  els.lbDownload.href = evt.imageUrl;
  els.lbDownload.download = `${evt.id}.jpg`;
  els.lbPrev.disabled = imgEvents.length <= 1;
  els.lbNext.disabled = imgEvents.length <= 1;
  resetLightboxView();
}

function openLightbox(motionListIdx) {
  const target = state.motionEvents[motionListIdx];
  const imgEvents = getImageEvents();
  if (!target || !target.hasImage || imgEvents.length === 0) return;
  const imgIdx = Math.max(0, imgEvents.findIndex((e) => e.id === target.id));
  lb.open = true;
  els.lightboxModal.classList.remove('hidden');
  showLightboxEventAt(imgIdx);
}

function closeLightbox() {
  lb.open = false;
  lb.dragging = false;
  lb.pointers.clear();
  els.lightboxModal.classList.add('hidden');
  els.lbImage.removeAttribute('src');
}

document.getElementById('lbClose').addEventListener('click', closeLightbox);
document.getElementById('lbZoomIn').addEventListener('click', () => zoomLightboxAt(lb.scale * 1.35));
document.getElementById('lbZoomOut').addEventListener('click', () => zoomLightboxAt(lb.scale / 1.35));
document.getElementById('lbZoomReset').addEventListener('click', resetLightboxView);
els.lbPrev.addEventListener('click', () => showLightboxEventAt(lb.index - 1));
els.lbNext.addEventListener('click', () => showLightboxEventAt(lb.index + 1));

els.lbStage.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    zoomLightboxAt(lb.scale * factor, e.clientX, e.clientY);
  },
  { passive: false }
);

els.lbStage.addEventListener('dblclick', (e) => {
  e.preventDefault();
  if (lb.scale > 1.2) {
    resetLightboxView();
  } else {
    zoomLightboxAt(2.5, e.clientX, e.clientY);
  }
});

els.lbStage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  els.lbStage.setPointerCapture(e.pointerId);
  lb.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (lb.pointers.size === 2) {
    const pts = Array.from(lb.pointers.values());
    lb.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    lb.pinchStartScale = lb.scale;
    lb.dragging = false;
    return;
  }

  lb.dragging = lb.scale > 1;
  lb.movedDuringDrag = false;
  lb.startX = e.clientX;
  lb.startY = e.clientY;
  lb.startTx = lb.tx;
  lb.startTy = lb.ty;
  applyLightboxTransform();
});

els.lbStage.addEventListener('pointermove', (e) => {
  if (!lb.pointers.has(e.pointerId)) return;
  lb.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (lb.pointers.size === 2) {
    const pts = Array.from(lb.pointers.values());
    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    if (lb.pinchStartDist > 0) {
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      zoomLightboxAt(lb.pinchStartScale * (dist / lb.pinchStartDist), midX, midY);
    }
    return;
  }

  if (!lb.dragging) return;
  const dx = e.clientX - lb.startX;
  const dy = e.clientY - lb.startY;
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) lb.movedDuringDrag = true;
  lb.tx = lb.startTx + dx;
  lb.ty = lb.startTy + dy;
  applyLightboxTransform();
});

const endLbPointer = (e) => {
  lb.pointers.delete(e.pointerId);
  if (lb.pointers.size < 2) lb.pinchStartDist = 0;
  if (lb.pointers.size === 0) {
    lb.dragging = false;
    applyLightboxTransform();
  }
};
els.lbStage.addEventListener('pointerup', endLbPointer);
els.lbStage.addEventListener('pointercancel', endLbPointer);

// --- Add / Edit Camera Modal ---

function updateProtocolFields() {
  const proto = els.camProtocol.value;
  const isRtsp = proto === 'rtsp';
  els.qrGroup.classList.toggle('hidden', isRtsp);
  els.v380Fields.classList.toggle('hidden', isRtsp);
  els.rtspFields.classList.toggle('hidden', !isRtsp);

  if (!els.editCameraId.value) {
    els.camPort.value = isRtsp ? '554' : '8800';
  }

  if (proto === 'v380-lan') {
    els.ipHint.textContent = '(optional — auto-discovers on LAN if empty)';
  } else if (proto === 'v380-cloud') {
    els.ipHint.textContent = '(ignored in Cloud Relay mode)';
  } else {
    els.ipHint.textContent = '(optional — tries LAN first, then Cloud)';
  }
}

function openCameraModal(cam = null, prefill = null) {
  els.formError.classList.add('hidden');
  els.qrParseMsg.textContent = '';
  els.camPassword.type = 'password';
  els.btnTogglePw.textContent = 'Show';

  if (cam) {
    els.modalTitle.textContent = `Edit Camera — ${cam.name}`;
    els.btnSaveCamera.textContent = 'Save Changes';
    els.editCameraId.value = cam.id;
    els.qrInput.value = cam.qrCode || '';
    els.camName.value = cam.name || '';
    els.camProtocol.value = cam.protocol || 'v380-auto';
    els.camDeviceId.value = cam.deviceId || '';
    els.camIp.value = cam.ip || '';
    els.camRtspUrl.value = cam.rtspUrl || '';
    els.camUsername.value = cam.username || 'admin';
    els.camPassword.value = '';
    els.camPassword.placeholder = cam.hasPassword ? 'Leave blank to keep saved password' : 'Camera password';
    els.pwHint.textContent = cam.hasPassword ? '(leave blank to keep existing)' : '(stored encrypted locally)';
    els.camPort.value = cam.port || (cam.protocol === 'rtsp' ? 554 : 8800);
    els.camQuality.value = cam.quality || 'hd';
    els.camRenderMode.value = cam.renderMode || 'mse';
  } else {
    els.modalTitle.textContent = 'Add CCTV Camera';
    els.btnSaveCamera.textContent = 'Add & Stream';
    els.editCameraId.value = '';
    els.qrInput.value = prefill?.qrCode || '';
    els.camName.value = prefill?.name || '';
    els.camProtocol.value = prefill?.protocol || 'v380-auto';
    els.camDeviceId.value = prefill?.deviceId || '';
    els.camIp.value = prefill?.ip || '';
    els.camRtspUrl.value = prefill?.rtspUrl || '';
    els.camUsername.value = prefill?.username || 'admin';
    els.camPassword.value = '';
    els.camPassword.placeholder = 'Enter camera password';
    els.pwHint.textContent = '(stored encrypted locally)';
    els.camPort.value = prefill?.port || 8800;
    els.camQuality.value = 'hd';
    els.camRenderMode.value = 'mse';
  }

  updateProtocolFields();
  els.cameraModal.classList.remove('hidden');
  (prefill?.deviceId ? els.camPassword : els.qrInput).focus();
}

function closeCameraModal() {
  els.cameraModal.classList.add('hidden');
}

async function parseQrString() {
  const raw = els.qrInput.value.trim();
  if (!raw) {
    els.qrParseMsg.textContent = '';
    return;
  }
  try {
    const parsed = await api('/api/qr/parse', {
      method: 'POST',
      body: JSON.stringify({ qr: raw }),
    });
    els.camDeviceId.value = parsed.deviceId;
    if (parsed.username) {
      els.camUsername.value = parsed.username;
    }
    if (!els.camName.value.trim()) {
      els.camName.value = parsed.model ? `V380 ${parsed.deviceId} (${parsed.model})` : `V380 ${parsed.deviceId}`;
    }
    els.qrParseMsg.textContent = `Parsed Device ID ${parsed.deviceId}${parsed.model ? ` · Model ${parsed.model}` : ''}${parsed.username ? ` · User ${parsed.username}` : ''}`;
  } catch (err) {
    els.qrParseMsg.textContent = err.message;
  }
}

// --- LAN Discovery Modal ---

async function runLanDiscovery() {
  els.discoverModal.classList.remove('hidden');
  els.discoverList.innerHTML = '';
  els.discoverStatus.textContent = 'Scanning local network (UDP 10008/10009)...';

  try {
    const { devices } = await api('/api/discover?timeout=2500');
    if (!devices || devices.length === 0) {
      els.discoverStatus.textContent =
        'No V380 cameras replied on LAN. Make sure the camera is powered on and on the same Wi-Fi/subnet — or add it with Device ID + username/password in Auto/Cloud mode.';
      return;
    }
    els.discoverStatus.textContent = `Found ${devices.length} V380 camera(s) on your local network:`;
    for (const dev of devices) {
      const item = document.createElement('div');
      item.className = 'discover-item';
      item.innerHTML = `
        <div class="discover-meta">
          <strong>Device ID: ${escapeHtml(dev.deviceId || 'Unknown')}</strong>
          <span>IP: ${escapeHtml(dev.ip)} · MAC: ${escapeHtml(dev.mac || 'N/A')}</span>
        </div>
        <button class="btn btn-primary btn-sm">Add Camera</button>
      `;
      item.querySelector('button').addEventListener('click', () => {
        els.discoverModal.classList.add('hidden');
        openCameraModal(null, {
          name: `V380 ${dev.deviceId}`,
          protocol: 'v380-lan',
          deviceId: dev.deviceId,
          ip: dev.ip,
          username: dev.deviceId || 'admin',
          port: dev.port || 8800,
        });
      });
      els.discoverList.appendChild(item);
    }
  } catch (err) {
    els.discoverStatus.textContent = `Discovery error: ${err.message}`;
  }
}

// --- V380 24h Cloud Playback Browser & Video Player ---

const cloudState = {
  open: false,
  config: null,
  deviceId: '',
  dates: [],
  selectedDate: '',
  clips: [],
  hourly: [],
  selectedHour: null, // null = all hours, 0..23
  typeFilter: 'all', // 'all' | 'event' | 'cont'
  timeQuery: '',
  visibleLimit: 200,
  activeClipId: null,
  playbackRate: 1,
  autoNext: true,
  playToken: 0,
};

function setCloudError(msg) {
  if (!msg) {
    els.cloudError.classList.add('hidden');
    els.cloudError.textContent = '';
  } else {
    els.cloudError.textContent = msg;
    els.cloudError.classList.remove('hidden');
  }
}

function setCloudVideoOverlay(visible, msg = '', loading = false) {
  els.cloudVideoOverlay.classList.toggle('hidden', !visible);
  els.cloudVideoOverlayMsg.textContent = msg;
  els.cloudSpinner.classList.toggle('hidden', !loading);
}

function updateCloudAuthUi(cfg) {
  cloudState.config = cfg;
  if (cfg && cfg.configured) {
    els.cloudAuthBadge.textContent = `Connected · Account #${cfg.userId}`;
    els.cloudAuthBadge.className = 'stats-pill ok';
    els.cloudUserId.value = String(cfg.userId || '');
    els.cloudAccessToken.value = '';
    els.cloudAccessToken.placeholder = 'Saved (leave blank to keep)';
    els.cloudTokenHint.textContent = '(saved encrypted)';
  } else {
    els.cloudAuthBadge.textContent = 'Not Configured';
    els.cloudAuthBadge.className = 'stats-pill warn';
    els.cloudAccessToken.placeholder = '64-char hex token';
    els.cloudTokenHint.textContent = '(required)';
  }
  if (cfg) {
    els.cloudListHost.value = cfg.listHost || '47.75.159.225:8080';
    els.cloudStreamHost.value = cfg.streamHost || '47.86.94.130';
    els.cloudStreamPort.value = String(cfg.streamPort || 443);
  }
}

function populateCloudDeviceSelect(preferredDeviceId = '') {
  const v380Cams = Array.from(state.cameras.values()).filter(
    (c) => c.protocol && c.protocol.startsWith('v380') && c.deviceId
  );
  els.cloudDeviceSelect.innerHTML = '';

  const seen = new Set();
  for (const cam of v380Cams) {
    if (seen.has(cam.deviceId)) continue;
    seen.add(cam.deviceId);
    const opt = document.createElement('option');
    opt.value = cam.deviceId;
    opt.textContent = `${cam.name} (${cam.deviceId})`;
    els.cloudDeviceSelect.appendChild(opt);
  }

  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = 'Other Device ID...';
  els.cloudDeviceSelect.appendChild(customOpt);

  const desired = preferredDeviceId || cloudState.deviceId || (v380Cams[0] ? v380Cams[0].deviceId : '');
  if (desired && seen.has(desired)) {
    els.cloudDeviceSelect.value = desired;
    els.cloudDeviceCustom.classList.add('hidden');
    cloudState.deviceId = desired;
  } else if (desired) {
    els.cloudDeviceSelect.value = '__custom__';
    els.cloudDeviceCustom.value = desired;
    els.cloudDeviceCustom.classList.remove('hidden');
    cloudState.deviceId = desired;
  } else if (v380Cams.length > 0) {
    els.cloudDeviceSelect.value = v380Cams[0].deviceId;
    els.cloudDeviceCustom.classList.add('hidden');
    cloudState.deviceId = v380Cams[0].deviceId;
  } else {
    els.cloudDeviceSelect.value = '__custom__';
    els.cloudDeviceCustom.classList.remove('hidden');
    cloudState.deviceId = els.cloudDeviceCustom.value.trim();
  }
}

function getActiveCloudDeviceId() {
  if (els.cloudDeviceSelect.value === '__custom__') {
    return els.cloudDeviceCustom.value.trim().replace(/[^0-9]/g, '');
  }
  return els.cloudDeviceSelect.value.trim().replace(/[^0-9]/g, '');
}

function getFilteredCloudClips() {
  let list = cloudState.clips;
  if (cloudState.selectedHour !== null) {
    list = list.filter((c) => c.hour === cloudState.selectedHour);
  }
  if (cloudState.typeFilter === 'event') {
    list = list.filter((c) => c.recType === 3);
  } else if (cloudState.typeFilter === 'cont') {
    list = list.filter((c) => c.recType !== 3);
  }
  const q = cloudState.timeQuery.trim();
  if (q) {
    list = list.filter((c) => c.timeLabel.includes(q));
  }
  return list;
}

function renderCloudTimeline() {
  const hourly =
    cloudState.hourly && cloudState.hourly.length === 24
      ? cloudState.hourly
      : Array.from({ length: 24 }, (_, h) => ({ hour: h, total: 0, events: 0, continuous: 0 }));
  const maxTotal = Math.max(1, ...hourly.map((h) => h.total));

  els.cloudTimelineBars.innerHTML = '';
  for (const h of hourly) {
    const col = document.createElement('button');
    col.type = 'button';
    col.className = `cloud-hour-col ${h.total === 0 ? 'empty' : ''} ${cloudState.selectedHour === h.hour ? 'active' : ''}`;
    const hh = String(h.hour).padStart(2, '0');
    col.title = `${hh}:00–${hh}:59 · ${h.total} clip(s) (${h.events} motion event(s))`;

    const totalPct = h.total > 0 ? Math.max(10, Math.round((h.total / maxTotal) * 100)) : 0;
    const evtPct = h.total > 0 ? Math.round((h.events / h.total) * totalPct) : 0;
    const contPct = Math.max(0, totalPct - evtPct);

    col.innerHTML = `
      <div class="cloud-hour-bar-track">
        ${evtPct > 0 ? `<div class="cloud-hour-bar-evt" style="height:${evtPct}%"></div>` : ''}
        ${contPct > 0 ? `<div class="cloud-hour-bar-cont" style="height:${contPct}%"></div>` : ''}
      </div>
      <span class="cloud-hour-lbl">${hh}</span>
    `;
    col.addEventListener('click', () => {
      cloudState.selectedHour = cloudState.selectedHour === h.hour ? null : h.hour;
      cloudState.visibleLimit = 200;
      renderCloudTimeline();
      renderCloudClipList();
    });
    els.cloudTimelineBars.appendChild(col);
  }

  if (cloudState.selectedHour !== null) {
    const hh = String(cloudState.selectedHour).padStart(2, '0');
    els.cloudHourFilterLabel.textContent = `Filtered to ${hh}:00 – ${hh}:59`;
    els.btnCloudClearHour.classList.remove('hidden');
  } else {
    els.cloudHourFilterLabel.textContent = 'All Hours (click any hour bar to filter)';
    els.btnCloudClearHour.classList.add('hidden');
  }
}

function updateCloudNavButtons() {
  const filtered = getFilteredCloudClips();
  const idx = filtered.findIndex((c) => c.id === cloudState.activeClipId);
  // Clips are sorted newest-first: earlier in time = idx + 1, later in time = idx - 1
  els.btnCloudPrev.disabled = idx === -1 || idx >= filtered.length - 1;
  els.btnCloudNext.disabled = idx <= 0;
}

function renderCloudClipList() {
  const filtered = getFilteredCloudClips();
  els.cloudClipList.innerHTML = '';

  if (filtered.length === 0) {
    els.cloudClipList.innerHTML = `<div class="cloud-empty-list">No cloud clips match the current filter.</div>`;
    els.btnCloudLoadMore.classList.add('hidden');
    updateCloudNavButtons();
    return;
  }

  const slice = filtered.slice(0, cloudState.visibleLimit);
  for (const clip of slice) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `cloud-clip-row ${clip.id === cloudState.activeClipId ? 'active' : ''}`;
    row.dataset.clipId = String(clip.id);
    const isEvt = clip.recType === 3;
    row.innerHTML = `
      <div class="cloud-clip-main">
        <span class="cloud-clip-time">${clip.id === cloudState.activeClipId ? '▶ ' : ''}${escapeHtml(clip.timeLabel)}</span>
        <span class="cloud-badge ${isEvt ? 'event' : 'cont'}">${isEvt ? 'Event' : 'Cont'}</span>
      </div>
      <span class="cloud-clip-meta-right">${clip.durationSec}s · ${escapeHtml(clip.sizeLabel || '')}</span>
    `;
    row.addEventListener('click', () => playCloudClip(clip));
    els.cloudClipList.appendChild(row);
  }

  const remaining = filtered.length - slice.length;
  if (remaining > 0) {
    els.btnCloudLoadMore.textContent = `Load More (${remaining} remaining)`;
    els.btnCloudLoadMore.classList.remove('hidden');
  } else {
    els.btnCloudLoadMore.classList.add('hidden');
  }

  updateCloudNavButtons();
}

function playCloudClip(clip) {
  if (!clip) return;
  const deviceId = getActiveCloudDeviceId();
  if (!deviceId) return;

  cloudState.activeClipId = clip.id;
  cloudState.playToken += 1;
  const myToken = cloudState.playToken;

  // Highlight active row without wiping scroll position if already rendered
  for (const row of els.cloudClipList.querySelectorAll('.cloud-clip-row')) {
    const isThis = Number(row.dataset.clipId) === clip.id;
    row.classList.toggle('active', isThis);
    const tEl = row.querySelector('.cloud-clip-time');
    if (tEl) {
      const clean = tEl.textContent.replace(/^▶\s*/, '');
      tEl.textContent = isThis ? `▶ ${clean}` : clean;
    }
    if (isThis) {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }
  updateCloudNavButtons();

  const label = `${clip.date}_${clip.timeLabel.replace(/:/g, '')}`;
  const playUrl = `/api/cloud/${encodeURIComponent(deviceId)}/clips/${clip.id}/video.mp4?recTime=${clip.recTime}&channel=${clip.channel || 0}`;
  const downloadUrl = `${playUrl}&download=1&label=${encodeURIComponent(label)}`;

  els.cloudClipTitle.textContent = `${clip.date} · ${clip.timeLabel} (${clip.recTypeLabel})`;
  els.cloudClipMeta.textContent = `Duration: ${clip.durationSec}s · Size: ${clip.sizeLabel || '—'} · Clip #${clip.id}`;
  els.btnCloudDownload.href = downloadUrl;
  els.btnCloudDownload.download = `V380_${deviceId}_${label}.mp4`;
  els.btnCloudDownload.classList.remove('hidden');

  setCloudError('');
  setCloudVideoOverlay(true, `Fetching ${clip.timeLabel} (${clip.durationSec}s) from V380 Cloud...`, true);

  els.cloudVideo.pause();
  els.cloudVideo.src = playUrl;
  els.cloudVideo.playbackRate = cloudState.playbackRate;
  els.cloudVideo.load();

  const onCanPlay = () => {
    if (cloudState.playToken !== myToken) return;
    setCloudVideoOverlay(false);
    els.cloudVideo.playbackRate = cloudState.playbackRate;
    els.cloudVideo.play().catch(() => {});
  };
  const onError = () => {
    if (cloudState.playToken !== myToken) return;
    setCloudVideoOverlay(true, 'Failed to load this cloud clip. Your token may have expired — open Token / PCAP Setup to refresh.', false);
  };

  els.cloudVideo.addEventListener('canplay', onCanPlay, { once: true });
  els.cloudVideo.addEventListener('error', onError, { once: true });
}

async function loadCloudClipsForDate(date, forceRefresh = false) {
  const deviceId = getActiveCloudDeviceId();
  if (!deviceId || !date) return;

  cloudState.selectedDate = date;
  cloudState.selectedHour = null;
  cloudState.visibleLimit = 200;
  setCloudError('');
  els.cloudSummary.textContent = `Loading clips for ${date}...`;
  els.cloudClipList.innerHTML = `<div class="cloud-empty-list">Loading cloud clips for ${escapeHtml(date)}...</div>`;

  try {
    const refreshParam = forceRefresh ? '&refresh=1' : '';
    const data = await api(`/api/cloud/${encodeURIComponent(deviceId)}/clips?date=${encodeURIComponent(date)}${refreshParam}`);
    cloudState.clips = Array.isArray(data.clips) ? data.clips : [];
    cloudState.hourly = Array.isArray(data.hourly) ? data.hourly : [];
    const evtCount = cloudState.clips.filter((c) => c.recType === 3).length;
    els.cloudSummary.textContent = `${cloudState.clips.length} clips on ${date} (${evtCount} motion events)`;
    renderCloudTimeline();
    renderCloudClipList();
  } catch (err) {
    cloudState.clips = [];
    cloudState.hourly = [];
    renderCloudTimeline();
    renderCloudClipList();
    setCloudError(err.message);
    els.cloudSummary.textContent = 'Failed to load clips';
  }
}

async function loadCloudDates(forceRefresh = false) {
  const deviceId = getActiveCloudDeviceId();
  if (!cloudState.config || !cloudState.config.configured) {
    els.cloudSetupPanel.classList.remove('hidden');
    els.cloudSummary.textContent = 'Import a PCAP or enter your V380 Cloud token above to start.';
    renderCloudTimeline();
    renderCloudClipList();
    return;
  }
  if (!deviceId) {
    els.cloudSummary.textContent = 'Enter a numeric V380 Device ID to browse recordings.';
    return;
  }

  setCloudError('');
  els.cloudSummary.textContent = `Loading available dates for Device ${deviceId}...`;
  els.cloudDateSelect.innerHTML = '<option>Loading...</option>';

  try {
    const { dates } = await api(`/api/cloud/${encodeURIComponent(deviceId)}/dates`);
    cloudState.dates = Array.isArray(dates) ? dates : [];
    els.cloudDateSelect.innerHTML = '';

    if (cloudState.dates.length === 0) {
      els.cloudDateSelect.innerHTML = '<option value="">No dates found</option>';
      cloudState.clips = [];
      cloudState.hourly = [];
      renderCloudTimeline();
      renderCloudClipList();
      els.cloudSummary.textContent = `No cloud recordings found for Device ${deviceId}.`;
      return;
    }

    for (const d of cloudState.dates) {
      const opt = document.createElement('option');
      opt.value = d.date;
      opt.textContent = d.date;
      els.cloudDateSelect.appendChild(opt);
    }

    const chosen = cloudState.dates[0].date;
    els.cloudDateSelect.value = chosen;
    await loadCloudClipsForDate(chosen, forceRefresh);
  } catch (err) {
    els.cloudDateSelect.innerHTML = '<option value="">Error</option>';
    setCloudError(err.message);
    els.cloudSummary.textContent = 'Could not load cloud dates';
  }
}

async function openCloudModal(preferredDeviceId = '') {
  cloudState.open = true;
  els.cloudModal.classList.remove('hidden');
  setCloudError('');
  els.cloudPcapMsg.textContent = '';
  els.cloudConfigMsg.textContent = '';

  populateCloudDeviceSelect(preferredDeviceId);

  try {
    const cfg = await api('/api/cloud/config');
    updateCloudAuthUi(cfg);
    els.cloudSetupPanel.classList.toggle('hidden', Boolean(cfg.configured));
    if (cfg.configured) {
      await loadCloudDates();
    } else {
      renderCloudTimeline();
      renderCloudClipList();
    }
  } catch (err) {
    setCloudError(err.message);
  }
}

function closeCloudModal() {
  if (!cloudState.open) return;
  cloudState.open = false;
  cloudState.playToken += 1;
  els.cloudVideo.pause();
  els.cloudModal.classList.add('hidden');
}

// Wire Cloud Playback Modal Controls
document.getElementById('btnCloudPlayback').addEventListener('click', () => openCloudModal());
document.getElementById('btnCloseCloud').addEventListener('click', closeCloudModal);
document.getElementById('btnCloudToggleSetup').addEventListener('click', () => {
  els.cloudSetupPanel.classList.toggle('hidden');
});

els.cloudDeviceSelect.addEventListener('change', () => {
  const isCustom = els.cloudDeviceSelect.value === '__custom__';
  els.cloudDeviceCustom.classList.toggle('hidden', !isCustom);
  if (!isCustom) {
    cloudState.deviceId = els.cloudDeviceSelect.value;
    loadCloudDates();
  } else {
    els.cloudDeviceCustom.focus();
  }
});

els.cloudDeviceCustom.addEventListener('change', () => {
  cloudState.deviceId = getActiveCloudDeviceId();
  if (cloudState.deviceId) loadCloudDates();
});

els.cloudDateSelect.addEventListener('change', () => {
  if (els.cloudDateSelect.value) {
    loadCloudClipsForDate(els.cloudDateSelect.value);
  }
});

document.getElementById('btnCloudRefresh').addEventListener('click', () => loadCloudDates(true));

els.btnCloudClearHour.addEventListener('click', () => {
  cloudState.selectedHour = null;
  cloudState.visibleLimit = 200;
  renderCloudTimeline();
  renderCloudClipList();
});

for (const chip of document.querySelectorAll('[data-cloud-filter]')) {
  chip.addEventListener('click', () => {
    for (const c of document.querySelectorAll('[data-cloud-filter]')) c.classList.remove('active');
    chip.classList.add('active');
    cloudState.typeFilter = chip.dataset.cloudFilter;
    cloudState.visibleLimit = 200;
    renderCloudClipList();
  });
}

els.cloudTimeSearch.addEventListener('input', () => {
  cloudState.timeQuery = els.cloudTimeSearch.value;
  cloudState.visibleLimit = 200;
  renderCloudClipList();
});

els.btnCloudLoadMore.addEventListener('click', () => {
  cloudState.visibleLimit += 200;
  renderCloudClipList();
});

els.btnCloudPrev.addEventListener('click', () => {
  const filtered = getFilteredCloudClips();
  const idx = filtered.findIndex((c) => c.id === cloudState.activeClipId);
  if (idx !== -1 && idx + 1 < filtered.length) {
    playCloudClip(filtered[idx + 1]);
  }
});

els.btnCloudNext.addEventListener('click', () => {
  const filtered = getFilteredCloudClips();
  const idx = filtered.findIndex((c) => c.id === cloudState.activeClipId);
  if (idx > 0) {
    playCloudClip(filtered[idx - 1]);
  }
});

for (const spdBtn of document.querySelectorAll('[data-cloud-speed]')) {
  spdBtn.addEventListener('click', () => {
    for (const b of document.querySelectorAll('[data-cloud-speed]')) b.classList.remove('active');
    spdBtn.classList.add('active');
    cloudState.playbackRate = Number(spdBtn.dataset.cloudSpeed) || 1;
    els.cloudVideo.playbackRate = cloudState.playbackRate;
  });
}

els.btnCloudAutoNext.addEventListener('click', () => {
  cloudState.autoNext = !cloudState.autoNext;
  els.btnCloudAutoNext.classList.toggle('active-green', cloudState.autoNext);
  els.btnCloudAutoNext.textContent = cloudState.autoNext ? 'Auto-Next: On' : 'Auto-Next: Off';
});

els.cloudVideo.addEventListener('ended', () => {
  if (!cloudState.autoNext || !cloudState.open) return;
  const filtered = getFilteredCloudClips();
  const idx = filtered.findIndex((c) => c.id === cloudState.activeClipId);
  // Advance chronologically forward in time (idx - 1 in newest-first list)
  if (idx > 0) {
    playCloudClip(filtered[idx - 1]);
  }
});

document.getElementById('btnCloudImportPcap').addEventListener('click', async () => {
  const file = els.cloudPcapFile.files && els.cloudPcapFile.files[0];
  if (!file) {
    els.cloudPcapMsg.textContent = 'Select a .pcap or .pcapng file first.';
    return;
  }
  els.cloudPcapMsg.textContent = `Uploading & parsing ${file.name}...`;
  setCloudError('');
  try {
    const res = await fetch('/api/cloud/import-pcap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);

    updateCloudAuthUi(data.config);
    els.cloudPcapMsg.textContent = `Imported! Account #${data.config.userId} · Stream ${data.config.streamHost}:${data.config.streamPort}`;
    if (data.detectedDeviceId && !getActiveCloudDeviceId()) {
      populateCloudDeviceSelect(data.detectedDeviceId);
    }
    els.cloudSetupPanel.classList.add('hidden');
    await loadCloudDates();
  } catch (err) {
    els.cloudPcapMsg.textContent = err.message;
  }
});

els.cloudConfigForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.cloudConfigMsg.textContent = 'Saving...';
  setCloudError('');
  try {
    const payload = {
      userId: Number(els.cloudUserId.value),
      listHost: els.cloudListHost.value.trim(),
      streamHost: els.cloudStreamHost.value.trim(),
      streamPort: Number(els.cloudStreamPort.value) || 443,
    };
    if (els.cloudAccessToken.value.trim()) {
      payload.accessToken = els.cloudAccessToken.value.trim();
    }
    const { config } = await api('/api/cloud/config', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    updateCloudAuthUi(config);
    els.cloudConfigMsg.textContent = 'Saved encrypted!';
    els.cloudSetupPanel.classList.add('hidden');
    await loadCloudDates();
  } catch (err) {
    els.cloudConfigMsg.textContent = err.message;
  }
});

// --- Wire Global Controls ---

document.getElementById('btnAddCamera').addEventListener('click', () => openCameraModal());
document.getElementById('btnEmptyAdd').addEventListener('click', () => openCameraModal());
document.getElementById('btnDiscover').addEventListener('click', runLanDiscovery);
document.getElementById('btnEmptyDiscover').addEventListener('click', runLanDiscovery);
document.getElementById('btnRescan').addEventListener('click', runLanDiscovery);
document.getElementById('btnCloseDiscover').addEventListener('click', () => els.discoverModal.classList.add('hidden'));
document.getElementById('btnDoneDiscover').addEventListener('click', () => els.discoverModal.classList.add('hidden'));
document.getElementById('btnMotionLog').addEventListener('click', openMotionModal);
document.getElementById('btnCloseMotion').addEventListener('click', () => els.motionModal.classList.add('hidden'));
document.getElementById('btnDoneMotion').addEventListener('click', () => els.motionModal.classList.add('hidden'));
document.getElementById('btnClearMotion').addEventListener('click', async () => {
  if (!state.motionEvents.length || confirm('Clear all recorded motion events and snapshots?')) {
    await api('/api/motion/events', { method: 'DELETE' });
  }
});
document.getElementById('btnCloseModal').addEventListener('click', closeCameraModal);
document.getElementById('btnCancelModal').addEventListener('click', closeCameraModal);
els.camProtocol.addEventListener('change', updateProtocolFields);
els.btnParseQr.addEventListener('click', parseQrString);
els.qrInput.addEventListener('paste', () => setTimeout(parseQrString, 30));
els.qrInput.addEventListener('change', parseQrString);

els.btnTogglePw.addEventListener('click', () => {
  const hidden = els.camPassword.type === 'password';
  els.camPassword.type = hidden ? 'text' : 'password';
  els.btnTogglePw.textContent = hidden ? 'Hide' : 'Show';
});

for (const btn of document.querySelectorAll('[data-layout]')) {
  btn.addEventListener('click', () => {
    for (const b of document.querySelectorAll('[data-layout]')) b.classList.remove('active');
    btn.classList.add('active');
    const layout = btn.dataset.layout;
    els.grid.className = `camera-grid layout-${layout}`;
  });
}

els.cameraForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.formError.classList.add('hidden');

  const editId = els.editCameraId.value;
  const payload = {
    name: els.camName.value.trim(),
    protocol: els.camProtocol.value,
    qrCode: els.qrInput.value.trim(),
    deviceId: els.camDeviceId.value.trim(),
    ip: els.camIp.value.trim(),
    rtspUrl: els.camRtspUrl.value.trim(),
    port: Number(els.camPort.value) || (els.camProtocol.value === 'rtsp' ? 554 : 8800),
    username: els.camUsername.value.trim() || 'admin',
    quality: els.camQuality.value,
    renderMode: els.camRenderMode.value,
    autoStart: true,
  };

  if (!editId || els.camPassword.value !== '') {
    payload.password = els.camPassword.value;
  }

  try {
    if (editId) {
      await api(`/api/cameras/${editId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
    } else {
      await api('/api/cameras', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    }
    closeCameraModal();
  } catch (err) {
    els.formError.textContent = err.message;
    els.formError.classList.remove('hidden');
  }
});

// Resume any already-enabled mic AudioContext on first user gesture
document.addEventListener(
  'pointerdown',
  () => {
    for (const ap of state.audioPlayers.values()) {
      if (ap.active && ap.ctx && ap.ctx.state === 'suspended') {
        ap.ctx.resume().catch(() => {});
      }
    }
  },
  { passive: true }
);

// Close modals on Escape + Keyboard PTZ / Zoom for selected V380 camera
const KEY_TO_PTZ = {
  ArrowUp: 'ptz_up',
  KeyW: 'ptz_up',
  ArrowDown: 'ptz_down',
  KeyS: 'ptz_down',
  ArrowLeft: 'ptz_left',
  KeyA: 'ptz_left',
  ArrowRight: 'ptz_right',
  KeyD: 'ptz_right',
};

function isTypingInForm(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function getKeyboardTargetCameraId() {
  if (
    lb.open ||
    cloudState.open ||
    !els.cameraModal.classList.contains('hidden') ||
    !els.discoverModal.classList.contains('hidden') ||
    !els.motionModal.classList.contains('hidden')
  ) {
    return null;
  }
  const fsEl = document.fullscreenElement;
  if (fsEl) {
    const card = fsEl.closest('.cam-card');
    if (card) return card.dataset.camId;
  }
  if (state.selectedCameraId && state.cameras.has(state.selectedCameraId)) {
    return state.selectedCameraId;
  }
  return null;
}

document.addEventListener('keydown', (e) => {
  if (lb.open) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeLightbox();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      showLightboxEventAt(lb.index - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      showLightboxEventAt(lb.index + 1);
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomLightboxAt(lb.scale * 1.25);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      zoomLightboxAt(lb.scale / 1.25);
    } else if (e.key === '0') {
      e.preventDefault();
      resetLightboxView();
    }
    return;
  }

  if (e.key === 'Escape') {
    closeCloudModal();
    closeCameraModal();
    els.discoverModal.classList.add('hidden');
    els.motionModal.classList.add('hidden');
    return;
  }
  if (isTypingInForm(e.target)) return;

  const camId = getKeyboardTargetCameraId();
  if (!camId) return;
  const cam = state.cameras.get(camId);
  if (!cam || !cam.protocol || !cam.protocol.startsWith('v380')) return;

  const dir = KEY_TO_PTZ[e.code];
  if (dir) {
    e.preventDefault();
    if (e.repeat || state.activeKeyDir === dir) return;
    state.activeKeyDir = dir;
    sendV380Command(camId, mapDirection(camId, dir), { toast: COMMAND_LABELS[dir] });
    return;
  }

  if (e.code === 'Space') {
    e.preventDefault();
    state.activeKeyDir = null;
    sendV380Command(camId, 'ptz_stop');
  } else if (e.code === 'KeyH') {
    e.preventDefault();
    sendV380Command(camId, 'ptz_home');
  } else if (e.key === '+' || e.key === '=') {
    e.preventDefault();
    setDigitalZoom(camId, 'in');
  } else if (e.key === '-' || e.key === '_') {
    e.preventDefault();
    setDigitalZoom(camId, 'out');
  } else if (e.key === '0') {
    e.preventDefault();
    setDigitalZoom(camId, 'reset');
  }
});

document.addEventListener('keyup', (e) => {
  const dir = KEY_TO_PTZ[e.code];
  if (!dir || state.activeKeyDir !== dir) return;
  state.activeKeyDir = null;
  const camId = getKeyboardTargetCameraId();
  if (camId) {
    sendV380Command(camId, 'ptz_stop', { silentToast: true });
  }
});

// Re-clamp video pan transforms when window resizes or fullscreen toggles
const reclampAllVideoZooms = () => {
  for (const id of state.zoomStates.keys()) {
    applyVideoZoomTransform(id);
  }
};
window.addEventListener('resize', reclampAllVideoZooms);
document.addEventListener('fullscreenchange', reclampAllVideoZooms);

// Boot
checkHealth();
loadMotionEvents();
connectWs();
