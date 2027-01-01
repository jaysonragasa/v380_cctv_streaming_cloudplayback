'use strict';

const WS_FRAME_INIT = 1;
const WS_FRAME_SEGMENT = 2;
const WS_FRAME_JPEG = 3;
const WS_FRAME_AUDIO = 4;

const STORAGE_IMAGE_KEY = 'v380_hub_image_prefs_v1';
const STORAGE_MOTION_KEY = 'v380_hub_motion_prefs_v1';
const STORAGE_AMP_KEY = 'v380_hub_amp_prefs_v2';
const STORAGE_CLOUD_FX_KEY = 'v380_hub_cloud_fx_v2';
const STORAGE_CLOUD_ZONES_KEY = 'v380_hub_cloud_zones_v1';
const STORAGE_TARGET_LOCK_KEY = 'v380_hub_target_lock_v1';
const STORAGE_ANALYZE_SENS_KEY = 'v380_hub_analyze_sens_v1';
const STORAGE_ANALYZE_MINSIZE_KEY = 'v380_hub_analyze_minsize_v1';
const STORAGE_ANALYZE_LOCAL_ONLY_KEY = 'v380_hub_analyze_local_only_v1';
const STORAGE_MINIMIZED_KEY = 'v380_hub_minimized_v1';
const STORAGE_VTABS_KEY = 'v380_hub_vtabs_v1';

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
  showBoxes: false,
  showFlow: true,
  showVector: false,
  beep: false,
  autoSnapshot: true,
};

const DEFAULT_AMP_PREF = {
  enabled: false,
  quality: 'hd', // 'hd' (WebGL native full-HD GPU) | 'sd' (fast 448x252 CPU)
  strength: 7, // 1..50 (alpha magnification factor)
  speed: 45, // 10..95 (temporal frequency band: slow sway -> fast vibration)
  noiseGate: 5, // 0..25 (suppresses H.264 compression grain)
  smooth: 2, // 0..2 (0 = Off, 1 = Low, 2 = High)
  mode: 'phase', // 'phase' (MIT Riesz Pyramid) | 'warp' (pixel warp) | 'vibration' (heat map)
  vibDimBg: true, // dim background in Vibration Map mode (toggle off for full-brightness video)
  pitchUm: 2.8, // camera sensor pixel pitch p (µm)
  distanceM: 3.0, // distance D from lens to target (m)
  focalMm: 3.6, // lens focal length f (mm)
};

function normalizeAmpQuality(q) {
  return q === 'sd' ? 'sd' : 'hd';
}

function normalizeAmpMode(mode) {
  if (mode === 'warp' || mode === 'vibration' || mode === 'phase') return mode;
  return 'phase'; // upgrade legacy 'eulerian' to MIT Riesz Phase-Based
}

function formatPhysicalDisplacement(pxSensor, pref) {
  const p = Math.max(0.5, Number(pref.pitchUm) || 2.8);
  const D = Math.max(0.1, Number(pref.distanceM) || 3.0);
  const f = Math.max(0.5, Number(pref.focalMm) || 3.6);
  // ΔX_real (mm) = Δx_pixel * (p [µm] * D [m] / f [mm])
  const mm = pxSensor * ((p * D) / f);
  if (mm < 0.005) return '0.00 px · 0 µm';
  if (mm < 1.0) return `${pxSensor.toFixed(2)} px · ${Math.round(mm * 1000)} µm`;
  return `${pxSensor.toFixed(2)} px · ${mm.toFixed(2)} mm`;
}

function formatMotionDirection(dx, dy) {
  const angle = Math.atan2(dy, dx); // radians, +x right, +y down
  const octant = Math.round(angle / (Math.PI / 4));
  const map = {
    0: '→ Right',
    1: '↘ Down-Right',
    2: '↓ Down',
    3: '↙ Down-Left',
    4: '← Left',
    '-4': '← Left',
    '-3': '↖ Up-Left',
    '-2': '↑ Up',
    '-1': '↗ Up-Right',
  };
  return map[octant] || '';
}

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
  webcamPlayers: new Map(), // id -> WebcamPlayer
  audioPlayers: new Map(), // id -> AlawAudioPlayer
  motionDetectors: new Map(), // id -> MotionDetector
  motionAmplifiers: new Map(), // id -> MotionAmplifier
  blobUrls: new Map(), // id -> latest MJPEG objectURL
  openControls: new Set(),
  minimizedCams: new Set(Array.isArray(loadJsonPref(STORAGE_MINIMIZED_KEY)) ? loadJsonPref(STORAGE_MINIMIZED_KEY) : []),
  maximizedCamId: null,
  vtabsEnabled: localStorage.getItem(STORAGE_VTABS_KEY) !== '0', // Enabled by default (Windows taskbar style)
  gridLayout: 'auto',
  draggedCamId: null,
  activeTab: new Map(), // id -> 'ptz' | 'light' | 'filters' | 'motion'
  ptzOverlayHidden: new Set(),
  invertLr: new Set(),
  presetSaveMode: new Set(),
  zoomStates: new Map(), // id -> { scale: 1..6, tx: 0, ty: 0 }
  volumes: new Map(), // id -> 0..100
  hwStates: new Map(), // id -> { light: '', ir: '' }
  imagePrefs: loadJsonPref(STORAGE_IMAGE_KEY),
  motionPrefs: loadJsonPref(STORAGE_MOTION_KEY),
  ampPrefs: loadJsonPref(STORAGE_AMP_KEY),
  motionEvents: [],
  soundActivity: new Map(), // id -> { level, excess, active, bars, ts }
  topSoundCameraId: null,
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
  allMinimizedState: document.getElementById('allMinimizedState'),
  minimizedDock: document.getElementById('minimizedDock'),
  btnVerticalTabs: document.getElementById('btnVerticalTabs'),
  vtabsSidebar: document.getElementById('vtabsSidebar'),
  vtabsList: document.getElementById('vtabsList'),
  btnVtabRestoreAll: document.getElementById('btnVtabRestoreAll'),
  liveSummary: document.getElementById('liveSummary'),
  wsBadge: document.getElementById('wsBadge'),
  soundSourceBadge: document.getElementById('soundSourceBadge'),
  soundSourceEq: document.getElementById('soundSourceEq'),
  soundSourceText: document.getElementById('soundSourceText'),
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
  webcamFields: document.getElementById('webcamFields'),
  authFields: document.getElementById('authFields'),
  streamOptionFields: document.getElementById('streamOptionFields'),
  camWebcamDevice: document.getElementById('camWebcamDevice'),
  camWebcamRes: document.getElementById('camWebcamRes'),
  btnDetectWebcams: document.getElementById('btnDetectWebcams'),
  webcamDetectMsg: document.getElementById('webcamDetectMsg'),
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

  // Cloud Playback floating window
  cloudModal: document.getElementById('cloudModal'),
  cloudWindowHeader: document.getElementById('cloudWindowHeader'),
  btnCloudMinimize: document.getElementById('btnCloudMinimize'),
  btnCloudMaximize: document.getElementById('btnCloudMaximize'),
  cloudMiniBar: document.getElementById('cloudMiniBar'),
  cloudMiniTitle: document.getElementById('cloudMiniTitle'),
  btnCloudRestore: document.getElementById('btnCloudRestore'),
  btnCloudMiniClose: document.getElementById('btnCloudMiniClose'),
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
  btnCloudDownloadDay: document.getElementById('btnCloudDownloadDay'),
  btnCloudDownloadAll: document.getElementById('btnCloudDownloadAll'),
  cloudDlBanner: document.getElementById('cloudDlBanner'),
  cloudDlTitle: document.getElementById('cloudDlTitle'),
  cloudDlSub: document.getElementById('cloudDlSub'),
  cloudDlFill: document.getElementById('cloudDlFill'),
  btnCloudDlCancel: document.getElementById('btnCloudDlCancel'),
  btnCloudDlDismiss: document.getElementById('btnCloudDlDismiss'),
  cloudAnalyzeSens: document.getElementById('cloudAnalyzeSens'),
  cloudAnalyzeSensVal: document.getElementById('cloudAnalyzeSensVal'),
  cloudAnalyzeMinSize: document.getElementById('cloudAnalyzeMinSize'),
  cloudAnalyzeMinSizeVal: document.getElementById('cloudAnalyzeMinSizeVal'),
  btnCloudAnalyzeSelected: document.getElementById('btnCloudAnalyzeSelected'),
  btnCloudAnalyzeDay: document.getElementById('btnCloudAnalyzeDay'),
  btnCloudAnalyzeAll: document.getElementById('btnCloudAnalyzeAll'),
  btnCloudLocalOnly: document.getElementById('btnCloudLocalOnly'),
  btnCloudTargetLock: document.getElementById('btnCloudTargetLock'),
  btnCloudEditZones: document.getElementById('btnCloudEditZones'),
  cloudZoneBar: document.getElementById('cloudZoneBar'),
  btnZonePresetClock: document.getElementById('btnZonePresetClock'),
  btnCloudClearZones: document.getElementById('btnCloudClearZones'),
  cloudZoneHint: document.getElementById('cloudZoneHint'),
  cloudZoneOverlay: document.getElementById('cloudZoneOverlay'),
  cloudAnBanner: document.getElementById('cloudAnBanner'),
  cloudAnTitle: document.getElementById('cloudAnTitle'),
  cloudAnSub: document.getElementById('cloudAnSub'),
  cloudAnFill: document.getElementById('cloudAnFill'),
  btnCloudAnCancel: document.getElementById('btnCloudAnCancel'),
  btnCloudAnDismiss: document.getElementById('btnCloudAnDismiss'),
  cloudAnalysisCanvas: document.getElementById('cloudAnalysisCanvas'),
  btnCloudAnalysisOverlay: document.getElementById('btnCloudAnalysisOverlay'),
  btnTrackPlayPause: document.getElementById('btnTrackPlayPause'),
  trackTimecode: document.getElementById('trackTimecode'),
  trackPrecisionBadge: document.getElementById('trackPrecisionBadge'),
  trackMoveNav: document.getElementById('trackMoveNav'),
  btnTrackPrevMove: document.getElementById('btnTrackPrevMove'),
  btnTrackNextMove: document.getElementById('btnTrackNextMove'),
  trackMoveCount: document.getElementById('trackMoveCount'),
  btnTrackZoomOut: document.getElementById('btnTrackZoomOut'),
  trackZoomSlider: document.getElementById('trackZoomSlider'),
  btnTrackZoomIn: document.getElementById('btnTrackZoomIn'),
  btnTrackZoomFit: document.getElementById('btnTrackZoomFit'),
  trackZoomVal: document.getElementById('trackZoomVal'),
  cloudTrackViewport: document.getElementById('cloudTrackViewport'),
  cloudTrackInner: document.getElementById('cloudTrackInner'),
  cloudTrackRuler: document.getElementById('cloudTrackRuler'),
  cloudTrackLane: document.getElementById('cloudTrackLane'),
  cloudTrackPlayed: document.getElementById('cloudTrackPlayed'),
  cloudTrackWaveCanvas: document.getElementById('cloudTrackWaveCanvas'),
  cloudTrackSegments: document.getElementById('cloudTrackSegments'),
  cloudTrackPlayhead: document.getElementById('cloudTrackPlayhead'),
  btnCloudSelectFiltered: document.getElementById('btnCloudSelectFiltered'),
  btnCloudClearSelection: document.getElementById('btnCloudClearSelection'),
  cloudSummary: document.getElementById('cloudSummary'),
  cloudError: document.getElementById('cloudError'),
  cloudHourFilterLabel: document.getElementById('cloudHourFilterLabel'),
  btnCloudClearHour: document.getElementById('btnCloudClearHour'),
  cloudTimelineBars: document.getElementById('cloudTimelineBars'),
  cloudVideo: document.getElementById('cloudVideo'),
  cloudAmpCanvas: document.getElementById('cloudAmpCanvas'),
  cloudMotionCanvas: document.getElementById('cloudMotionCanvas'),
  cloudMotionPill: document.getElementById('cloudMotionPill'),
  cloudHudAmp: document.getElementById('cloudHudAmp'),
  cloudVideoOverlay: document.getElementById('cloudVideoOverlay'),
  cloudSpinner: document.getElementById('cloudSpinner'),
  cloudVideoOverlayMsg: document.getElementById('cloudVideoOverlayMsg'),
  cloudClipTitle: document.getElementById('cloudClipTitle'),
  cloudClipMeta: document.getElementById('cloudClipMeta'),
  btnCloudPrev: document.getElementById('btnCloudPrev'),
  btnCloudNext: document.getElementById('btnCloudNext'),
  btnCloudAutoNext: document.getElementById('btnCloudAutoNext'),
  btnCloudMotion: document.getElementById('btnCloudMotion'),
  btnCloudMotionPane: document.getElementById('btnCloudMotionPane'),
  btnCloudAmp: document.getElementById('btnCloudAmp'),
  btnCloudAmpPane: document.getElementById('btnCloudAmpPane'),
  btnCloudFxPanel: document.getElementById('btnCloudFxPanel'),
  btnCloudToggleFavorite: document.getElementById('btnCloudToggleFavorite'),
  btnCloudToggleViewed: document.getElementById('btnCloudToggleViewed'),
  btnCloudTabFavorites: document.getElementById('btnCloudTabFavorites'),
  cloudFavScopeBar: document.getElementById('cloudFavScopeBar'),
  cloudFavBarLabel: document.getElementById('cloudFavBarLabel'),
  btnFavScopeCamera: document.getElementById('btnFavScopeCamera'),
  btnFavScopeAll: document.getElementById('btnFavScopeAll'),
  cloudFxPanel: document.getElementById('cloudFxPanel'),
  cloudMotionScore: document.getElementById('cloudMotionScore'),
  cloudMotionMeter: document.getElementById('cloudMotionMeter'),
  cloudMotSens: document.getElementById('cloudMotSens'),
  cloudMotSensVal: document.getElementById('cloudMotSensVal'),
  cloudAmpStrength: document.getElementById('cloudAmpStrength'),
  cloudAmpStrengthVal: document.getElementById('cloudAmpStrengthVal'),
  cloudAmpSpeed: document.getElementById('cloudAmpSpeed'),
  cloudAmpSpeedVal: document.getElementById('cloudAmpSpeedVal'),
  cloudAmpNoiseGate: document.getElementById('cloudAmpNoiseGate'),
  cloudAmpNoiseGateVal: document.getElementById('cloudAmpNoiseGateVal'),
  cloudAmpSmooth: document.getElementById('cloudAmpSmooth'),
  cloudAmpSmoothVal: document.getElementById('cloudAmpSmoothVal'),
  cloudAmpDisp: document.getElementById('cloudAmpDisp'),
  cloudAmpPitch: document.getElementById('cloudAmpPitch'),
  cloudAmpDist: document.getElementById('cloudAmpDist'),
  cloudAmpFocal: document.getElementById('cloudAmpFocal'),
  btnCloudAmpReset: document.getElementById('btnCloudAmpReset'),
  btnCloudVibDim: document.getElementById('btnCloudVibDim'),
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
  return {
    ...DEFAULT_MOTION_PREF,
    ...(state.motionPrefs[cameraId] || {}),
    showBoxes: false,
    showVector: false,
  };
}

function setMotionPref(cameraId, patch) {
  state.motionPrefs[cameraId] = { ...getMotionPref(cameraId), ...patch };
  saveJsonPref(STORAGE_MOTION_KEY, state.motionPrefs);
  const det = state.motionDetectors.get(cameraId);
  if (det) det.updateConfig(state.motionPrefs[cameraId]);
}

function getAmpPref(cameraId) {
  const merged = { ...DEFAULT_AMP_PREF, ...(state.ampPrefs[cameraId] || {}) };
  merged.mode = normalizeAmpMode(merged.mode);
  merged.quality = normalizeAmpQuality(merged.quality);
  return merged;
}

function formatAmpSpeedLabel(speed) {
  if (speed <= 25) return `${speed}% (Slow)`;
  if (speed >= 70) return `${speed}% (Fast)`;
  return `${speed}% (Med)`;
}

function formatAmpSmoothLabel(smooth) {
  if (smooth <= 0) return 'Off';
  if (smooth === 1) return 'Low';
  return 'High';
}

function setAmpPref(cameraId, patch) {
  const next = { ...getAmpPref(cameraId), ...patch };
  state.ampPrefs[cameraId] = next;
  saveJsonPref(STORAGE_AMP_KEY, state.ampPrefs);
  const amp = state.motionAmplifiers.get(cameraId);
  if (amp) amp.updateConfig(next);

  const card = els.grid.querySelector(`[data-cam-id="${cameraId}"]`);
  if (card) {
    const tbBtn = card.querySelector('.cam-toolbar [data-action="toggle-amp"]');
    const paneBtn = card.querySelector('[data-role="amp-toggle-btn"]');
    const hudAmp = card.querySelector('[data-role="hud-amp"]');
    if (tbBtn) {
      tbBtn.classList.toggle('active-purple', next.enabled);
      tbBtn.textContent = next.enabled ? `⚡ Amp ${next.strength}×` : '⚡ Amplify';
    }
    if (paneBtn) {
      paneBtn.classList.toggle('active-purple', next.enabled);
      paneBtn.textContent = next.enabled ? 'Disable Amplify' : 'Enable Amplify';
    }
    if (hudAmp) {
      const qTag = next.quality === 'sd' ? 'SD' : 'HD';
      hudAmp.classList.toggle('hidden', !next.enabled);
      hudAmp.textContent =
        next.mode === 'vibration'
          ? `🔬 VIB ${next.strength}× ${qTag}`
          : next.mode === 'warp'
            ? `🌊 WARP ${next.strength}× ${qTag}`
            : `✨ PHASE ${next.strength}× ${qTag}`;
    }
    for (const qb of card.querySelectorAll('[data-amp-quality]')) {
      qb.classList.toggle('active', qb.dataset.ampQuality === next.quality);
    }
  }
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
  const pref = getImagePref(cameraId);
  const css = buildFilterCss(pref);
  for (const media of card.querySelectorAll('.cam-video, .cam-mjpeg, .amp-canvas')) {
    media.style.filter = css;
  }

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
    this.noiseFloor = null;
    this.holdUntil = 0;
    this.lastPacketAt = 0;
    this.decayTimer = null;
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
    this.noiseFloor = null;
    this.holdUntil = 0;
    this.ensureContext();
    if (!this.decayTimer) {
      this.decayTimer = setInterval(() => {
        if (!this.active) return;
        const now = Date.now();
        if (now - this.lastPacketAt > 400 && this.onLevel) {
          this.onLevel({ level: 0, excess: 0, active: now < this.holdUntil, bars: [12, 12, 12, 12] });
        }
      }, 220);
    }
  }

  disable() {
    this.active = false;
    this.nextTime = 0;
    this.noiseFloor = null;
    this.holdUntil = 0;
    if (this.decayTimer) {
      clearInterval(this.decayTimer);
      this.decayTimer = null;
    }
    if (this.onLevel) this.onLevel({ level: 0, excess: 0, active: false, bars: [12, 12, 12, 12] });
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

    const len = bytes.length;
    const pcm = new Float32Array(len);
    let sumSq = 0;
    const bandSums = [0, 0, 0, 0];
    const bandCounts = [0, 0, 0, 0];
    for (let i = 0; i < len; i++) {
      const s = ALAW_TABLE[bytes[i]];
      pcm[i] = s;
      const sq = s * s;
      sumSq += sq;
      const bi = Math.min(3, Math.floor((i * 4) / len));
      bandSums[bi] += sq;
      bandCounts[bi] += 1;
    }

    const rms = Math.sqrt(sumSq / len);
    const level = Math.min(100, Math.round(rms * 340));
    const bars = bandSums.map((bSum, idx) => {
      const bRms = bandCounts[idx] > 0 ? Math.sqrt(bSum / bandCounts[idx]) : 0;
      return Math.max(15, Math.min(100, Math.round(bRms * 380)));
    });

    const now = Date.now();
    this.lastPacketAt = now;
    if (this.noiseFloor === null) {
      this.noiseFloor = Math.min(level, 22);
    } else if (level <= this.noiseFloor + 10) {
      this.noiseFloor = this.noiseFloor * 0.94 + level * 0.06;
    } else {
      this.noiseFloor = this.noiseFloor * 0.996 + level * 0.004;
    }

    const excess = Math.max(0, level - this.noiseFloor);
    const instantActive = level >= 12 && (excess >= 8 || level >= 36);
    if (instantActive) {
      this.holdUntil = now + 1150;
    }
    const isActive = instantActive || now < this.holdUntil;

    if (this.onLevel) {
      this.onLevel({ level, excess, active: isActive, bars });
    }

    if (!this.ensureContext() || !this.ctx || this.ctx.state !== 'running') return;

    const buffer = this.ctx.createBuffer(1, len, 8000);
    buffer.getChannelData(0).set(pcm);

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gainNode);

    const audioNow = this.ctx.currentTime;
    if (this.nextTime < audioNow || this.nextTime > audioNow + 0.4) {
      this.nextTime = audioNow + 0.08;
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
  constructor(cameraId, getMediaEl, overlayCanvas, config, options = {}) {
    this.cameraId = cameraId;
    this.getMediaEl = getMediaEl;
    this.overlayCanvas = overlayCanvas;
    this.config = { ...DEFAULT_MOTION_PREF, ...config };
    this.playbackMode = Boolean(options.playbackMode);
    this.onMetrics = typeof options.onMetrics === 'function' ? options.onMetrics : null;

    this.sampleW = 160;
    this.sampleH = 90;
    this.workCanvas = document.createElement('canvas');
    this.workCanvas.width = this.sampleW;
    this.workCanvas.height = this.sampleH;
    this.workCtx = this.workCanvas.getContext('2d', { willReadFrequently: true });

    this.bgLuma = null;
    this.prevLuma = null;
    this.currLuma = null;
    this.smoothPrev = null;
    this.smoothCurr = null;
    this.flowCols = 20;
    this.flowRows = 11;
    this.flowVx = new Float32Array(this.flowCols * this.flowRows);
    this.flowVy = new Float32Array(this.flowCols * this.flowRows);
    this.timer = null;
    this.lastEventAt = 0;
    this.alertClearTimer = null;
    this.trail = []; // [{ x, y, ts, triggered }] in 640x360 overlay coords
    this.velX = 0;
    this.velY = 0;
    this.lastDirLabel = '';

    if (this.config.enabled) this.start();
  }

  updateConfig(cfg) {
    const wasEnabled = this.config.enabled;
    this.config = { ...DEFAULT_MOTION_PREF, ...cfg };
    if (this.config.enabled && !wasEnabled) {
      this.start();
    } else if (!this.config.enabled && wasEnabled) {
      this.stop();
    } else if (!this.config.showBoxes && !this.config.showVector && !this.config.showFlow) {
      this.clearOverlay();
    }
  }

  start() {
    if (this.timer) return;
    this.bgLuma = null;
    this.prevLuma = null;
    this.currLuma = null;
    this.smoothPrev = null;
    this.smoothCurr = null;
    this.flowVx.fill(0);
    this.flowVy.fill(0);
    this.trail = [];
    this.velX = 0;
    this.velY = 0;
    this.lastDirLabel = '';
    this.timer = setInterval(() => this.tick(), 120);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.bgLuma = null;
    this.prevLuma = null;
    this.currLuma = null;
    this.smoothPrev = null;
    this.smoothCurr = null;
    this.flowVx.fill(0);
    this.flowVy.fill(0);
    this.trail = [];
    this.velX = 0;
    this.velY = 0;
    this.lastDirLabel = '';
    this.clearOverlay();
    this.setAlertState(false, 0, '');
  }

  boxBlur3x3(src, dst) {
    const w = this.sampleW;
    const h = this.sampleH;
    for (let y = 0; y < h; y++) {
      const y0 = y > 0 ? y - 1 : 0;
      const y2 = y < h - 1 ? y + 1 : h - 1;
      const r0 = y0 * w;
      const r1 = y * w;
      const r2 = y2 * w;
      for (let x = 0; x < w; x++) {
        const x0 = x > 0 ? x - 1 : 0;
        const x2 = x < w - 1 ? x + 1 : w - 1;
        dst[r1 + x] =
          (src[r0 + x0] + src[r0 + x] + src[r0 + x2] +
            src[r1 + x0] + src[r1 + x] + src[r1 + x2] +
            src[r2 + x0] + src[r2 + x] + src[r2 + x2]) /
          9;
      }
    }
  }

  resetState() {
    this.bgLuma = null;
    this.prevLuma = null;
    this.currLuma = null;
    this.smoothPrev = null;
    this.smoothCurr = null;
    this.lastMediaTime = null;
    this.flowVx.fill(0);
    this.flowVy.fill(0);
    this.trail = [];
    this.velX = 0;
    this.velY = 0;
    this.lastDirLabel = '';
    this.clearOverlay();
    this.setAlertState(false, 0, '');
  }

  clearOverlay() {
    if (!this.overlayCanvas) return;
    const ctx = this.overlayCanvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
  }

  setAlertState(triggered, scorePct, dirLabel = '') {
    if (this.playbackMode) {
      if (this.onMetrics) this.onMetrics({ triggered, scorePct, dirLabel });
      return;
    }
    const card = els.grid.querySelector(`[data-cam-id="${this.cameraId}"]`);
    if (!card) return;
    const pill = card.querySelector('[data-role="motion-pill"]');
    const meter = card.querySelector('[data-role="motion-meter"]');
    const scoreText = card.querySelector('[data-role="motion-score"]');

    if (meter) meter.style.width = `${Math.min(100, Math.round(scorePct * 3.5))}%`;
    if (scoreText) {
      scoreText.textContent = dirLabel ? `${scorePct.toFixed(1)}% · ${dirLabel}` : `${scorePct.toFixed(1)}%`;
    }

    if (triggered) {
      card.classList.add('motion-alert');
      updateVerticalTabAlerts(this.cameraId, { motion: true });
      if (pill) {
        pill.textContent = dirLabel ? `● MOTION ${dirLabel}` : '● MOTION';
        pill.classList.remove('hidden');
      }
      if (this.alertClearTimer) clearTimeout(this.alertClearTimer);
      this.alertClearTimer = setTimeout(() => {
        card.classList.remove('motion-alert');
        updateVerticalTabAlerts(this.cameraId, { motion: false });
        if (pill) {
          pill.textContent = '● MOTION';
          pill.classList.add('hidden');
        }
      }, 2400);
    } else if (scorePct === 0) {
      card.classList.remove('motion-alert');
      updateVerticalTabAlerts(this.cameraId, { motion: false });
      if (pill) {
        pill.textContent = '● MOTION';
        pill.classList.add('hidden');
      }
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

  tick({ allowPaused = false } = {}) {
    const media = this.getMediaEl();
    if (!media) return;
    if (media.tagName === 'VIDEO' && (media.readyState < 2 || media.videoWidth === 0)) return;
    if (this.playbackMode && media.tagName === 'VIDEO' && !allowPaused && (media.paused || media.ended)) return;
    if (media.tagName === 'IMG' && (!media.complete || media.naturalWidth === 0)) return;

    if (this.playbackMode && media.tagName === 'VIDEO') {
      const ct = media.currentTime || 0;
      if (this.lastMediaTime !== null && Math.abs(ct - this.lastMediaTime) > 1.5) {
        this.resetState();
      }
      this.lastMediaTime = ct;
    }

    try {
      this.workCtx.drawImage(media, 0, 0, this.sampleW, this.sampleH);
    } catch {
      return;
    }

    const imgData = this.workCtx.getImageData(0, 0, this.sampleW, this.sampleH).data;
    const pixels = this.sampleW * this.sampleH;

    if (!this.bgLuma) {
      this.bgLuma = new Float32Array(pixels);
      this.prevLuma = new Float32Array(pixels);
      this.currLuma = new Float32Array(pixels);
      this.smoothPrev = new Float32Array(pixels);
      this.smoothCurr = new Float32Array(pixels);
      for (let i = 0; i < pixels; i++) {
        const p = i * 4;
        const l = imgData[p] * 0.299 + imgData[p + 1] * 0.587 + imgData[p + 2] * 0.114;
        this.bgLuma[i] = l;
        this.prevLuma[i] = l;
        this.currLuma[i] = l;
      }
      this.boxBlur3x3(this.prevLuma, this.smoothPrev);
      this.smoothCurr.set(this.smoothPrev);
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
    const cellSumX = new Float32Array(cols * rows);
    const cellSumY = new Float32Array(cols * rows);
    const cellSumW = new Float32Array(cols * rows);
    let totalChanged = 0;

    for (let y = 0; y < this.sampleH; y++) {
      const cy = Math.floor(y / cellH);
      for (let x = 0; x < this.sampleW; x++) {
        const idx = y * this.sampleW + x;
        const p = idx * 4;
        const luma = imgData[p] * 0.299 + imgData[p + 1] * 0.587 + imgData[p + 2] * 0.114;
        this.currLuma[idx] = luma;
        const diff = Math.abs(luma - this.bgLuma[idx]);
        const frameDiff = Math.abs(luma - this.prevLuma[idx]);
        // Adaptive background blend so slow daylight shifts don't false-trigger
        this.bgLuma[idx] = this.bgLuma[idx] * 0.88 + luma * 0.12;
        if (diff > pixelThresh) {
          totalChanged += 1;
          const cx = Math.floor(x / cellW);
          const ci = cy * cols + cx;
          // Emphasize active frame-to-frame motion over fading background wake
          const w = (diff - pixelThresh) * (1 + Math.min(2.5, frameDiff / 16));
          cellHits[ci] += 1;
          cellSumX[ci] += x * w;
          cellSumY[ci] += y * w;
          cellSumW[ci] += w;
        }
      }
    }

    // Compute Lucas-Kanade dense grid Optical Flow (pixel-patch motion vectors)
    if (this.config.showFlow) {
      this.boxBlur3x3(this.currLuma, this.smoothCurr);
      const sc = this.smoothCurr;
      const sp = this.smoothPrev;
      const W = this.sampleW;
      const H = this.sampleH;
      const fCols = this.flowCols;
      const fRows = this.flowRows;
      const stepX = W / fCols;
      const stepY = H / fRows;
      const flowItThresh = Math.max(1.2, 5.2 - sens * 0.038);
      const lambda = 36; // Tikhonov regularization for clean edge & noise handling

      for (let r = 0; r < fRows; r++) {
        const gy = Math.max(4, Math.min(H - 5, Math.round((r + 0.5) * stepY)));
        for (let c = 0; c < fCols; c++) {
          const gx = Math.max(4, Math.min(W - 5, Math.round((c + 0.5) * stepX)));
          const k = r * fCols + c;

          let A = 0, B = 0, C = 0, D = 0, E = 0, sumAbsIt = 0;
          for (let dy = -3; dy <= 3; dy++) {
            const rowOff = (gy + dy) * W;
            for (let dx = -3; dx <= 3; dx++) {
              const i = rowOff + (gx + dx);
              const ix = 0.5 * ((sc[i + 1] - sc[i - 1]) + (sp[i + 1] - sp[i - 1]));
              const iy = 0.5 * ((sc[i + W] - sc[i - W]) + (sp[i + W] - sp[i - W]));
              const it = sc[i] - sp[i];
              A += ix * ix;
              B += ix * iy;
              C += iy * iy;
              D += ix * it;
              E += iy * it;
              sumAbsIt += Math.abs(it);
            }
          }

          const avgAbsIt = sumAbsIt / 49;
          const trace = A + C;
          if (avgAbsIt >= flowItThresh && trace > 65) {
            const A2 = A + lambda;
            const C2 = C + lambda;
            const det = A2 * C2 - B * B;
            if (det > 100) {
              let vx = (-C2 * D + B * E) / det;
              let vy = (B * D - A2 * E) / det;
              const mag = Math.hypot(vx, vy);
              if (mag > 6.5) {
                vx = (vx / mag) * 6.5;
                vy = (vy / mag) * 6.5;
              }
              this.flowVx[k] = this.flowVx[k] * 0.42 + vx * 0.58;
              this.flowVy[k] = this.flowVy[k] * 0.42 + vy * 0.58;
            } else {
              this.flowVx[k] *= 0.65;
              this.flowVy[k] *= 0.65;
            }
          } else {
            this.flowVx[k] *= 0.62;
            this.flowVy[k] *= 0.62;
          }
        }
      }
      // Swap smoothed frames for next tick
      const tmpS = this.smoothPrev;
      this.smoothPrev = this.smoothCurr;
      this.smoothCurr = tmpS;
    }

    // Swap raw luma buffers for next tick (zero allocation)
    const tmpL = this.prevLuma;
    this.prevLuma = this.currLuma;
    this.currLuma = tmpL;

    const now = Date.now();
    const scorePct = (totalChanged / pixels) * 100;
    const triggered = scorePct >= areaTriggerPct;
    const activeMotion = scorePct >= areaTriggerPct * 0.45;
    const minCellPixels = Math.max(6, Math.floor((cellW * cellH) * 0.14));

    const ovW = 640;
    const ovH = 360;
    const sx = ovW / cols;
    const sy = ovH / rows;

    let minX = cols, maxX = -1, minY = rows, maxY = -1;
    let totalW = 0, weightedX = 0, weightedY = 0;

    if (activeMotion) {
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const ci = r * cols + c;
          if (cellHits[ci] >= minCellPixels) {
            if (c < minX) minX = c;
            if (c > maxX) maxX = c;
            if (r < minY) minY = r;
            if (r > maxY) maxY = r;
            totalW += cellSumW[ci];
            weightedX += cellSumX[ci];
            weightedY += cellSumY[ci];
          }
        }
      }
    }

    // Prune stale trail points (> 2.2s old) so dots & arrow fade out cleanly when motion stops
    this.trail = this.trail.filter((pt) => now - pt.ts <= 2200);

    // Track weighted centroid & smoothed movement direction
    if (activeMotion && totalW > 0) {
      const cx = (weightedX / totalW) * (ovW / this.sampleW);
      const cy = (weightedY / totalW) * (ovH / this.sampleH);
      const prev = this.trail.length > 0 ? this.trail[this.trail.length - 1] : null;
      if (prev && now - prev.ts < 1200) {
        const dx = cx - prev.x;
        const dy = cy - prev.y;
        const stepDist = Math.hypot(dx, dy);
        if (stepDist > 135) {
          // Unrelated motion on another side of the frame — start a fresh trail cleanly
          this.trail = [];
          this.velX = 0;
          this.velY = 0;
          this.lastDirLabel = '';
        } else if (stepDist >= 2.5) {
          this.velX = this.velX * 0.45 + dx * 0.55;
          this.velY = this.velY * 0.45 + dy * 0.55;
        }
      } else {
        this.velX = 0;
        this.velY = 0;
      }
      this.trail.push({ x: cx, y: cy, ts: now, triggered });
      if (this.trail.length > 12) this.trail.shift();
    } else if (this.trail.length === 0) {
      this.velX = 0;
      this.velY = 0;
      this.lastDirLabel = '';
    } else {
      this.velX *= 0.82;
      this.velY *= 0.82;
    }

    // Compute combined direction vector (blending short-window displacement + instant smoothed velocity)
    let dirX = 0;
    let dirY = 0;
    let dirMag = 0;
    if (this.trail.length >= 2) {
      const latest = this.trail[this.trail.length - 1];
      const anchorIdx = Math.max(0, this.trail.length - 3);
      const anchor = this.trail[anchorIdx];
      const spanDx = latest.x - anchor.x;
      const spanDy = latest.y - anchor.y;
      dirX = spanDx * 0.65 + this.velX * 1.4;
      dirY = spanDy * 0.65 + this.velY * 1.4;
      dirMag = Math.hypot(dirX, dirY);
      if (dirMag >= 6) {
        this.lastDirLabel = formatMotionDirection(dirX, dirY);
      }
    }

    // Draw motion highlight boxes + trail dots + direction arrow on overlay canvas
    if (this.overlayCanvas) {
      const octx = this.overlayCanvas.getContext('2d');
      if (octx) {
        if (this.overlayCanvas.width !== ovW || this.overlayCanvas.height !== ovH) {
          this.overlayCanvas.width = ovW;
          this.overlayCanvas.height = ovH;
        }
        octx.clearRect(0, 0, ovW, ovH);

        // 1. Red / Amber motion highlight blocks & bounding box
        if (this.config.showBoxes && activeMotion && maxX >= minX && maxY >= minY) {
          octx.fillStyle = triggered ? 'rgba(239, 68, 68, 0.22)' : 'rgba(245, 158, 11, 0.14)';
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              if (cellHits[r * cols + c] >= minCellPixels) {
                octx.fillRect(c * sx, r * sy, sx, sy);
              }
            }
          }
          octx.strokeStyle = triggered ? '#ef4444' : '#f59e0b';
          octx.lineWidth = 3;
          octx.strokeRect(minX * sx, minY * sy, (maxX - minX + 1) * sx, (maxY - minY + 1) * sy);
        }

        // 1b. Optical Flow Pixel-Grid Dots + Local Direction Arrows
        if (this.config.showFlow) {
          const fCols = this.flowCols;
          const fRows = this.flowRows;
          const fStepX = ovW / fCols;
          const fStepY = ovH / fRows;
          const minFlowMag = Math.max(0.28, 0.72 - sens * 0.0045);

          octx.save();
          octx.lineCap = 'round';
          octx.lineJoin = 'round';

          for (let r = 0; r < fRows; r++) {
            const py = (r + 0.5) * fStepY;
            for (let c = 0; c < fCols; c++) {
              const px = (c + 0.5) * fStepX;
              const k = r * fCols + c;
              const vx = this.flowVx[k];
              const vy = this.flowVy[k];
              const mag = Math.hypot(vx, vy);

              if (mag < minFlowMag) {
                // Subtle idle sensor dot on grid
                octx.beginPath();
                octx.arc(px, py, 1.5, 0, Math.PI * 2);
                octx.fillStyle = 'rgba(148, 163, 184, 0.34)';
                octx.fill();
                continue;
              }

              // Active moving dot + local pixel direction vector arrow
              const speedRatio = Math.min(1, (mag - minFlowMag) / 2.8);
              const color =
                speedRatio > 0.72
                  ? '#fb923c' // fast: bright orange
                  : speedRatio > 0.38
                    ? '#facc15' // medium: bright yellow
                    : '#22d3ee'; // gentle: electric cyan

              const vecLen = Math.min(34, 9 + mag * 8.5);
              const ex = Math.max(4, Math.min(ovW - 4, px + (vx / mag) * vecLen));
              const ey = Math.max(4, Math.min(ovH - 4, py + (vy / mag) * vecLen));
              const ang = Math.atan2(ey - py, ex - px);
              const ah = 6.5;

              // Dark outline for legibility on bright/night video
              octx.beginPath();
              octx.moveTo(px, py);
              octx.lineTo(ex, ey);
              octx.strokeStyle = 'rgba(0, 0, 0, 0.78)';
              octx.lineWidth = 4;
              octx.stroke();

              // Colored arrow shaft
              octx.beginPath();
              octx.moveTo(px, py);
              octx.lineTo(ex, ey);
              octx.strokeStyle = color;
              octx.lineWidth = 2;
              octx.stroke();

              // Arrowhead
              octx.beginPath();
              octx.moveTo(ex, ey);
              octx.lineTo(ex - ah * Math.cos(ang - 0.55), ey - ah * Math.sin(ang - 0.55));
              octx.lineTo(ex - ah * Math.cos(ang + 0.55), ey - ah * Math.sin(ang + 0.55));
              octx.closePath();
              octx.fillStyle = color;
              octx.fill();

              // Lit origin dot
              octx.beginPath();
              octx.arc(px, py, 2.5, 0, Math.PI * 2);
              octx.fillStyle = '#000';
              octx.fill();
              octx.beginPath();
              octx.arc(px, py, 1.8, 0, Math.PI * 2);
              octx.fillStyle = '#fff';
              octx.fill();
            }
          }
          octx.restore();
        }

        // 2. Motion Trail Dots + Movement Direction Arrow
        if (this.config.showVector && this.trail.length > 0) {
          octx.save();
          octx.lineCap = 'round';
          octx.lineJoin = 'round';

          // Subtle path line connecting trail dots
          if (this.trail.length >= 2) {
            for (let i = 1; i < this.trail.length; i++) {
              const p0 = this.trail[i - 1];
              const p1 = this.trail[i];
              const ageFade = Math.max(0.15, 1 - (now - p1.ts) / 2200);
              const progress = i / (this.trail.length - 1);
              octx.beginPath();
              octx.moveTo(p0.x, p0.y);
              octx.lineTo(p1.x, p1.y);
              octx.strokeStyle = `rgba(34, 211, 238, ${(0.25 + progress * 0.55) * ageFade})`;
              octx.lineWidth = 1.8 + progress * 1.6;
              octx.stroke();
            }
          }

          // Progressive trail dots (oldest = smaller cyan, newest = larger bright gold/white core)
          for (let i = 0; i < this.trail.length; i++) {
            const pt = this.trail[i];
            const isNewest = i === this.trail.length - 1;
            const ageFade = Math.max(0.18, 1 - (now - pt.ts) / 2200);
            const progress = this.trail.length > 1 ? i / (this.trail.length - 1) : 1;
            const radius = isNewest ? 6.5 : 2.8 + progress * 3.0;

            octx.beginPath();
            octx.arc(pt.x, pt.y, radius + 1.5, 0, Math.PI * 2);
            octx.fillStyle = `rgba(0, 0, 0, ${0.65 * ageFade})`;
            octx.fill();

            octx.beginPath();
            octx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
            octx.fillStyle = isNewest
              ? `rgba(250, 204, 21, ${0.98 * ageFade})`
              : `rgba(34, 211, 238, ${(0.4 + progress * 0.55) * ageFade})`;
            octx.fill();

            if (isNewest) {
              octx.beginPath();
              octx.arc(pt.x, pt.y, 2.5, 0, Math.PI * 2);
              octx.fillStyle = `rgba(255, 255, 255, ${ageFade})`;
              octx.fill();
            }
          }

          // Direction arrow from the newest centroid dot
          if (dirMag >= 6) {
            const head = this.trail[this.trail.length - 1];
            const ageFade = Math.max(0.25, 1 - (now - head.ts) / 2200);
            const ux = dirX / dirMag;
            const uy = dirY / dirMag;
            const arrowLen = Math.max(34, Math.min(84, dirMag * 1.15));
            const endX = Math.max(16, Math.min(ovW - 16, head.x + ux * arrowLen));
            const endY = Math.max(16, Math.min(ovH - 16, head.y + uy * arrowLen));
            const headLen = 14;
            const angle = Math.atan2(endY - head.y, endX - head.x);

            // Dark outline for contrast on bright/night video
            octx.beginPath();
            octx.moveTo(head.x, head.y);
            octx.lineTo(endX, endY);
            octx.strokeStyle = `rgba(0, 0, 0, ${0.78 * ageFade})`;
            octx.lineWidth = 7;
            octx.stroke();

            // Bright gold arrow shaft
            octx.beginPath();
            octx.moveTo(head.x, head.y);
            octx.lineTo(endX, endY);
            octx.strokeStyle = `rgba(250, 204, 21, ${0.98 * ageFade})`;
            octx.lineWidth = 3.8;
            octx.stroke();

            // Filled triangular arrowhead
            octx.beginPath();
            octx.moveTo(endX, endY);
            octx.lineTo(endX - headLen * Math.cos(angle - Math.PI / 6), endY - headLen * Math.sin(angle - Math.PI / 6));
            octx.lineTo(endX - headLen * Math.cos(angle + Math.PI / 6), endY - headLen * Math.sin(angle + Math.PI / 6));
            octx.closePath();
            octx.strokeStyle = `rgba(0, 0, 0, ${0.8 * ageFade})`;
            octx.lineWidth = 2.5;
            octx.stroke();
            octx.fillStyle = `rgba(250, 204, 21, ${0.98 * ageFade})`;
            octx.fill();

            // Compact direction label pill near arrow tip
            if (this.lastDirLabel) {
              octx.font = 'bold 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
              const txtW = octx.measureText(this.lastDirLabel).width;
              const padX = 7;
              const pillW = txtW + padX * 2;
              const pillH = 20;
              const px = Math.max(8, Math.min(ovW - pillW - 8, endX + ux * (pillW / 2 + 8) - pillW / 2));
              const py = Math.max(8, Math.min(ovH - pillH - 8, endY + uy * (pillH / 2 + 8) - pillH / 2));

              octx.fillStyle = `rgba(11, 15, 23, ${0.82 * ageFade})`;
              octx.strokeStyle = `rgba(250, 204, 21, ${0.85 * ageFade})`;
              octx.lineWidth = 1.2;
              octx.beginPath();
              if (octx.roundRect) octx.roundRect(px, py, pillW, pillH, 999);
              else octx.rect(px, py, pillW, pillH);
              octx.fill();
              octx.stroke();

              octx.fillStyle = `rgba(254, 240, 138, ${ageFade})`;
              octx.textBaseline = 'middle';
              octx.fillText(this.lastDirLabel, px + padX, py + pillH / 2 + 0.5);
            }
          }

          octx.restore();
        }
      }
    }

    this.setAlertState(triggered, scorePct, activeMotion ? this.lastDirLabel : '');

    if (triggered && !this.playbackMode) {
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
 * 3-Scale Riesz Pyramid Phase-Based Video Magnification Engine (Wadhwa et al., MIT CSAIL 2014).
 * Decomposes luminance Y into a lossless 3-level Laplacian pyramid, computes 3-tap Riesz
 * quaternionic analytic signals (I, R1, R2), isolates temporal phase shifts Δφ via IIR bandpass,
 * applies amplitude-weighted spatial denoising, shifts ONLY phase by α·Δφ (preserving amplitude A
 * and original Cb/Cr chroma), and reconstructs magnified luminance with zero color clipping.
 */
class RieszPhaseEngine {
  constructor(w, h) {
    this.w0 = w;
    this.h0 = h;
    this.w1 = w >> 1;
    this.h1 = h >> 1;
    this.w2 = w >> 2;
    this.h2 = h >> 2;

    const n0 = this.w0 * this.h0;
    const n1 = this.w1 * this.h1;
    const n2 = this.w2 * this.h2;

    this.yIn = new Float32Array(n0);
    this.cb = new Float32Array(n0);
    this.cr = new Float32Array(n0);

    this.g1 = new Float32Array(n1);
    this.g2 = new Float32Array(n2);
    this.base = new Float32Array(n2);
    this.tmp0 = new Float32Array(n0);
    this.tmp1 = new Float32Array(n1);
    this.tmp2 = new Float32Array(n2);
    this.up0 = new Float32Array(n0);
    this.up1 = new Float32Array(n1);

    const makeLevel = (lw, lh, scaleFactor) => {
      const n = lw * lh;
      return {
        w: lw,
        h: lh,
        scaleFactor,
        band: new Float32Array(n),
        r1: new Float32Array(n),
        r2: new Float32Array(n),
        prevI: new Float32Array(n),
        prevR1: new Float32Array(n),
        prevR2: new Float32Array(n),
        phaseX: new Float32Array(n),
        phaseY: new Float32Array(n),
        low1X: new Float32Array(n),
        low2X: new Float32Array(n),
        low1Y: new Float32Array(n),
        low2Y: new Float32Array(n),
        wAmp: new Float32Array(n),
        wBpX: new Float32Array(n),
        wBpY: new Float32Array(n),
        blurTmp: new Float32Array(n),
        outL: new Float32Array(n),
      };
    };

    this.levels = [
      makeLevel(this.w0, this.h0, 1),
      makeLevel(this.w1, this.h1, 2),
      makeLevel(this.w2, this.h2, 4),
    ];
    this.initialized = false;
  }

  reset() {
    this.initialized = false;
    for (const lvl of this.levels) {
      lvl.phaseX.fill(0);
      lvl.phaseY.fill(0);
      lvl.low1X.fill(0);
      lvl.low2X.fill(0);
      lvl.low1Y.fill(0);
      lvl.low2Y.fill(0);
    }
  }

  // Fast 5-tap Burt-Adelson Gaussian blur [1, 4, 6, 4, 1] / 16
  blur5(src, tmp, dst, w, h) {
    for (let y = 0; y < h; y++) {
      const r = y * w;
      for (let x = 0; x < w; x++) {
        const xm2 = x < 2 ? 0 : x - 2;
        const xm1 = x < 1 ? 0 : x - 1;
        const xp1 = x + 1 >= w ? w - 1 : x + 1;
        const xp2 = x + 2 >= w ? w - 1 : x + 2;
        tmp[r + x] = (src[r + xm2] + 4 * src[r + xm1] + 6 * src[r + x] + 4 * src[r + xp1] + src[r + xp2]) * 0.0625;
      }
    }
    for (let y = 0; y < h; y++) {
      const ym2 = (y < 2 ? 0 : y - 2) * w;
      const ym1 = (y < 1 ? 0 : y - 1) * w;
      const y0 = y * w;
      const yp1 = (y + 1 >= h ? h - 1 : y + 1) * w;
      const yp2 = (y + 2 >= h ? h - 1 : y + 2) * w;
      for (let x = 0; x < w; x++) {
        dst[y0 + x] = (tmp[ym2 + x] + 4 * tmp[ym1 + x] + 6 * tmp[y0 + x] + 4 * tmp[yp1 + x] + tmp[yp2 + x]) * 0.0625;
      }
    }
  }

  downsample2x(blurred, w, h, dst) {
    const w2 = w >> 1;
    const h2 = h >> 1;
    for (let y = 0; y < h2; y++) {
      const sy = y << 1;
      const sRow = sy * w;
      const dRow = y * w2;
      for (let x = 0; x < w2; x++) {
        dst[dRow + x] = blurred[sRow + (x << 1)];
      }
    }
  }

  upsample2x(src, w2, h2, dst, w, h) {
    for (let y = 0; y < h; y++) {
      const sy = y * 0.5 - 0.25;
      const y0 = sy < 0 ? 0 : sy >= h2 - 1 ? h2 - 2 : sy | 0;
      const y1 = y0 + 1;
      const fy = sy < 0 ? 0 : sy > h2 - 1 ? 1 : sy - y0;
      const fy0 = 1 - fy;
      const r0 = y0 * w2;
      const r1 = y1 * w2;
      const dRow = y * w;
      for (let x = 0; x < w; x++) {
        const sx = x * 0.5 - 0.25;
        const x0 = sx < 0 ? 0 : sx >= w2 - 1 ? w2 - 2 : sx | 0;
        const x1 = x0 + 1;
        const fx = sx < 0 ? 0 : sx > w2 - 1 ? 1 : sx - x0;
        const fx0 = 1 - fx;
        dst[dRow + x] =
          (src[r0 + x0] * fx0 + src[r0 + x1] * fx) * fy0 +
          (src[r1 + x0] * fx0 + src[r1 + x1] * fx) * fy;
      }
    }
  }

  blurBox3(arr, tmp, w, h) {
    for (let y = 0; y < h; y++) {
      const r = y * w;
      for (let x = 0; x < w; x++) {
        const xl = x > 0 ? x - 1 : 0;
        const xr = x < w - 1 ? x + 1 : w - 1;
        tmp[r + x] = (arr[r + xl] + arr[r + x] + arr[r + xr]) * 0.3333333;
      }
    }
    for (let y = 0; y < h; y++) {
      const yu = (y > 0 ? y - 1 : 0) * w;
      const y0 = y * w;
      const yd = (y < h - 1 ? y + 1 : h - 1) * w;
      for (let x = 0; x < w; x++) {
        arr[y0 + x] = (tmp[yu + x] + tmp[y0 + x] + tmp[yd + x]) * 0.3333333;
      }
    }
  }

  processLevel(lvl, { alpha, fLow, fHigh, gate, smooth, isFirst }) {
    const w = lvl.w;
    const h = lvl.h;
    const n = w * h;
    const I = lvl.band;
    const r1 = lvl.r1;
    const r2 = lvl.r2;

    // 1. Approximate 3-tap Riesz transform (exact unit gain at Laplacian midband ω = π/2)
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const yUp = (y > 0 ? y - 1 : 0) * w;
      const yDn = (y < h - 1 ? y + 1 : h - 1) * w;
      for (let x = 0; x < w; x++) {
        const xl = x > 0 ? x - 1 : 0;
        const xr = x < w - 1 ? x + 1 : w - 1;
        r1[row + x] = 0.5 * (I[row + xr] - I[row + xl]);
        r2[row + x] = 0.5 * (I[yDn + x] - I[yUp + x]);
      }
    }

    if (isFirst) {
      lvl.prevI.set(I);
      lvl.prevR1.set(r1);
      lvl.prevR2.set(r2);
      lvl.phaseX.fill(0);
      lvl.phaseY.fill(0);
      lvl.low1X.fill(0);
      lvl.low2X.fill(0);
      lvl.low1Y.fill(0);
      lvl.low2Y.fill(0);
      lvl.outL.set(I);
      return 0;
    }

    const prevI = lvl.prevI;
    const prevR1 = lvl.prevR1;
    const prevR2 = lvl.prevR2;
    const phaseX = lvl.phaseX;
    const phaseY = lvl.phaseY;
    const low1X = lvl.low1X;
    const low2X = lvl.low2X;
    const low1Y = lvl.low1Y;
    const low2Y = lvl.low2Y;
    const wAmp = lvl.wAmp;
    const wBpX = lvl.wBpX;
    const wBpY = lvl.wBpY;
    const outL = lvl.outL;

    // Scale-aware amplitude noise gate (suppresses camera grain in flat regions)
    const ampGate = gate * (lvl.scaleFactor === 1 ? 0.65 : lvl.scaleFactor === 2 ? 0.45 : 0.30);

    // 2. Quaternionic phase difference + leaky unwrap + two-pole IIR temporal bandpass
    for (let i = 0; i < n; i++) {
      const curI = I[i];
      const curR1 = r1[i];
      const curR2 = r2[i];
      const pI = prevI[i];
      const pR1 = prevR1[i];
      const pR2 = prevR2[i];

      const q0 = curI * pI + curR1 * pR1 + curR2 * pR2;
      const qx = curR1 * pI - curI * pR1;
      const qy = curR2 * pI - curI * pR2;
      const qim = Math.sqrt(qx * qx + qy * qy);

      let dx = 0;
      let dy = 0;
      if (qim > 1e-5) {
        const dPhi = Math.atan2(qim, q0);
        if (dPhi < 1.5) {
          const inv = dPhi / qim;
          dx = qx * inv;
          dy = qy * inv;
        }
      }

      const px = (phaseX[i] = phaseX[i] * 0.992 + dx);
      const py = (phaseY[i] = phaseY[i] * 0.992 + dy);

      low1X[i] += fHigh * (px - low1X[i]);
      low2X[i] += fLow * (px - low2X[i]);
      low1Y[i] += fHigh * (py - low1Y[i]);
      low2Y[i] += fLow * (py - low2Y[i]);

      const bpX = low1X[i] - low2X[i];
      const bpY = low1Y[i] - low2Y[i];

      const a = Math.sqrt(curI * curI + curR1 * curR1 + curR2 * curR2);
      const wgt = a > ampGate ? a - ampGate : 0;
      wAmp[i] = wgt;
      wBpX[i] = wgt * bpX;
      wBpY[i] = wgt * bpY;

      prevI[i] = curI;
      prevR1[i] = curR1;
      prevR2[i] = curR2;
    }

    // 3. Amplitude-weighted spatial smoothing on phase delta (Wadhwa 2014 Eq. 11)
    const passes = smooth >= 2 ? 2 : smooth === 1 ? 1 : 0;
    for (let p = 0; p < passes; p++) {
      this.blurBox3(wAmp, lvl.blurTmp, w, h);
      this.blurBox3(wBpX, lvl.blurTmp, w, h);
      this.blurBox3(wBpY, lvl.blurTmp, w, h);
    }

    // 4. Pure phase-shift reconstruction: Ĩ = I·cos(ψ) - ((R1·ψx + R2·ψy)/ψ)·sin(ψ)
    const maxPsi = 2.6; // soft cap below π so wavelets never alias backwards
    let peakPx = 0;
    const minDispAmp = Math.max(4.5, ampGate * 2.2);

    for (let i = 0; i < n; i++) {
      const wa = wAmp[i];
      if (wa < 1e-4) {
        outL[i] = I[i];
        continue;
      }
      const smX = wBpX[i] / wa;
      const smY = wBpY[i] / wa;
      const rawMag = Math.sqrt(smX * smX + smY * smY);

      if (wa > minDispAmp && rawMag > 0.008 && rawMag < 1.1) {
        // Δx_pixel = Δφ / ω  (midband spatial frequency ω ≈ π/2 rad/sample)
        const estPx = (rawMag / 1.5708) * lvl.scaleFactor;
        if (estPx > peakPx) peakPx = estPx;
      }

      const psiX = smX * alpha;
      const psiY = smY * alpha;
      const psi = Math.sqrt(psiX * psiX + psiY * psiY);

      if (psi > 1e-5) {
        const effPsi = maxPsi * Math.tanh(psi / maxPsi);
        const cosP = Math.cos(effPsi);
        const sinP = Math.sin(effPsi);
        const proj = (r1[i] * psiX + r2[i] * psiY) / psi;
        outL[i] = I[i] * cosP - proj * sinP;
      } else {
        outL[i] = I[i];
      }
    }

    return peakPx;
  }

  step(srcRgba, outRgba, { alpha, fLow, fHigh, gate, smooth }) {
    const n0 = this.w0 * this.h0;
    const yIn = this.yIn;
    const cb = this.cb;
    const cr = this.cr;

    // RGB -> YCbCr (magnify Y phase only; preserve exact original Cb/Cr so color spots are impossible)
    for (let i = 0, j = 0; i < n0; i++, j += 4) {
      const r = srcRgba[j];
      const g = srcRgba[j + 1];
      const b = srcRgba[j + 2];
      yIn[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
      cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
    }

    // Build 3-scale lossless Laplacian pyramid
    this.blur5(yIn, this.tmp0, this.up0, this.w0, this.h0);
    this.downsample2x(this.up0, this.w0, this.h0, this.g1);
    this.upsample2x(this.g1, this.w1, this.h1, this.up0, this.w0, this.h0);
    const l0 = this.levels[0].band;
    for (let i = 0; i < n0; i++) l0[i] = yIn[i] - this.up0[i];

    this.blur5(this.g1, this.tmp1, this.up1, this.w1, this.h1);
    this.downsample2x(this.up1, this.w1, this.h1, this.g2);
    this.upsample2x(this.g2, this.w2, this.h2, this.up1, this.w1, this.h1);
    const n1 = this.w1 * this.h1;
    const l1 = this.levels[1].band;
    for (let i = 0; i < n1; i++) l1[i] = this.g1[i] - this.up1[i];

    this.blur5(this.g2, this.tmp2, this.base, this.w2, this.h2);
    const n2 = this.w2 * this.h2;
    const l2 = this.levels[2].band;
    for (let i = 0; i < n2; i++) l2[i] = this.g2[i] - this.base[i];

    const isFirst = !this.initialized;
    const p0 = this.processLevel(this.levels[0], { alpha: alpha * 0.85, fLow, fHigh, gate, smooth, isFirst });
    const p1 = this.processLevel(this.levels[1], { alpha, fLow, fHigh, gate, smooth, isFirst });
    const p2 = this.processLevel(this.levels[2], { alpha: alpha * 0.9, fLow, fHigh, gate, smooth, isFirst });
    this.initialized = true;

    // Collapse magnified Laplacian pyramid back to Y
    const o2 = this.levels[2].outL;
    for (let i = 0; i < n2; i++) this.g2[i] = this.base[i] + o2[i];

    this.upsample2x(this.g2, this.w2, this.h2, this.up1, this.w1, this.h1);
    const o1 = this.levels[1].outL;
    for (let i = 0; i < n1; i++) this.g1[i] = this.up1[i] + o1[i];

    this.upsample2x(this.g1, this.w1, this.h1, this.up0, this.w0, this.h0);
    const o0 = this.levels[0].outL;

    // Recombine magnified Y with untouched original Cb/Cr -> RGB
    for (let i = 0, j = 0; i < n0; i++, j += 4) {
      let y = this.up0[i] + o0[i];
      if (y < 0) y = 0; else if (y > 255) y = 255;
      const cbi = cb[i];
      const cri = cr[i];
      let r = y + 1.402 * cri;
      let g = y - 0.344136 * cbi - 0.714136 * cri;
      let b = y + 1.772 * cbi;
      outRgba[j] = r < 0 ? 0 : r > 255 ? 255 : r;
      outRgba[j + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      outRgba[j + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
      outRgba[j + 3] = 255;
    }

    return Math.max(p0, p1, p2);
  }
}

/**
 * WebGL2 Full-HD GPU Motion Amplification Engine:
 *  - 'phase': 3-scale MIT Riesz Pyramid Phase-Based Magnification at native HD resolution (RGBA16F MRT)
 *  - 'warp': Full-HD GPU bilinear warp driven by smooth 112x63 Lucas-Kanade displacement field
 *  - 'vibration': Full-HD transparent heatmap overlay so native HD video shines underneath
 */
class WebGLMotionEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = null;
    this.supported = false;
    this.phaseSupported = false;
    this.w0 = 0;
    this.h0 = 0;
    this.gw = 0;
    this.gh = 0;
    this.initialized = false;
    this.frameCount = 0;
    this.lastPeakPx = 0;
    this.programs = {};
    this.quadBuf = null;
    this.videoTex = null;
    this.dispTex = null;
    this.dispFloatBuf = null;
    this.peakBuf = new Uint8Array(64 * 36 * 4);
    this.res = null;

    this.initContext();
  }

  initContext() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) return;
    this.gl = gl;

    const hasFloatFbo =
      Boolean(gl.getExtension('EXT_color_buffer_float')) ||
      Boolean(gl.getExtension('EXT_color_buffer_half_float'));

    const VS = `#version 300 es
      in vec2 aPos;
      out vec2 vUv;
      void main() {
        vUv = aPos * 0.5 + 0.5;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }`;

    const compile = (fsSrc) => {
      const vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, VS);
      gl.compileShader(vs);
      if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) return null;

      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, fsSrc);
      gl.compileShader(fs);
      if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        return null;
      }

      const p = gl.createProgram();
      gl.attachShader(p, vs);
      gl.attachShader(p, fs);
      gl.bindAttribLocation(p, 0, 'aPos');
      gl.linkProgram(p);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        gl.deleteProgram(p);
        return null;
      }
      return p;
    };

    const pWarp = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uVideo;
      uniform sampler2D uDisp;
      out vec4 oCol;
      void main() {
        vec2 d = texture(uDisp, vUv).xy;
        if (abs(d.x) < 0.00018 && abs(d.y) < 0.0003) {
          oCol = vec4(texture(uVideo, vUv).rgb, 1.0);
          return;
        }
        vec2 srcUv = clamp(vUv + vec2(-d.x, d.y), 0.0, 1.0);
        oCol = vec4(texture(uVideo, srcUv).rgb, 1.0);
      }`);

    const pVibration = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uDisp;
      uniform float uDimBg;
      out vec4 oCol;
      void main() {
        vec2 d = texture(uDisp, vUv).xy;
        float mag = length(d);
        float e = clamp(mag / 9.0, 0.0, 1.0);
        if (uDimBg > 0.5) {
          vec3 hi = vec3(
            e < 0.45 ? (e * 120.0) / 255.0 : (54.0 + ((e - 0.45) / 0.55) * 201.0) / 255.0,
            e < 0.50 ? (e * 2.0 * 235.0) / 255.0 : (235.0 - ((e - 0.50) / 0.50) * 145.0) / 255.0,
            e < 0.45 ? (e / 0.45) : (1.0 - (e - 0.45) / 0.55)
          );
          float a = clamp(0.68 + e * 0.28, 0.0, 0.96);
          vec3 col = mix(vec3(0.02, 0.04, 0.09), clamp(hi, 0.0, 1.0), clamp(e * 1.35, 0.0, 1.0));
          oCol = vec4(col * a, a);
        } else {
          if (e < 0.03) {
            oCol = vec4(0.0);
            return;
          }
          vec3 heat = vec3(
            e < 0.45 ? (34.0 + (e / 0.45) * 216.0) / 255.0 : 250.0 / 255.0,
            e < 0.50 ? (211.0 + (e / 0.50) * 25.0) / 255.0 : (236.0 - ((e - 0.50) / 0.50) * 140.0) / 255.0,
            e < 0.45 ? (238.0 - (e / 0.45) * 180.0) / 255.0 : (58.0 * (1.0 - (e - 0.45) / 0.55)) / 255.0
          );
          float blend = min(0.82, e * 1.05);
          oCol = vec4(heat * blend, blend);
        }
      }`);

    if (!pWarp || !pVibration) return;
    this.programs.warp = pWarp;
    this.programs.vibration = pVibration;

    this.quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    this.videoTex = this.createTex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, 1, 1, gl.LINEAR);
    this.supported = true;

    if (!hasFloatFbo) return;

    const pRgbToY = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uVideo;
      out vec4 oCol;
      void main() {
        vec3 rgb = texture(uVideo, vUv).rgb * 255.0;
        float y = dot(rgb, vec3(0.299, 0.587, 0.114));
        oCol = vec4(y, 0.0, 0.0, 1.0);
      }`);

    const pBlur5 = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uTex;
      uniform vec2 uDir;
      out vec4 oCol;
      void main() {
        float s =
          texture(uTex, vUv - uDir * 2.0).r * 0.0625 +
          texture(uTex, vUv - uDir).r       * 0.25 +
          texture(uTex, vUv).r              * 0.375 +
          texture(uTex, vUv + uDir).r       * 0.25 +
          texture(uTex, vUv + uDir * 2.0).r * 0.0625;
        oCol = vec4(s, 0.0, 0.0, 1.0);
      }`);

    const pCopy = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uTex;
      out vec4 oCol;
      void main() {
        oCol = texture(uTex, vUv);
      }`);

    const pLapSub = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uFine;
      uniform sampler2D uCoarse;
      out vec4 oCol;
      void main() {
        float d = texture(uFine, vUv).r - texture(uCoarse, vUv).r;
        oCol = vec4(d, 0.0, 0.0, 1.0);
      }`);

    const pRieszStep = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uBand;
      uniform sampler2D uPrevRiesz;
      uniform sampler2D uPrevPhase;
      uniform sampler2D uPrevTemp;
      uniform vec2 uTexel;
      uniform float uFLow;
      uniform float uFHigh;
      uniform float uAmpGate;
      uniform float uIsFirst;
      layout(location = 0) out vec4 oRiesz;
      layout(location = 1) out vec4 oPhase;
      layout(location = 2) out vec4 oTemp;
      layout(location = 3) out vec4 oWeighted;
      void main() {
        float curI = texture(uBand, vUv).r;
        float curR1 = 0.5 * (texture(uBand, vUv + vec2(uTexel.x, 0.0)).r - texture(uBand, vUv - vec2(uTexel.x, 0.0)).r);
        float curR2 = 0.5 * (texture(uBand, vUv + vec2(0.0, uTexel.y)).r - texture(uBand, vUv - vec2(0.0, uTexel.y)).r);
        float a = sqrt(curI * curI + curR1 * curR1 + curR2 * curR2);
        oRiesz = vec4(curI, curR1, curR2, a);

        if (uIsFirst > 0.5) {
          oPhase = vec4(0.0);
          oTemp = vec4(0.0);
          oWeighted = vec4(0.0);
          return;
        }

        vec4 pr = texture(uPrevRiesz, vUv);
        float pI = pr.x, pR1 = pr.y, pR2 = pr.z;

        float q0 = curI * pI + curR1 * pR1 + curR2 * pR2;
        float qx = curR1 * pI - curI * pR1;
        float qy = curR2 * pI - curI * pR2;
        float qim = sqrt(qx * qx + qy * qy);

        vec2 dp = vec2(0.0);
        if (qim > 1e-5) {
          float dPhi = atan(qim, q0);
          if (dPhi < 1.5) {
            dp = vec2(qx, qy) * (dPhi / qim);
          }
        }

        vec2 ph = texture(uPrevPhase, vUv).xy * 0.992 + dp;
        oPhase = vec4(ph, 0.0, 1.0);

        vec4 pt = texture(uPrevTemp, vUv);
        vec2 lo1 = pt.xy + uFHigh * (ph - pt.xy);
        vec2 lo2 = pt.zw + uFLow * (ph - pt.zw);
        oTemp = vec4(lo1, lo2);

        vec2 bp = lo1 - lo2;
        float wgt = a > uAmpGate ? (a - uAmpGate) : 0.0;
        oWeighted = vec4(wgt, wgt * bp.x, wgt * bp.y, 1.0);
      }`);

    const pBox3 = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uTex;
      uniform vec2 uTexel;
      out vec4 oCol;
      void main() {
        vec3 acc = vec3(0.0);
        for (int dy = -1; dy <= 1; dy++) {
          for (int dx = -1; dx <= 1; dx++) {
            acc += texture(uTex, vUv + vec2(float(dx), float(dy)) * uTexel).xyz;
          }
        }
        oCol = vec4(acc * (1.0 / 9.0), 1.0);
      }`);

    const pReconstruct = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uWeighted;
      uniform float uScaleFactor;
      uniform float uMinDispAmp;
      uniform float uPhaseFloor;
      out vec4 oCol;
      void main() {
        vec3 w = texture(uWeighted, vUv).xyz;
        float wa = w.x;
        if (wa < 1e-4) {
          oCol = vec4(0.0);
          return;
        }
        vec2 sm = w.yz / wa;
        float rawMag = length(sm);
        if (rawMag <= uPhaseFloor || rawMag > 1.35) {
          oCol = vec4(0.0);
          return;
        }
        // Soft phase-noise deadzone: suppresses H.264/MJPEG jitter so static HD video stays 100% razor-sharp
        float effMag = rawMag - uPhaseFloor;
        vec2 cleanSm = sm * (effMag / rawMag);

        // Convert Riesz spatial phase shift Δφ into true sub-pixel displacement in native HD pixels: Δx = (Δφ / ω) * scale
        // Effective midband spatial frequency of 5-tap Laplacian + 3-tap Riesz is ω ≈ 0.85 rad/sample
        vec2 dispPx = (cleanSm / 0.85) * uScaleFactor;
        float dispMag = length(dispPx);
        // Cap single-level raw displacement so large macro-motion never explodes
        float maxRaw = 3.5 * uScaleFactor;
        if (dispMag > 1e-5) {
          float capped = maxRaw * tanh(dispMag / maxRaw);
          dispPx *= (capped / dispMag);
        }
        float conf = wa > uMinDispAmp ? wa : wa * 0.35;
        oCol = vec4(dispPx * conf, conf, length(dispPx));
      }`);

    const pMergeDisp = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uD1;
      uniform sampler2D uD2;
      uniform sampler2D uD3;
      uniform sampler2D uD4;
      uniform float uAlpha;
      uniform float uMaxShiftPx;
      out vec4 oCol;
      void main() {
        vec4 d1 = texture(uD1, vUv);
        vec4 d2 = texture(uD2, vUv);
        vec4 d3 = texture(uD3, vUv);
        vec4 d4 = texture(uD4, vUv);

        // Amplitude-weighted multi-scale Riesz displacement fusion across 1/2x, 1/4x, 1/8x, 1/16x scales
        float w1 = d1.z * 1.1;
        float w2 = d2.z * 1.4;
        float w3 = d3.z * 1.5;
        float w4 = d4.z * 1.3;
        float wSum = w1 + w2 + w3 + w4;
        if (wSum < 1e-4) {
          oCol = vec4(0.0);
          return;
        }
        vec2 rawPx = (d1.xy * 1.1 + d2.xy * 1.4 + d3.xy * 1.5 + d4.xy * 1.3) / wSum;
        float rawMag = length(rawPx);
        vec2 ampPx = rawPx * uAlpha;
        float ampMag = length(ampPx);
        if (ampMag > 1e-5) {
          float sat = uMaxShiftPx * tanh(ampMag / uMaxShiftPx);
          ampPx *= (sat / ampMag);
        }
        float activeW = clamp(ampMag / 1.5, 0.0, 1.0);
        oCol = vec4(ampPx * activeW, rawMag * activeW, activeW);
      }`);

    const pBlurDisp = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uTex;
      uniform vec2 uDir;
      out vec4 oCol;
      void main() {
        oCol =
          texture(uTex, vUv - uDir * 3.0) * 0.06 +
          texture(uTex, vUv - uDir * 2.0) * 0.12 +
          texture(uTex, vUv - uDir)       * 0.20 +
          texture(uTex, vUv)              * 0.24 +
          texture(uTex, vUv + uDir)       * 0.20 +
          texture(uTex, vUv + uDir * 2.0) * 0.12 +
          texture(uTex, vUv + uDir * 3.0) * 0.06;
      }`);

    const pFinalRgb = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uVideo;
      uniform sampler2D uDisp;
      uniform vec2 uInvSize;
      out vec4 oCol;
      void main() {
        vec4 d = texture(uDisp, vUv);
        float norm = max(0.38, d.w);
        vec2 ampPx = d.xy / norm;
        if (abs(ampPx.x) < 0.06 && abs(ampPx.y) < 0.06) {
          oCol = vec4(texture(uVideo, vUv).rgb, 1.0);
          return;
        }
        // Riesz (dx, dy) is already in WebGL (+u, +v) direction; backward warp shifts whole HD objects cleanly with zero halos
        vec2 srcUv = clamp(vUv - ampPx * uInvSize, 0.0, 1.0);
        oCol = vec4(texture(uVideo, srcUv).rgb, 1.0);
      }`);

    const pPeak = compile(`#version 300 es
      precision highp float;
      in vec2 vUv;
      uniform sampler2D uDisp;
      out vec4 oCol;
      void main() {
        vec4 d = texture(uDisp, vUv);
        float p = d.z / max(0.38, d.w);
        oCol = vec4(clamp(p / 12.0, 0.0, 1.0), 0.0, 0.0, 1.0);
      }`);

    if (!pRgbToY || !pBlur5 || !pCopy || !pLapSub || !pRieszStep || !pBox3 || !pReconstruct || !pMergeDisp || !pBlurDisp || !pFinalRgb || !pPeak) {
      return;
    }

    Object.assign(this.programs, {
      rgbToY: pRgbToY,
      blur5: pBlur5,
      copy: pCopy,
      lapSub: pLapSub,
      rieszStep: pRieszStep,
      box3: pBox3,
      reconstruct: pReconstruct,
      mergeDisp: pMergeDisp,
      blurDisp: pBlurDisp,
      finalRgb: pFinalRgb,
      peak: pPeak,
    });
    this.phaseSupported = true;
  }

  createTex(internalFmt, fmt, type, w, h, filter) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, w, h, 0, fmt, type, null);
    return t;
  }

  createFbo(w, h, count = 1, rgba8 = false) {
    const gl = this.gl;
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    const textures = [];
    const bufs = [];
    for (let i = 0; i < count; i++) {
      const t = rgba8
        ? this.createTex(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, w, h, gl.LINEAR)
        : this.createTex(gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, w, h, gl.LINEAR);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0);
      textures.push(t);
      bufs.push(gl.COLOR_ATTACHMENT0 + i);
    }
    gl.drawBuffers(bufs);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      gl.deleteFramebuffer(fb);
      for (const t of textures) gl.deleteTexture(t);
      return null;
    }
    return { fb, textures, w, h };
  }

  freeFbo(f) {
    if (!f || !this.gl) return;
    this.gl.deleteFramebuffer(f.fb);
    for (const t of f.textures) this.gl.deleteTexture(t);
  }

  disposePyramid() {
    if (!this.res) return;
    const r = this.res;
    this.freeFbo(r.base);
    this.freeFbo(r.dispA);
    this.freeFbo(r.dispB);
    this.freeFbo(r.peak);
    if (r.levels) {
      for (const lv of r.levels) {
        this.freeFbo(lv.g);
        this.freeFbo(lv.tmp);
        this.freeFbo(lv.up);
        this.freeFbo(lv.band);
        this.freeFbo(lv.stateA);
        this.freeFbo(lv.stateB);
        this.freeFbo(lv.blurTmp);
        this.freeFbo(lv.out);
      }
    }
    this.res = null;
    this.initialized = false;
  }

  ensureSize(w, h, needPhase) {
    // Preserve exact native pixel dimensions (no rounding crop!) so static HD details stay 1:1 pixel-sharp
    const w0 = Math.max(320, Math.min(1920, Math.round(w)));
    const h0 = Math.max(180, Math.min(1080, Math.round(h)));
    if (this.canvas.width !== w0 || this.canvas.height !== h0) {
      this.canvas.width = w0;
      this.canvas.height = h0;
    }
    if (!needPhase) {
      this.w0 = w0;
      this.h0 = h0;
      return true;
    }
    if (!this.phaseSupported) return false;
    if (this.res && this.w0 === w0 && this.h0 === h0) return true;

    this.disposePyramid();
    this.w0 = w0;
    this.h0 = h0;

    // 4-scale Riesz Phase Pyramid starting at 1/2x native (640x360 -> 320x180 -> 160x90 -> 80x45 on 720p)
    // feeding a unified Full-HD GPU warp so whole leaves, twigs & motors move crisply with zero blur or halos!
    const levels = [];
    let lw = Math.max(160, Math.round(w0 / 2));
    let lh = Math.max(90, Math.round(h0 / 2));
    for (let k = 0; k < 4; k++) {
      levels.push({
        w: lw,
        h: lh,
        scaleFactor: 2 << k, // 2, 4, 8, 16 native pixels per sample
        ping: 0,
        g: this.createFbo(lw, lh),
        tmp: this.createFbo(lw, lh),
        up: this.createFbo(lw, lh),
        band: this.createFbo(lw, lh),
        stateA: this.createFbo(lw, lh, 4),
        stateB: this.createFbo(lw, lh, 4),
        blurTmp: this.createFbo(lw, lh),
        out: this.createFbo(lw, lh),
      });
      lw = Math.max(24, Math.round(lw / 2));
      lh = Math.max(14, Math.round(lh / 2));
    }

    const last = levels[levels.length - 1];
    const dispW = levels[1].w; // 1/4x native (e.g. 320x180 on 720p) — fast & smooth displacement field
    const dispH = levels[1].h;
    const r = {
      levels,
      base: this.createFbo(last.w, last.h),
      dispA: this.createFbo(dispW, dispH),
      dispB: this.createFbo(dispW, dispH),
      peak: this.createFbo(64, 36, 1, true),
    };

    const allOk =
      r.base &&
      r.dispA &&
      r.dispB &&
      r.peak &&
      r.levels.every((lv) => lv.g && lv.tmp && lv.up && lv.band && lv.stateA && lv.stateB && lv.blurTmp && lv.out);

    this.res = r;
    if (!allOk) {
      this.disposePyramid();
      this.phaseSupported = false;
      return false;
    }
    this.initialized = false;
    this.frameCount = 0;
    return true;
  }

  uploadVideo(media) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, media);
  }

  uploadDisplacement(shiftX, shiftY, gw, gh, scaleX, scaleY) {
    const gl = this.gl;
    const n = gw * gh;
    if (!this.dispFloatBuf || this.dispFloatBuf.length !== n * 4) {
      this.dispFloatBuf = new Float32Array(n * 4);
    }
    const buf = this.dispFloatBuf;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      buf[j] = shiftX[i] * scaleX;
      buf[j + 1] = shiftY[i] * scaleY;
      buf[j + 2] = 0;
      buf[j + 3] = 1;
    }
    if (!this.dispTex || this.gw !== gw || this.gh !== gh) {
      if (this.dispTex) gl.deleteTexture(this.dispTex);
      this.dispTex = this.createTex(gl.RGBA16F, gl.RGBA, gl.FLOAT, gw, gh, gl.LINEAR);
      this.gw = gw;
      this.gh = gh;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.dispTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, gw, gh, 0, gl.RGBA, gl.FLOAT, buf);
  }

  drawPass(prog, targetFbo, w, h, bindings, uniforms) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo ? targetFbo.fb : null);
    gl.viewport(0, 0, w, h);
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    for (let i = 0; i < bindings.length; i++) {
      const [name, tex] = bindings[i];
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(prog, name), i);
    }
    if (uniforms) {
      for (const [name, val] of Object.entries(uniforms)) {
        const loc = gl.getUniformLocation(prog, name);
        if (loc === null) continue;
        if (Array.isArray(val)) gl.uniform2f(loc, val[0], val[1]);
        else gl.uniform1f(loc, val);
      }
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  stepPhase(media, nativeW, nativeH, { alpha, fLow, fHigh, gate, smooth }) {
    if (!this.ensureSize(nativeW, nativeH, true)) return null;
    const gl = this.gl;
    const r = this.res;
    const P = this.programs;
    const L = r.levels;
    const numLevels = L.length;

    this.uploadVideo(media);

    // 1. RGB -> anti-aliased 1/2x Y + 4-scale Laplacian pyramid (1/2x, 1/4x, 1/8x, 1/16x)
    this.drawPass(P.rgbToY, L[0].g, L[0].w, L[0].h, [['uVideo', this.videoTex]]);

    for (let k = 0; k < numLevels; k++) {
      const lv = L[k];
      this.drawPass(P.blur5, lv.tmp, lv.w, lv.h, [['uTex', lv.g.textures[0]]], { uDir: [1 / lv.w, 0] });
      if (k < numLevels - 1) {
        const next = L[k + 1];
        this.drawPass(P.blur5, lv.up, lv.w, lv.h, [['uTex', lv.tmp.textures[0]]], { uDir: [0, 1 / lv.h] });
        this.drawPass(P.copy, next.g, next.w, next.h, [['uTex', lv.up.textures[0]]]);
        this.drawPass(P.lapSub, lv.band, lv.w, lv.h, [
          ['uFine', lv.g.textures[0]],
          ['uCoarse', next.g.textures[0]],
        ]);
      } else {
        this.drawPass(P.blur5, r.base, lv.w, lv.h, [['uTex', lv.tmp.textures[0]]], { uDir: [0, 1 / lv.h] });
        this.drawPass(P.lapSub, lv.band, lv.w, lv.h, [
          ['uFine', lv.g.textures[0]],
          ['uCoarse', r.base.textures[0]],
        ]);
      }
    }

    // 2. Multi-scale Riesz quaternionic phase extraction -> sub-pixel displacement field Δx = (Δφ / ω) * scale
    const gateScales = [0.75, 0.50, 0.32, 0.22];
    const floorScales = [0.0068, 0.0028, 0.0012, 0.0006];
    const isFirst = this.initialized ? 0 : 1;

    for (let k = 0; k < numLevels; k++) {
      const lv = L[k];
      const prevSt = lv.ping === 0 ? lv.stateA : lv.stateB;
      const nextSt = lv.ping === 0 ? lv.stateB : lv.stateA;
      const ampGate = gate * gateScales[k];

      this.drawPass(
        P.rieszStep,
        nextSt,
        lv.w,
        lv.h,
        [
          ['uBand', lv.band.textures[0]],
          ['uPrevRiesz', prevSt.textures[0]],
          ['uPrevPhase', prevSt.textures[1]],
          ['uPrevTemp', prevSt.textures[2]],
        ],
        {
          uTexel: [1 / lv.w, 1 / lv.h],
          uFLow: fLow,
          uFHigh: fHigh,
          uAmpGate: ampGate,
          uIsFirst: isFirst,
        }
      );

      let wTex = nextSt.textures[3];
      if (smooth >= 1) {
        this.drawPass(P.box3, lv.blurTmp, lv.w, lv.h, [['uTex', wTex]], { uTexel: [1 / lv.w, 1 / lv.h] });
        wTex = lv.blurTmp.textures[0];
        if (smooth >= 2) {
          this.drawPass(P.box3, lv.out, lv.w, lv.h, [['uTex', wTex]], { uTexel: [1 / lv.w, 1 / lv.h] });
          this.drawPass(P.copy, lv.blurTmp, lv.w, lv.h, [['uTex', lv.out.textures[0]]]);
          wTex = lv.blurTmp.textures[0];
        }
      }

      this.drawPass(P.reconstruct, lv.out, lv.w, lv.h, [['uWeighted', wTex]], {
        uScaleFactor: lv.scaleFactor,
        uMinDispAmp: Math.max(4.0, ampGate * 2.0),
        uPhaseFloor: Math.max(0.0015, gate * floorScales[k]),
      });

      lv.ping = 1 - lv.ping;
    }
    this.initialized = true;

    // 3. Fuse all 4 Riesz scales into a unified amplified native-HD displacement field & smooth spatially
    const maxShiftPx = Math.max(24, this.w0 * 0.045);
    this.drawPass(
      P.mergeDisp,
      r.dispA,
      r.dispA.w,
      r.dispA.h,
      [
        ['uD1', L[0].out.textures[0]],
        ['uD2', L[1].out.textures[0]],
        ['uD3', L[2].out.textures[0]],
        ['uD4', L[3].out.textures[0]],
      ],
      {
        uAlpha: alpha,
        uMaxShiftPx: maxShiftPx,
      }
    );

    const blurPasses = smooth >= 2 ? 3 : smooth === 1 ? 2 : 1;
    for (let p = 0; p < blurPasses; p++) {
      this.drawPass(P.blurDisp, r.dispB, r.dispB.w, r.dispB.h, [['uTex', r.dispA.textures[0]]], { uDir: [1 / r.dispA.w, 0] });
      this.drawPass(P.blurDisp, r.dispA, r.dispA.w, r.dispA.h, [['uTex', r.dispB.textures[0]]], { uDir: [0, 1 / r.dispA.h] });
    }

    // 4. Warp the 100% native Full-HD RGB video directly on GPU (zero blur on static regions, solid motion on moving objects!)
    this.drawPass(
      P.finalRgb,
      null,
      this.w0,
      this.h0,
      [
        ['uVideo', this.videoTex],
        ['uDisp', r.dispA.textures[0]],
      ],
      { uInvSize: [1 / this.w0, 1 / this.h0] }
    );

    // 5. Lightweight 64x36 peak displacement sample every 3 frames for ΔX_real calibration readout
    this.frameCount += 1;
    if (this.frameCount % 3 === 0) {
      this.drawPass(P.peak, r.peak, 64, 36, [['uDisp', r.dispA.textures[0]]]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, r.peak.fb);
      gl.readPixels(0, 0, 64, 36, gl.RGBA, gl.UNSIGNED_BYTE, this.peakBuf);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      let maxB = 0;
      for (let i = 0; i < this.peakBuf.length; i += 4) {
        if (this.peakBuf[i] > maxB) maxB = this.peakBuf[i];
      }
      this.lastPeakPx = (maxB / 255) * 12.0 * (nativeW / this.w0);
    }
    return this.lastPeakPx;
  }

  stepWarp(media, nativeW, nativeH, shiftX, shiftY, gw, gh, workW, workH) {
    if (!this.supported) return false;
    this.ensureSize(nativeW, nativeH, false);
    this.uploadVideo(media);
    this.uploadDisplacement(shiftX, shiftY, gw, gh, 1 / workW, 1 / workH);
    this.drawPass(this.programs.warp, null, this.w0, this.h0, [
      ['uVideo', this.videoTex],
      ['uDisp', this.dispTex],
    ]);
    return true;
  }

  stepVibration(nativeW, nativeH, shiftX, shiftY, gw, gh, dimBg) {
    if (!this.supported) return false;
    this.ensureSize(nativeW, nativeH, false);
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.w0, this.h0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.uploadDisplacement(shiftX, shiftY, gw, gh, 1, 1);
    this.drawPass(
      this.programs.vibration,
      null,
      this.w0,
      this.h0,
      [['uDisp', this.dispTex]],
      { uDimBg: dimBg ? 1.0 : 0.0 }
    );
    return true;
  }

  reset() {
    this.initialized = false;
    this.lastPeakPx = 0;
    if (this.gl) {
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
      this.gl.clearColor(0, 0, 0, 0);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    }
  }

  destroy() {
    this.disposePyramid();
    if (!this.gl) return;
    const gl = this.gl;
    if (this.videoTex) gl.deleteTexture(this.videoTex);
    if (this.dispTex) gl.deleteTexture(this.dispTex);
    if (this.quadBuf) gl.deleteBuffer(this.quadBuf);
    for (const p of Object.values(this.programs)) {
      if (p) gl.deleteProgram(p);
    }
    this.programs = {};
    this.gl = null;
    this.supported = false;
    this.phaseSupported = false;
  }
}

/**
 * Real-time Physical Motion Amplification supporting 3 modes & SD (CPU 252p) / HD (WebGL Full-HD GPU):
 *  - 'phase': MIT Riesz Pyramid Phase-Based Video Magnification (Fourier shift theorem)
 *  - 'warp': Sub-pixel Lucas-Kanade displacement field + bilinear pixel warp
 *  - 'vibration': Displacement magnitude glow map
 */
class MotionAmplifier {
  constructor(cameraId, getMediaEl, outCanvas, config, options = {}) {
    this.cameraId = cameraId;
    this.getMediaEl = getMediaEl;
    this.outCanvas = outCanvas;
    this.config = { ...DEFAULT_AMP_PREF, ...config };
    this.config.mode = normalizeAmpMode(this.config.mode);
    this.config.quality = normalizeAmpQuality(this.config.quality);
    this.playbackMode = Boolean(options.playbackMode);
    this.onMetrics = typeof options.onMetrics === 'function' ? options.onMetrics : null;

    // Exact 16:9 work buffer divisible cleanly by 4 -> 112x63 displacement grid & SD 3-scale Riesz pyramid
    this.w = 448;
    this.h = 252;
    this.scale = 4;
    this.gw = this.w / this.scale; // 112
    this.gh = this.h / this.scale; // 63

    this.workCanvas = document.createElement('canvas');
    this.workCanvas.width = this.w;
    this.workCanvas.height = this.h;
    this.workCtx = this.workCanvas.getContext('2d', { willReadFrequently: true });

    this.outCtx = this.outCanvas ? this.outCanvas.getContext('2d') : null;
    this.outImg = null;
    this.glCanvas = null;
    this.glEngine = null;

    this.riesz = null;
    this.currLuma = null;
    this.refFast = null;
    this.refSlow = null;
    this.ixArr = null;
    this.iyArr = null;
    this.itArr = null;
    this.shiftX = null;
    this.shiftY = null;
    this.blurX = null;
    this.blurY = null;
    this.initialized = false;
    this.smoothPeakPx = 0;
    this.rafId = null;
    this.lastRun = 0;
    this.lastFrameSig = null;
    this.lastFrameTs = 0;

    if (this.config.enabled) this.start();
  }

  ensureGlEngine() {
    if (this.glEngine) return this.glEngine;
    if (!this.outCanvas || !this.outCanvas.parentElement) return null;
    const c = document.createElement('canvas');
    c.className = this.outCanvas.className.replace(/\bhidden\b/g, '').trim() + ' amp-canvas-gl';
    c.style.transform = this.outCanvas.style.transform;
    c.style.filter = this.outCanvas.style.filter;
    this.outCanvas.insertAdjacentElement('afterend', c);
    const eng = new WebGLMotionEngine(c);
    if (!eng.supported) {
      eng.destroy();
      c.remove();
      return null;
    }
    this.glCanvas = c;
    this.glEngine = eng;
    return eng;
  }

  destroyGlEngine() {
    if (this.glEngine) {
      this.glEngine.destroy();
      this.glEngine = null;
    }
    if (this.glCanvas) {
      this.glCanvas.remove();
      this.glCanvas = null;
    }
  }

  syncCanvasVisibility(useGl) {
    if (useGl && this.glCanvas) {
      this.glCanvas.classList.remove('hidden');
      this.glCanvas.style.transform = this.outCanvas ? this.outCanvas.style.transform : '';
      this.glCanvas.style.filter = this.outCanvas ? this.outCanvas.style.filter : '';
      if (this.outCanvas) this.outCanvas.classList.add('hidden');
    } else {
      if (this.glCanvas) this.glCanvas.classList.add('hidden');
      if (this.outCanvas && this.config.enabled) this.outCanvas.classList.remove('hidden');
    }
  }

  updateConfig(cfg) {
    const wasEnabled = this.config.enabled;
    const prevMode = this.config.mode;
    const prevQuality = this.config.quality;
    this.config = { ...DEFAULT_AMP_PREF, ...cfg };
    this.config.mode = normalizeAmpMode(this.config.mode);
    this.config.quality = normalizeAmpQuality(this.config.quality);
    if (this.config.enabled && !wasEnabled) {
      this.start();
    } else if (!this.config.enabled && wasEnabled) {
      this.stop();
    } else if (this.config.enabled && (prevMode !== this.config.mode || prevQuality !== this.config.quality)) {
      if (this.config.quality === 'sd') {
        this.destroyGlEngine();
        this.syncCanvasVisibility(false);
      }
      this.resetState();
      if (this.playbackMode) this.step({ allowPaused: true, force: true });
    }
  }

  start() {
    if (this.rafId) return;
    if (this.outCanvas) {
      this.outCanvas.width = this.w;
      this.outCanvas.height = this.h;
      this.outCanvas.classList.remove('hidden');
      this.outCtx = this.outCanvas.getContext('2d');
      this.outImg = this.outCtx.createImageData(this.w, this.h);
    }
    const gLen = this.gw * this.gh;
    this.riesz = new RieszPhaseEngine(this.w, this.h);
    this.currLuma = new Float32Array(gLen);
    this.refFast = new Float32Array(gLen);
    this.refSlow = new Float32Array(gLen);
    this.ixArr = new Float32Array(gLen);
    this.iyArr = new Float32Array(gLen);
    this.itArr = new Float32Array(gLen);
    this.shiftX = new Float32Array(gLen);
    this.shiftY = new Float32Array(gLen);
    this.blurX = new Float32Array(gLen);
    this.blurY = new Float32Array(gLen);
    this.initialized = false;
    this.lastMediaTime = null;
    this.smoothPeakPx = 0;
    this.lastRun = 0;

    if (this.playbackMode) {
      this.step({ allowPaused: true, force: true });
    }

    const loop = (ts) => {
      this.rafId = requestAnimationFrame(loop);
      const minInterval = this.config.quality === 'hd' ? 32 : 42; // ~30fps GPU HD, ~24fps CPU SD
      if (ts - this.lastRun < minInterval) return;
      this.lastRun = ts;
      this.step();
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.destroyGlEngine();
    if (this.outCanvas) {
      this.outCanvas.classList.add('hidden');
      if (this.outCtx) this.outCtx.clearRect(0, 0, this.outCanvas.width, this.outCanvas.height);
    }
    this.riesz = null;
    this.currLuma = null;
    this.refFast = null;
    this.refSlow = null;
    this.ixArr = null;
    this.iyArr = null;
    this.itArr = null;
    this.shiftX = null;
    this.shiftY = null;
    this.blurX = null;
    this.blurY = null;
    this.outImg = null;
    this.initialized = false;
    this.smoothPeakPx = 0;
    if (this.onMetrics) this.onMetrics({ peakSensorPx: 0 });
  }

  blurFieldSeparable(radius) {
    const gw = this.gw;
    const gh = this.gh;
    const sx = this.shiftX;
    const sy = this.shiftY;
    const bx = this.blurX;
    const by = this.blurY;
    const span = radius * 2 + 1;

    // Horizontal pass
    for (let y = 0; y < gh; y++) {
      const row = y * gw;
      for (let x = 0; x < gw; x++) {
        let ax = 0, ay = 0;
        for (let dx = -radius; dx <= radius; dx++) {
          const cx = x + dx < 0 ? 0 : x + dx >= gw ? gw - 1 : x + dx;
          ax += sx[row + cx];
          ay += sy[row + cx];
        }
        bx[row + x] = ax / span;
        by[row + x] = ay / span;
      }
    }

    // Vertical pass
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        let ax = 0, ay = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          const cy = y + dy < 0 ? 0 : y + dy >= gh ? gh - 1 : y + dy;
          ax += bx[cy * gw + x];
          ay += by[cy * gw + x];
        }
        sx[y * gw + x] = ax / span;
        sy[y * gw + x] = ay / span;
      }
    }
  }

  resetState() {
    this.initialized = false;
    this.smoothPeakPx = 0;
    this.lastFrameSig = null;
    this.lastFrameTs = 0;
    this.lastMediaTime = null;
    if (this.riesz) this.riesz.reset();
    if (this.glEngine) this.glEngine.reset();
    if (this.shiftX) this.shiftX.fill(0);
    if (this.shiftY) this.shiftY.fill(0);
    if (this.outCtx && this.outCanvas) {
      this.outCtx.clearRect(0, 0, this.outCanvas.width, this.outCanvas.height);
    }
  }

  hasNewMediaFrame(media, force = false) {
    // Skip duplicate identical frames on 10-15 fps CCTV streams so temporal bandpass never dilutes the motion signal!
    const now = performance.now();
    let sig = null;
    if (media.tagName === 'IMG') {
      sig = media.currentSrc || media.src || null;
    } else if (media.tagName === 'VIDEO') {
      const ct = Number.isFinite(media.currentTime) ? media.currentTime.toFixed(3) : '0';
      if (typeof media.getVideoPlaybackQuality === 'function') {
        const q = media.getVideoPlaybackQuality();
        if (q && q.totalVideoFrames > 0) sig = `vf:${q.totalVideoFrames}@${ct}`;
      }
      if (!sig) sig = `ct:${ct}`;
    }
    if (!force && sig && sig === this.lastFrameSig && now - this.lastFrameTs < 250) {
      return false;
    }
    this.lastFrameSig = sig;
    this.lastFrameTs = now;
    return true;
  }

  step({ allowPaused = false, force = false } = {}) {
    if (!this.outCtx || !this.outImg || !this.currLuma) return;
    const media = this.getMediaEl();
    if (!media) return;
    if (media.tagName === 'VIDEO' && (media.readyState < 2 || media.videoWidth === 0)) return;
    if (this.playbackMode && media.tagName === 'VIDEO' && !allowPaused && (media.paused || media.ended)) return;
    if (media.tagName === 'IMG' && (!media.complete || media.naturalWidth === 0)) return;
    if (!this.hasNewMediaFrame(media, force)) return;

    if (this.playbackMode && media.tagName === 'VIDEO') {
      const ct = media.currentTime || 0;
      // Smooth scrubbing (<= 1.5s step) keeps temporal amplification alive; only large time jumps reset baseline!
      if (this.lastMediaTime !== null && Math.abs(ct - this.lastMediaTime) > 1.5) {
        this.resetState();
      }
      this.lastMediaTime = ct;
    }

    const nativeW = media.videoWidth || media.naturalWidth || 1280;
    const nativeH = media.videoHeight || media.naturalHeight || 720;
    const wantHd = this.config.quality === 'hd';
    const speed = Math.max(10, Math.min(95, Number(this.config.speed) || 45));
    const fLow = 0.015 + (speed / 100) * 0.14;
    const fHigh = Math.min(0.96, fLow + 0.28 + (speed / 100) * 0.48);
    const alpha = Math.max(1, Math.min(50, Number(this.config.strength) || 7));
    const gate = Math.max(0, Math.min(25, Number(this.config.noiseGate ?? 5)));
    const smooth = Math.max(0, Math.min(2, Math.round(Number(this.config.smooth ?? 2))));

    // Mode 1: MIT Riesz Pyramid Phase-Based Video Magnification (HD = WebGL2 GPU native resolution, SD = CPU 448x252)
    if (this.config.mode === 'phase') {
      if (wantHd) {
        const eng = this.ensureGlEngine();
        if (eng && eng.phaseSupported) {
          const peakPx = eng.stepPhase(media, nativeW, nativeH, { alpha, fLow, fHigh, gate, smooth });
          if (peakPx !== null) {
            this.syncCanvasVisibility(true);
            this.smoothPeakPx = this.smoothPeakPx * 0.65 + peakPx * 0.35;
            if (this.onMetrics) this.onMetrics({ peakSensorPx: this.smoothPeakPx });
            return;
          }
        }
      }
      this.syncCanvasVisibility(false);
      try {
        this.workCtx.drawImage(media, 0, 0, this.w, this.h);
      } catch {
        return;
      }
      const src = this.workCtx.getImageData(0, 0, this.w, this.h).data;
      const out = this.outImg.data;
      if (this.riesz) {
        const peakWorkPx = this.riesz.step(src, out, { alpha, fLow, fHigh, gate, smooth });
        const peakSensorPx = peakWorkPx * (nativeW / this.w);
        this.smoothPeakPx = this.smoothPeakPx * 0.65 + peakSensorPx * 0.35;
        if (this.onMetrics) this.onMetrics({ peakSensorPx: this.smoothPeakPx });
        this.outCtx.putImageData(this.outImg, 0, 0);
      }
      return;
    }

    try {
      this.workCtx.drawImage(media, 0, 0, this.w, this.h);
    } catch {
      return;
    }

    const src = this.workCtx.getImageData(0, 0, this.w, this.h).data;
    const out = this.outImg.data;

    const w = this.w;
    const h = this.h;
    const gw = this.gw;
    const gh = this.gh;
    const sc = this.scale;
    const currLuma = this.currLuma;
    const refFast = this.refFast;
    const refSlow = this.refSlow;

    // 1. Anti-aliased 4x4 block-averaged luminance grid (suppresses H.264/MJPEG grain while keeping sub-pixel edge precision)
    for (let gy = 0; gy < gh; gy++) {
      const yBase = gy * sc;
      const gRow = gy * gw;
      for (let gx = 0; gx < gw; gx++) {
        const xBase = gx * sc;
        let sum = 0;
        for (let dy = 0; dy < sc; dy++) {
          let p = ((yBase + dy) * w + xBase) * 4;
          for (let dx = 0; dx < sc; dx++, p += 4) {
            sum += src[p] * 0.299 + src[p + 1] * 0.587 + src[p + 2] * 0.114;
          }
        }
        currLuma[gRow + gx] = sum * 0.0625; // divide by 16
      }
    }

    if (!this.initialized) {
      refFast.set(currLuma);
      refSlow.set(currLuma);
      this.shiftX.fill(0);
      this.shiftY.fill(0);
      this.initialized = true;
      if (wantHd) {
        const eng = this.ensureGlEngine();
        if (eng && eng.supported) {
          this.syncCanvasVisibility(true);
          if (this.config.mode === 'vibration') {
            eng.stepVibration(nativeW, nativeH, this.shiftX, this.shiftY, gw, gh, this.config.vibDimBg !== false);
          } else {
            eng.stepWarp(media, nativeW, nativeH, this.shiftX, this.shiftY, gw, gh, w, h);
          }
          return;
        }
      }
      this.syncCanvasVisibility(false);
      out.set(src);
      this.outCtx.putImageData(this.outImg, 0, 0);
      return;
    }

    const isVibMap = this.config.mode === 'vibration';

    const ixArr = this.ixArr;
    const iyArr = this.iyArr;
    const itArr = this.itArr;
    const gLen = gw * gh;

    // 2. Temporal bandpass on luminance: refSlow = resting equilibrium, refFast = instantaneous displaced state
    for (let i = 0; i < gLen; i++) {
      const l = currLuma[i];
      refFast[i] += fHigh * (l - refFast[i]);
      refSlow[i] += fLow * (l - refSlow[i]);
      itArr[i] = refFast[i] - refSlow[i];
    }

    // Spatial gradients of the resting reference frame
    for (let y = 0; y < gh; y++) {
      const row = y * gw;
      const yUp = y > 0 ? (y - 1) * gw : 0;
      const yDn = y < gh - 1 ? (y + 1) * gw : (gh - 1) * gw;
      for (let x = 0; x < gw; x++) {
        const xl = x > 0 ? x - 1 : 0;
        const xr = x < gw - 1 ? x + 1 : gw - 1;
        ixArr[row + x] = 0.5 * (refSlow[row + xr] - refSlow[row + xl]);
        iyArr[row + x] = 0.5 * (refSlow[yDn + x] - refSlow[yUp + x]);
      }
    }

    // 3. Damped 5x5 Lucas-Kanade sub-pixel displacement estimation (u, v) per 4x4 cell
    const shiftX = this.shiftX;
    const shiftY = this.shiftY;
    const gateLuma = gate * 0.35;
    const lambda = 75;
    const rawCap = 1.2; // grid cells (4.8px true motion before saturation)
    const maxShiftPx = 22; // max physical warp displacement at 448x252 (~63px on 720p)
    const gainPx = sc * alpha;
    let peakRawWorkPx = 0;

    for (let y = 0; y < gh; y++) {
      const y0 = y < 2 ? 0 : y - 2;
      const y1 = y > gh - 3 ? gh - 1 : y + 2;
      for (let x = 0; x < gw; x++) {
        const x0 = x < 2 ? 0 : x - 2;
        const x1 = x > gw - 3 ? gw - 1 : x + 2;
        let A = 0, B = 0, C = 0, D = 0, E = 0, sumAbsIt = 0, cnt = 0;

        for (let py = y0; py <= y1; py++) {
          const pRow = py * gw;
          for (let px = x0; px <= x1; px++) {
            const idx = pRow + px;
            const ix = ixArr[idx];
            const iy = iyArr[idx];
            const it = itArr[idx];
            A += ix * ix;
            B += ix * iy;
            C += iy * iy;
            D += ix * it;
            E += iy * it;
            sumAbsIt += it < 0 ? -it : it;
            cnt += 1;
          }
        }

        const gi = y * gw + x;
        const avgAbsIt = sumAbsIt / cnt;
        if (avgAbsIt <= gateLuma || A + C < 24) {
          shiftX[gi] = 0;
          shiftY[gi] = 0;
          continue;
        }

        const softGate = (avgAbsIt - gateLuma) / avgAbsIt;
        const A2 = A + lambda;
        const C2 = C + lambda;
        const det = A2 * C2 - B * B;
        if (det < 100) {
          shiftX[gi] = 0;
          shiftY[gi] = 0;
          continue;
        }

        let u = ((-C2 * D + B * E) / det) * softGate;
        let v = ((B * D - A2 * E) / det) * softGate;

        const rawMag = Math.hypot(u, v);
        if (rawMag > 0.0005) {
          const capped = rawCap * Math.tanh(rawMag / rawCap);
          const s = capped / rawMag;
          u *= s;
          v *= s;
          const realWorkPx = capped * sc;
          if (realWorkPx > peakRawWorkPx) peakRawWorkPx = realWorkPx;
        }

        let pxDx = u * gainPx;
        let pxDy = v * gainPx;
        const ampMag = Math.hypot(pxDx, pxDy);
        if (ampMag > 0.01) {
          const sat = maxShiftPx * Math.tanh(ampMag / maxShiftPx);
          const s = sat / ampMag;
          pxDx *= s;
          pxDy *= s;
        }

        shiftX[gi] = pxDx;
        shiftY[gi] = pxDy;
      }
    }

    // 4. Spatial coherence smoothing so entire leaves / motor housings move smoothly as solid objects
    if (smooth === 1) {
      this.blurFieldSeparable(1);
      this.blurFieldSeparable(1);
    } else if (smooth >= 2) {
      this.blurFieldSeparable(2);
      this.blurFieldSeparable(2);
    } else {
      // Gentle single pass even at "Off" avoids block seams during warp
      this.blurFieldSeparable(1);
    }

    // 5. Render output: HD uses WebGL GPU (native Full-HD warp / transparent HD vibration overlay); SD uses fast 252p CPU
    if (wantHd) {
      const eng = this.ensureGlEngine();
      if (eng && eng.supported) {
        this.syncCanvasVisibility(true);
        const ok = isVibMap
          ? eng.stepVibration(nativeW, nativeH, shiftX, shiftY, gw, gh, this.config.vibDimBg !== false)
          : eng.stepWarp(media, nativeW, nativeH, shiftX, shiftY, gw, gh, w, h);
        if (ok) {
          const peakSensorPx = peakRawWorkPx * (nativeW / this.w);
          this.smoothPeakPx = this.smoothPeakPx * 0.65 + peakSensorPx * 0.35;
          if (this.onMetrics) this.onMetrics({ peakSensorPx: this.smoothPeakPx });
          return;
        }
      }
    }

    this.syncCanvasVisibility(false);
    const maxX = w - 1.001;
    const maxY = h - 1.001;
    const invSc = 1 / sc;

    if (!isVibMap) {
      for (let y = 0; y < h; y++) {
        const gyf = y * invSc - 0.5;
        const gy0 = gyf < 0 ? 0 : gyf >= gh - 1 ? gh - 2 : gyf | 0;
        const gy1 = gy0 + 1;
        const fy = gyf < 0 ? 0 : gyf > gh - 1 ? 1 : gyf - gy0;
        const fy0 = 1 - fy;
        const gRow0 = gy0 * gw;
        const gRow1 = gy1 * gw;
        const dstRow = y * w;

        for (let x = 0; x < w; x++) {
          const gxf = x * invSc - 0.5;
          const gx0 = gxf < 0 ? 0 : gxf >= gw - 1 ? gw - 2 : gxf | 0;
          const gx1 = gx0 + 1;
          const fx = gxf < 0 ? 0 : gxf > gw - 1 ? 1 : gxf - gx0;
          const fx0 = 1 - fx;

          const i00 = gRow0 + gx0;
          const i10 = gRow0 + gx1;
          const i01 = gRow1 + gx0;
          const i11 = gRow1 + gx1;

          const w00 = fx0 * fy0;
          const w10 = fx * fy0;
          const w01 = fx0 * fy;
          const w11 = fx * fy;

          const dx = shiftX[i00] * w00 + shiftX[i10] * w10 + shiftX[i01] * w01 + shiftX[i11] * w11;
          const dy = shiftY[i00] * w00 + shiftY[i10] * w10 + shiftY[i01] * w01 + shiftY[i11] * w11;

          const j = (dstRow + x) * 4;
          if (dx > -0.08 && dx < 0.08 && dy > -0.08 && dy < 0.08) {
            out[j] = src[j];
            out[j + 1] = src[j + 1];
            out[j + 2] = src[j + 2];
            out[j + 3] = 255;
            continue;
          }

          let sx = x - dx;
          let sy = y - dy;
          if (sx < 0) sx = 0; else if (sx > maxX) sx = maxX;
          if (sy < 0) sy = 0; else if (sy > maxY) sy = maxY;

          const x0 = sx | 0;
          const y0 = sy | 0;
          const tx = sx - x0;
          const ty = sy - y0;
          const tx0 = 1 - tx;
          const ty0 = 1 - ty;

          const p00 = (y0 * w + x0) * 4;
          const p10 = p00 + 4;
          const p01 = p00 + w * 4;
          const p11 = p01 + 4;

          const b00 = tx0 * ty0;
          const b10 = tx * ty0;
          const b01 = tx0 * ty;
          const b11 = tx * ty;

          out[j] = src[p00] * b00 + src[p10] * b10 + src[p01] * b01 + src[p11] * b11;
          out[j + 1] = src[p00 + 1] * b00 + src[p10 + 1] * b10 + src[p01 + 1] * b01 + src[p11 + 1] * b11;
          out[j + 2] = src[p00 + 2] * b00 + src[p10 + 2] * b10 + src[p01 + 2] * b01 + src[p11 + 2] * b11;
          out[j + 3] = 255;
        }
      }
    } else {
      // Vibration Map: highlights physical displacement amplitude in glowing cyan -> yellow -> orange
      const dimBg = this.config.vibDimBg !== false;
      for (let y = 0; y < h; y++) {
        const gyf = y * invSc - 0.5;
        const gy0 = gyf < 0 ? 0 : gyf >= gh - 1 ? gh - 2 : gyf | 0;
        const gy1 = gy0 + 1;
        const fy = gyf < 0 ? 0 : gyf > gh - 1 ? 1 : gyf - gy0;
        const fy0 = 1 - fy;
        const gRow0 = gy0 * gw;
        const gRow1 = gy1 * gw;
        const dstRow = y * w;

        for (let x = 0; x < w; x++) {
          const gxf = x * invSc - 0.5;
          const gx0 = gxf < 0 ? 0 : gxf >= gw - 1 ? gw - 2 : gxf | 0;
          const gx1 = gx0 + 1;
          const fx = gxf < 0 ? 0 : gxf > gw - 1 ? 1 : gxf - gx0;
          const fx0 = 1 - fx;

          const i00 = gRow0 + gx0;
          const i10 = gRow0 + gx1;
          const i01 = gRow1 + gx0;
          const i11 = gRow1 + gx1;

          const w00 = fx0 * fy0;
          const w10 = fx * fy0;
          const w01 = fx0 * fy;
          const w11 = fx * fy;

          const dx = shiftX[i00] * w00 + shiftX[i10] * w10 + shiftX[i01] * w01 + shiftX[i11] * w11;
          const dy = shiftY[i00] * w00 + shiftY[i10] * w10 + shiftY[i01] * w01 + shiftY[i11] * w11;
          const mag = Math.hypot(dx, dy);
          const e = Math.min(1, mag / 9.0);

          const j = (dstRow + x) * 4;
          if (dimBg) {
            const baseR = src[j] * 0.28;
            const baseG = src[j + 1] * 0.28;
            const baseB = src[j + 2] * 0.34;

            const hiR = e < 0.45 ? e * 120 : 54 + ((e - 0.45) / 0.55) * 201;
            const hiG = e < 0.5 ? e * 2 * 235 : 235 - ((e - 0.5) / 0.5) * 145;
            const hiB = e < 0.45 ? (e / 0.45) * 255 : 255 * (1 - (e - 0.45) / 0.55);

            const nr = baseR + hiR;
            const ng = baseG + hiG;
            const nb = baseB + hiB;

            out[j] = nr > 255 ? 255 : nr;
            out[j + 1] = ng > 255 ? 255 : ng;
            out[j + 2] = nb > 255 ? 255 : nb;
            out[j + 3] = 255;
          } else {
            if (e < 0.03) {
              out[j] = src[j];
              out[j + 1] = src[j + 1];
              out[j + 2] = src[j + 2];
              out[j + 3] = 255;
              continue;
            }
            // Full-brightness live video with vivid alpha-blended vibration heatmap
            const heatR = e < 0.45 ? 34 + (e / 0.45) * 216 : 250;
            const heatG = e < 0.5 ? 211 + (e / 0.5) * 25 : 236 - ((e - 0.5) / 0.5) * 140;
            const heatB = e < 0.45 ? 238 - (e / 0.45) * 180 : 58 * (1 - (e - 0.45) / 0.55);
            const blend = Math.min(0.82, e * 1.05);
            const inv = 1 - blend;
            out[j] = src[j] * inv + heatR * blend;
            out[j + 1] = src[j + 1] * inv + heatG * blend;
            out[j + 2] = src[j + 2] * inv + heatB * blend;
            out[j + 3] = 255;
          }
        }
      }
    }

    const peakSensorPx = peakRawWorkPx * (nativeW / this.w);
    this.smoothPeakPx = this.smoothPeakPx * 0.65 + peakSensorPx * 0.35;
    if (this.onMetrics) this.onMetrics({ peakSensorPx: this.smoothPeakPx });
    this.outCtx.putImageData(this.outImg, 0, 0);
  }

  destroy() {
    this.stop();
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

/**
 * Browser-local USB / built-in webcam player via MediaDevices.getUserMedia.
 * Drives live video, status badges, and optional microphone audio level monitoring.
 */
class WebcamPlayer {
  constructor(cam, videoEl, onStatus, onAudioLevel) {
    this.cam = cam;
    this.videoEl = videoEl;
    this.onStatus = onStatus;
    this.onAudioLevel = onAudioLevel;
    this.stream = null;
    this.audioCtx = null;
    this.analyser = null;
    this.gainNode = null;
    this.audioTimer = null;
    this.noiseFloor = null;
    this.holdUntil = 0;
    this.running = false;
    this.micEnabled = Boolean(cam.micEnabled);
    this.volume = (state.volumes.get(cam.id) ?? 0) / 100; // Default 0% speaker output to avoid laptop feedback
  }

  getResolutionConstraint() {
    const res = this.cam.webcamResolution || '720p';
    if (res === '1080p') return { width: { ideal: 1920 }, height: { ideal: 1080 } };
    if (res === '480p') return { width: { ideal: 640 }, height: { ideal: 480 } };
    return { width: { ideal: 1280 }, height: { ideal: 720 } };
  }

  emitStatus(patch) {
    if (!this.onStatus) return;
    this.onStatus({
      id: this.cam.id,
      source: 'webcam',
      micEnabled: this.micEnabled,
      ...patch,
    });
  }

  async start() {
    this.stop(true);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.emitStatus({
        state: 'error',
        message: 'Webcam unavailable',
        lastError: 'Browser requires localhost or HTTPS for navigator.mediaDevices.getUserMedia',
      });
      return;
    }

    this.running = true;
    this.emitStatus({ state: 'connecting', message: 'Opening local webcam...', lastError: '' });

    const videoConstraint = { ...this.getResolutionConstraint() };
    if (this.cam.webcamDeviceId) {
      videoConstraint.deviceId = { ideal: this.cam.webcamDeviceId };
    }

    try {
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraint,
          audio: this.micEnabled,
        });
      } catch (err) {
        // Fallback to video-only if mic permission or audio device fails
        if (this.micEnabled) {
          this.micEnabled = false;
          stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false });
        } else {
          throw err;
        }
      }

      if (!this.running) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }

      this.stream = stream;
      this.videoEl.srcObject = stream;
      this.videoEl.muted = true; // Audio output is routed via Web Audio gainNode when user raises volume
      await this.videoEl.play().catch(() => {});

      const vTrack = stream.getVideoTracks()[0];
      const settings = vTrack && vTrack.getSettings ? vTrack.getSettings() : {};
      const width = settings.width || this.videoEl.videoWidth || 1280;
      const height = settings.height || this.videoEl.videoHeight || 720;
      const fps = settings.frameRate ? Math.round(settings.frameRate) : 30;

      if (vTrack) {
        vTrack.addEventListener('ended', () => {
          if (this.running) {
            this.emitStatus({ state: 'error', message: 'Webcam disconnected', lastError: 'Camera stream ended' });
          }
        });
      }

      this.emitStatus({
        state: 'streaming',
        message: 'Local Webcam Live',
        width,
        height,
        fps,
        lastError: '',
      });

      if (this.micEnabled && stream.getAudioTracks().length > 0) {
        this.startAudioMonitor(stream);
      }
    } catch (err) {
      this.running = false;
      this.emitStatus({
        state: 'error',
        message: 'Webcam access denied or unavailable',
        lastError: err && err.message ? err.message : 'Could not open local webcam',
      });
    }
  }

  startAudioMonitor(stream) {
    this.stopAudioMonitor();
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.audioCtx = new AudioCtx();
      const src = this.audioCtx.createMediaStreamSource(stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.volume;
      src.connect(this.analyser);
      this.analyser.connect(this.gainNode);
      this.gainNode.connect(this.audioCtx.destination);

      const timeBuf = new Float32Array(this.analyser.fftSize);
      this.noiseFloor = null;
      this.holdUntil = 0;

      this.audioTimer = setInterval(() => {
        if (!this.analyser || !this.running || !this.micEnabled) return;
        this.analyser.getFloatTimeDomainData(timeBuf);
        let sumSq = 0;
        const bSums = [0, 0, 0, 0];
        const bCnts = [0, 0, 0, 0];
        for (let i = 0; i < timeBuf.length; i++) {
          const sq = timeBuf[i] * timeBuf[i];
          sumSq += sq;
          const bi = Math.min(3, Math.floor((i * 4) / timeBuf.length));
          bSums[bi] += sq;
          bCnts[bi] += 1;
        }
        const rms = Math.sqrt(sumSq / timeBuf.length);
        const level = Math.min(100, Math.round(rms * 380));
        const bars = bSums.map((s, idx) =>
          Math.max(15, Math.min(100, Math.round(Math.sqrt(s / Math.max(1, bCnts[idx])) * 420)))
        );
        const now = Date.now();
        if (this.noiseFloor === null) this.noiseFloor = Math.min(level, 20);
        else if (level <= this.noiseFloor + 10) this.noiseFloor = this.noiseFloor * 0.94 + level * 0.06;
        else this.noiseFloor = this.noiseFloor * 0.996 + level * 0.004;

        const excess = Math.max(0, level - this.noiseFloor);
        const instant = level >= 12 && (excess >= 8 || level >= 36);
        if (instant) this.holdUntil = now + 1150;
        if (this.onAudioLevel) {
          this.onAudioLevel({ level, excess, active: instant || now < this.holdUntil, bars });
        }
      }, 90);
    } catch {
      // ignore audio monitor error
    }
  }

  stopAudioMonitor() {
    if (this.audioTimer) {
      clearInterval(this.audioTimer);
      this.audioTimer = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
      this.analyser = null;
      this.gainNode = null;
    }
    if (this.onAudioLevel) {
      this.onAudioLevel({ level: 0, excess: 0, active: false, bars: [15, 15, 15, 15] });
    }
  }

  setVolume(pct) {
    this.volume = Math.max(0, Math.min(1, Number(pct) / 100));
    if (this.gainNode) this.gainNode.gain.value = this.volume;
  }

  async setMicEnabled(enabled) {
    this.micEnabled = Boolean(enabled);
    if (!this.running) return;
    if (this.micEnabled) {
      if (this.stream && this.stream.getAudioTracks().length > 0) {
        for (const t of this.stream.getAudioTracks()) t.enabled = true;
        this.startAudioMonitor(this.stream);
      } else {
        await this.start();
      }
    } else {
      if (this.stream) {
        for (const t of this.stream.getAudioTracks()) t.enabled = false;
      }
      this.stopAudioMonitor();
    }
  }

  stop(silent = false) {
    this.running = false;
    this.stopAudioMonitor();
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try { t.stop(); } catch {}
      }
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
    if (!silent) {
      this.emitStatus({ state: 'stopped', message: 'Webcam stopped', fps: 0, lastError: '' });
    }
  }

  destroy() {
    this.stop(true);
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
  } else if (msg.type === 'cloud_download_status' && msg.job) {
    handleCloudDownloadStatus(msg.job);
  } else if (msg.type === 'cloud_clip_state' && msg.deviceId && msg.clipId) {
    handleCloudClipStateUpdate(msg);
  } else if (msg.type === 'cloud_analysis_status' && msg.job) {
    handleCloudAnalysisStatus(msg.job);
  } else if (msg.type === 'cloud_clip_analysis' && msg.deviceId && msg.clipId) {
    handleCloudClipAnalysisUpdate(msg);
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

function setEqBars(container, bars) {
  if (!container) return;
  const kids = container.children;
  for (let i = 0; i < kids.length && i < bars.length; i++) {
    kids[i].style.height = `${Math.max(15, Math.min(100, bars[i]))}%`;
  }
}

function updateGlobalSoundBanner() {
  if (!els.soundSourceBadge) return;
  let micEnabledCount = 0;
  const activeSources = [];

  for (const cam of state.cameras.values()) {
    if (cam.micEnabled) {
      micEnabledCount += 1;
      const act = state.soundActivity.get(cam.id);
      if (act && act.active) {
        activeSources.push({ cam, ...act });
      }
    }
  }

  if (micEnabledCount === 0) {
    state.topSoundCameraId = null;
    els.soundSourceBadge.classList.add('hidden');
    els.soundSourceBadge.classList.remove('active', 'listening');
    return;
  }

  els.soundSourceBadge.classList.remove('hidden');

  if (activeSources.length === 0) {
    state.topSoundCameraId = null;
    els.soundSourceBadge.classList.remove('active');
    els.soundSourceBadge.classList.add('listening');
    els.soundSourceText.textContent =
      micEnabledCount === 1 ? '1 Mic Listening' : `${micEnabledCount} Mics Listening`;
    els.soundSourceBadge.title = 'Camera microphones enabled — active sound source will highlight here';
    setEqBars(els.soundSourceEq, [18, 22, 18, 16]);
    return;
  }

  // Pick camera with strongest audio above its ambient noise floor
  activeSources.sort((a, b) => b.excess - a.excess || b.level - a.level);
  const top = activeSources[0];
  state.topSoundCameraId = top.cam.id;

  els.soundSourceBadge.classList.remove('listening');
  els.soundSourceBadge.classList.add('active');
  const extra = activeSources.length > 1 ? ` (+${activeSources.length - 1})` : '';
  els.soundSourceText.textContent = `Sound: ${top.cam.name}${extra}`;
  els.soundSourceBadge.title = activeSources
    .map((s) => `${s.cam.name}: ${s.level}%`)
    .join(' · ') + ' — click to jump to camera';
  setEqBars(els.soundSourceEq, top.bars || [40, 75, 55, 65]);
}

function updateCameraSoundUi(cameraId, info) {
  const { level = 0, excess = 0, active = false, bars = [15, 15, 15, 15] } = info || {};
  state.soundActivity.set(cameraId, { level, excess, active, bars, ts: Date.now() });

  const card = els.grid.querySelector(`[data-cam-id="${cameraId}"]`);
  if (card) {
    const meter = card.querySelector('[data-role="audio-meter"]');
    const txt = card.querySelector('[data-role="audio-level-text"]');
    const soundPill = card.querySelector('[data-role="sound-pill"]');
    const soundPillLvl = card.querySelector('[data-role="sound-pill-lvl"]');
    const headerSound = card.querySelector('[data-role="header-sound"]');
    const hudMic = card.querySelector('[data-role="hud-mic"]');
    const micTbBtn = card.querySelector('.cam-toolbar [data-action="toggle-mic"]');

    if (meter) meter.style.width = `${level}%`;
    if (txt) txt.textContent = active ? `${level}% · Active` : `${level}%`;

    card.classList.toggle('sound-active', active);
    if (soundPill) soundPill.classList.toggle('hidden', !active);
    if (soundPillLvl) soundPillLvl.textContent = `${level}%`;
    if (headerSound) headerSound.classList.toggle('hidden', !active);
    if (hudMic) hudMic.classList.toggle('speaking', active);
    if (micTbBtn) micTbBtn.classList.toggle('sound-pulse', active);

    setEqBars(card.querySelector('[data-role="stage-eq"]'), bars);
    setEqBars(card.querySelector('[data-role="header-eq"]'), bars);
    setEqBars(card.querySelector('[data-role="hud-eq"]'), bars);
  }

  updateVerticalTabAlerts(cameraId, { sound: active });
  updateGlobalSoundBanner();
}

function syncMicAudioState(cameraId, enabled) {
  const audioPlayer = state.audioPlayers.get(cameraId);
  if (audioPlayer) {
    if (enabled) audioPlayer.enable();
    else audioPlayer.disable();
  }
  const webcamPlayer = state.webcamPlayers.get(cameraId);
  if (webcamPlayer) {
    webcamPlayer.setMicEnabled(enabled);
  }
  if (!enabled) {
    updateCameraSoundUi(cameraId, { level: 0, excess: 0, active: false, bars: [15, 15, 15, 15] });
  } else {
    updateGlobalSoundBanner();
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

// --- Vertical Tabs, Minimize & Drag-and-Drop Reorder ---

function saveMinimizedCams() {
  saveJsonPref(STORAGE_MINIMIZED_KEY, Array.from(state.minimizedCams));
}

function setCameraMinimized(cameraId, minimized) {
  if (minimized) {
    state.minimizedCams.add(cameraId);
    if (state.maximizedCamId === cameraId) {
      state.maximizedCamId = null;
    }
  } else {
    state.minimizedCams.delete(cameraId);
  }
  saveMinimizedCams();

  const card = els.grid.querySelector(`[data-cam-id="${cameraId}"]`);
  if (card) {
    card.classList.toggle('minimized', minimized);
    const btn = card.querySelector('[data-action="toggle-minimize"]');
    if (btn) {
      btn.textContent = '─';
      btn.title = 'Minimize camera window';
    }
  }

  applyWindowMaximizeState();
  if (minimized && state.selectedCameraId === cameraId) {
    const nextVisible = Array.from(state.cameras.keys()).find((id) => !state.minimizedCams.has(id));
    selectCamera(nextVisible || null);
  }
  renderVerticalTabs();
  updateMinimizedUi();
}

function applyWindowMaximizeState() {
  if (state.maximizedCamId && (!state.cameras.has(state.maximizedCamId) || state.minimizedCams.has(state.maximizedCamId))) {
    state.maximizedCamId = null;
  }
  const maxId = state.maximizedCamId;
  for (const card of els.grid.querySelectorAll('.cam-card')) {
    const id = card.dataset.camId;
    const isMax = Boolean(maxId && id === maxId);
    card.classList.toggle('maximized', isMax);
    card.classList.toggle('max-hidden', Boolean(maxId && !isMax));
    const maxBtn = card.querySelector('[data-action="toggle-maximize"]');
    if (maxBtn) {
      maxBtn.textContent = isMax ? '❐' : '▢';
      maxBtn.title = isMax ? 'Restore window size' : 'Maximize camera window';
      maxBtn.classList.toggle('active', isMax);
    }
  }
  applyGridLayoutClass();
}

function setCameraMaximized(cameraId) {
  const targetId = cameraId && state.cameras.has(cameraId) ? cameraId : null;
  if (targetId && state.minimizedCams.has(targetId)) {
    state.minimizedCams.delete(targetId);
    saveMinimizedCams();
    const card = els.grid.querySelector(`[data-cam-id="${targetId}"]`);
    if (card) card.classList.remove('minimized');
  }
  state.maximizedCamId = targetId;
  applyWindowMaximizeState();
  if (targetId) {
    selectCamera(targetId);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    requestAnimationFrame(() => applyVideoZoomTransform(targetId));
  } else {
    requestAnimationFrame(() => reclampAllVideoZooms());
  }
  renderVerticalTabs();
  updateMinimizedUi();
}

function restoreAllMinimizedCams() {
  for (const id of Array.from(state.minimizedCams)) {
    state.minimizedCams.delete(id);
    const card = els.grid.querySelector(`[data-cam-id="${id}"]`);
    if (card) {
      card.classList.remove('minimized');
      const btn = card.querySelector('[data-action="toggle-minimize"]');
      if (btn) {
        btn.textContent = '─';
        btn.title = 'Minimize camera window';
      }
    }
  }
  saveMinimizedCams();
  if (!state.selectedCameraId || !state.cameras.has(state.selectedCameraId)) {
    const firstId = state.cameras.keys().next().value;
    if (firstId) selectCamera(firstId);
  }
  renderVerticalTabs();
  updateMinimizedUi();
}

function updateMinimizedUi() {
  const existingMinIds = Array.from(state.minimizedCams).filter((id) => state.cameras.has(id));
  const allMin = state.cameras.size > 0 && existingMinIds.length === state.cameras.size;

  if (els.allMinimizedState) {
    els.allMinimizedState.classList.toggle('hidden', !allMin);
  }
  if (els.btnVtabRestoreAll) {
    els.btnVtabRestoreAll.classList.toggle('hidden', existingMinIds.length === 0);
  }

  // Fallback taskbar dock when Vertical Tabs is disabled so minimized cameras are always 1 click away
  if (els.minimizedDock) {
    const showDock = !state.vtabsEnabled && existingMinIds.length > 0;
    els.minimizedDock.classList.toggle('hidden', !showDock);
    if (showDock) {
      els.minimizedDock.innerHTML = '<span>Minimized:</span>';
      for (const id of existingMinIds) {
        const cam = state.cameras.get(id);
        if (!cam) continue;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip-btn active';
        b.textContent = `▢ ${cam.name}`;
        b.title = `Restore ${cam.name}`;
        b.addEventListener('click', () => {
          setCameraMinimized(id, false);
          selectCamera(id);
        });
        els.minimizedDock.appendChild(b);
      }
      if (existingMinIds.length > 1) {
        const allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.className = 'chip-btn';
        allBtn.textContent = 'Restore All';
        allBtn.addEventListener('click', restoreAllMinimizedCams);
        els.minimizedDock.appendChild(allBtn);
      }
    }
  }
}

function updateVerticalTabAlerts(cameraId, patch) {
  const tab = els.vtabsList ? els.vtabsList.querySelector(`[data-vtab-id="${cameraId}"]`) : null;
  if (!tab) return;
  if (patch.motion !== undefined) {
    tab.classList.toggle('motion-alert', Boolean(patch.motion));
    const mEl = tab.querySelector('[data-vtab-motion]');
    if (mEl) mEl.classList.toggle('hidden', !patch.motion);
  }
  if (patch.sound !== undefined) {
    tab.classList.toggle('sound-active', Boolean(patch.sound));
    const sEl = tab.querySelector('[data-vtab-sound]');
    if (sEl) sEl.classList.toggle('hidden', !patch.sound);
  }
}

function applyGridLayoutClass() {
  els.grid.className = `camera-grid layout-${state.gridLayout}${state.maximizedCamId ? ' has-maximized' : ''}`;
}

function syncVerticalTabSelection() {
  if (!els.vtabsList) return;
  for (const btn of els.vtabsList.querySelectorAll('.vtab-btn')) {
    const id = btn.dataset.vtabId;
    btn.classList.toggle(
      'active',
      Boolean(state.selectedCameraId && id === state.selectedCameraId && !state.minimizedCams.has(id))
    );
  }
}

function setVerticalTabsEnabled(enabled) {
  state.vtabsEnabled = Boolean(enabled);
  try {
    localStorage.setItem(STORAGE_VTABS_KEY, state.vtabsEnabled ? '1' : '0');
  } catch {}
  els.vtabsSidebar.classList.toggle('hidden', !state.vtabsEnabled);
  els.btnVerticalTabs.classList.toggle('active', state.vtabsEnabled);
  renderVerticalTabs();
  applyGridLayoutClass();
  updateMinimizedUi();
}

function renderVerticalTabs() {
  if (!els.vtabsList) return;
  els.vtabsList.innerHTML = '';
  for (const cam of state.cameras.values()) {
    const st = cam.status || { state: 'stopped' };
    const isMin = state.minimizedCams.has(cam.id);
    const isSelected = !isMin && state.selectedCameraId === cam.id;
    const snd = state.soundActivity.get(cam.id);
    const card = els.grid.querySelector(`[data-cam-id="${cam.id}"]`);
    const hasMotion = Boolean(card && card.classList.contains('motion-alert'));
    const hasSound = Boolean(snd && snd.active);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `vtab-btn ${isSelected ? 'active' : ''} ${isMin ? 'minimized-tab' : ''} ${hasMotion ? 'motion-alert' : ''} ${hasSound ? 'sound-active' : ''}`;
    btn.dataset.vtabId = cam.id;
    btn.draggable = true;

    const protoTag =
      cam.protocol === 'webcam'
        ? 'WEBCAM'
        : cam.protocol === 'rtsp'
          ? 'RTSP'
          : cam.deviceId || 'V380';
    const subParts = [protoTag];
    if (isMin) subParts.push('Minimized');
    else if (st.state === 'streaming') subParts.push(st.width && st.height ? `${st.width}×${st.height}` : 'LIVE');
    else subParts.push(st.state || 'Idle');

    btn.innerHTML = `
      <span class="vtab-dot ${cam.protocol === 'webcam' && st.state === 'streaming' ? 'webcam' : st.state || 'stopped'}"></span>
      <span class="vtab-meta">
        <span class="vtab-name">${escapeHtml(cam.name)}</span>
        <span class="vtab-sub">${escapeHtml(subParts.join(' · '))}</span>
      </span>
      <span class="vtab-indicators">
        <span data-vtab-sound class="${hasSound ? '' : 'hidden'}" title="Active sound">🔊</span>
        <span data-vtab-motion class="${hasMotion ? '' : 'hidden'}" title="Motion detected">🔴</span>
        ${isMin ? '<span class="vtab-restore-tag" title="Restore to grid">▢</span>' : ''}
      </span>
    `;

    btn.addEventListener('click', () => {
      // Windows taskbar feel: restore if minimized, unmaximize another maximized window so this one is visible, and focus (blue border)
      if (state.maximizedCamId && state.maximizedCamId !== cam.id) {
        setCameraMaximized(null);
      }
      if (state.minimizedCams.has(cam.id)) {
        setCameraMinimized(cam.id, false);
      }
      selectCamera(cam.id);
      const targetCard = els.grid.querySelector(`[data-cam-id="${cam.id}"]`);
      if (targetCard) {
        targetCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });

    // Drag-and-drop reorder directly inside Vertical Tabs sidebar too
    btn.addEventListener('dragstart', (e) => {
      state.draggedCamId = cam.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', cam.id);
    });
    btn.addEventListener('dragover', (e) => {
      if (!state.draggedCamId || state.draggedCamId === cam.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      btn.classList.add('drag-over');
    });
    btn.addEventListener('dragleave', () => btn.classList.remove('drag-over'));
    btn.addEventListener('drop', (e) => {
      e.preventDefault();
      btn.classList.remove('drag-over');
      const fromId = state.draggedCamId || e.dataTransfer.getData('text/plain');
      if (fromId && fromId !== cam.id) {
        reorderCamerasClient(fromId, cam.id);
      }
      state.draggedCamId = null;
    });
    btn.addEventListener('dragend', () => {
      state.draggedCamId = null;
      for (const el of els.vtabsList.querySelectorAll('.drag-over')) el.classList.remove('drag-over');
    });

    els.vtabsList.appendChild(btn);
  }
}

async function reorderCamerasClient(fromId, toId) {
  const ids = Array.from(state.cameras.keys());
  const fromIdx = ids.indexOf(fromId);
  const toIdx = ids.indexOf(toId);
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

  ids.splice(fromIdx, 1);
  ids.splice(toIdx, 0, fromId);

  // Optimistic reorder in memory and DOM without interrupting live streams
  const reorderedMap = new Map();
  for (const id of ids) {
    reorderedMap.set(id, state.cameras.get(id));
    const card = els.grid.querySelector(`[data-cam-id="${id}"]`);
    if (card) els.grid.appendChild(card);
  }
  state.cameras = reorderedMap;
  renderVerticalTabs();

  try {
    await api('/api/cameras/reorder', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  } catch {
    // ignore; next WS broadcast will reconcile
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

  const orderedMap = new Map();
  for (const cam of cameraList) {
    const prev = state.cameras.get(cam.id);
    // Preserve local webcam runtime status when server broadcasts list updates
    if (prev && prev.protocol === 'webcam' && cam.protocol === 'webcam' && prev.status) {
      cam.status = { ...prev.status, micEnabled: Boolean(cam.micEnabled) };
    }
    orderedMap.set(cam.id, cam);
    if (!prev) {
      createCameraCard(cam);
    } else if (
      prev.renderMode !== cam.renderMode ||
      prev.name !== cam.name ||
      prev.protocol !== cam.protocol ||
      prev.deviceId !== cam.deviceId ||
      prev.ip !== cam.ip ||
      prev.quality !== cam.quality ||
      prev.webcamDeviceId !== cam.webcamDeviceId ||
      prev.webcamResolution !== cam.webcamResolution
    ) {
      destroyCameraCard(cam.id);
      createCameraCard(cam);
      if (cam.protocol !== 'webcam' && state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({ type: 'prime', cameraId: cam.id }));
      }
    } else {
      updateCardStatus(cam);
      syncMicAudioState(cam.id, Boolean(cam.micEnabled));
    }
  }

  state.cameras = orderedMap;

  // Ensure DOM card order matches server camera order without destroying video elements
  for (const id of state.cameras.keys()) {
    const card = els.grid.querySelector(`[data-cam-id="${id}"]`);
    if (card) els.grid.appendChild(card);
  }

  els.emptyState.classList.toggle('hidden', state.cameras.size > 0);
  if (!state.selectedCameraId || !state.cameras.has(state.selectedCameraId) || state.minimizedCams.has(state.selectedCameraId)) {
    const visibleCams = Array.from(state.cameras.values()).filter((c) => !state.minimizedCams.has(c.id));
    const firstV380 = visibleCams.find((c) => c.protocol && c.protocol.startsWith('v380'));
    const firstAny = visibleCams[0];
    selectCamera(firstV380 ? firstV380.id : firstAny ? firstAny.id : null);
  }
  updateSummary();
  applyWindowMaximizeState();
  renderVerticalTabs();
  updateMinimizedUi();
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
  const webcamPlayer = state.webcamPlayers.get(id);
  if (webcamPlayer) {
    webcamPlayer.destroy();
    state.webcamPlayers.delete(id);
  }
  const audioPlayer = state.audioPlayers.get(id);
  if (audioPlayer) {
    audioPlayer.destroy();
    state.audioPlayers.delete(id);
  }
  state.soundActivity.delete(id);
  updateGlobalSoundBanner();
  const detector = state.motionDetectors.get(id);
  if (detector) {
    detector.destroy();
    state.motionDetectors.delete(id);
  }
  const amplifier = state.motionAmplifiers.get(id);
  if (amplifier) {
    amplifier.destroy();
    state.motionAmplifiers.delete(id);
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
  const isWebcam = cam.protocol === 'webcam';
  const hasMic = isV380 || isWebcam;
  const isMjpeg = !isWebcam && (cam.renderMode || 'mse') === 'mjpeg';
  const isMinimized = state.minimizedCams.has(cam.id);
  const isMaximized = state.maximizedCamId === cam.id;
  const zs = getZoomState(cam.id);
  const zoom = zs.scale;
  const vol = state.volumes.get(cam.id) ?? (isWebcam ? 0 : 80);
  const imgPref = getImagePref(cam.id);
  const motPref = getMotionPref(cam.id);
  const ampPref = getAmpPref(cam.id);
  const micOn = Boolean(cam.micEnabled);
  const overlayVisible = isV380 && !state.ptzOverlayHidden.has(cam.id);
  const panelOpen = state.openControls.has(cam.id);
  const activeTab = state.activeTab.get(cam.id) || (isV380 ? 'light' : 'filters');
  const hw = state.hwStates.get(cam.id) || { light: '', ir: '' };

  const subtitle = isV380
    ? `ID: ${cam.deviceId}${cam.ip ? ` · ${cam.ip}` : ''} · ${cam.protocol.toUpperCase()}`
    : isWebcam
      ? `${cam.webcamLabel || 'Default System Camera'} · WEBCAM (${(cam.webcamResolution || '720p').toUpperCase()})`
      : `${cam.rtspUrl || cam.ip} · RTSP`;

  const filterButtonsHtml = COLOR_FILTERS.map(
    (f) => `<button class="chip-btn ${imgPref.filter === f.id ? 'active' : ''}" data-filter="${f.id}">${f.label}</button>`
  ).join('');

  const card = document.createElement('article');
  card.className = `cam-card ${state.selectedCameraId === cam.id ? 'selected' : ''} ${isMinimized ? 'minimized' : ''} ${isMaximized ? 'maximized' : ''} ${state.maximizedCamId && !isMaximized ? 'max-hidden' : ''}`;
  card.dataset.camId = cam.id;
  card.draggable = true;

  card.innerHTML = `
    <div class="cam-header" title="Drag header to reorder camera · Double-click to maximize/restore">
      <div class="cam-header-left">
        <span class="cam-drag-handle" data-role="drag-handle" title="Drag to reorder camera">⋮⋮</span>
        <div class="cam-title-wrap">
          <div class="cam-name">${escapeHtml(cam.name)}</div>
          <div class="cam-sub">${escapeHtml(subtitle)}</div>
        </div>
      </div>
      <div class="cam-header-right">
        <span class="header-sound-badge hidden" data-role="header-sound" title="Active sound detected on this camera">
          <span class="eq-bars" data-role="header-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
          <span>SOUND</span>
        </span>
        <div class="status-badge stopped" data-role="badge">
          <span class="status-dot"></span>
          <span data-role="badge-text">Idle</span>
        </div>
        <div class="win-btn-group">
          <button type="button" class="win-btn" data-action="toggle-minimize" title="Minimize camera window">─</button>
          <button type="button" class="win-btn ${isMaximized ? 'active' : ''}" data-action="toggle-maximize" title="${isMaximized ? 'Restore window size' : 'Maximize camera window'}">${isMaximized ? '❐' : '▢'}</button>
        </div>
      </div>
    </div>

    <div class="cam-stage">
      ${
        isMjpeg
          ? `<img class="cam-mjpeg" alt="${escapeHtml(cam.name)}" draggable="false" style="transform: scale(${zoom});" />`
          : `<video class="cam-video" autoplay muted playsinline draggable="false" style="transform: scale(${zoom});"></video>`
      }
      <canvas class="amp-canvas ${ampPref.enabled ? '' : 'hidden'}" data-role="amp-canvas"></canvas>
      <canvas class="motion-canvas" data-role="motion-canvas"></canvas>
      <div class="stage-alert-stack">
        <div class="motion-pill hidden" data-role="motion-pill">● MOTION</div>
        <div class="sound-pill hidden" data-role="sound-pill">
          <span class="eq-bars" data-role="stage-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
          <span>🔊 SOUND</span>
          <span data-role="sound-pill-lvl"></span>
        </div>
      </div>
      <div class="cam-toast" data-role="toast"></div>
      <div class="cam-overlay" data-role="overlay">
        <div class="overlay-msg" data-role="overlay-msg">Waiting for stream...</div>
        <div class="overlay-err hidden" data-role="overlay-err"></div>
      </div>
      <div class="cam-hud">
        <span class="hud-tag" data-role="hud-info">${isWebcam ? (cam.webcamResolution || '720p').toUpperCase() : (cam.quality || 'hd').toUpperCase()}</span>
        <span class="hud-tag" data-role="hud-mode">${isWebcam ? 'WEBCAM' : isMjpeg ? 'MJPEG' : 'fMP4'}</span>
        <span class="hud-tag hidden" data-role="hud-filter"></span>
        <span class="hud-tag hud-amp ${ampPref.enabled ? '' : 'hidden'}" data-role="hud-amp">${ampPref.mode === 'vibration' ? `🔬 VIB ${ampPref.strength}×` : ampPref.mode === 'warp' ? `🌊 WARP ${ampPref.strength}×` : `✨ PHASE ${ampPref.strength}×`} ${ampPref.quality === 'sd' ? 'SD' : 'HD'}</span>
        <span class="hud-tag hud-mic ${micOn ? '' : 'hidden'}" data-role="hud-mic">
          <span>🎙</span>
          <span class="eq-bars" data-role="hud-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
          <span>LIVE AUDIO</span>
        </span>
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
        ${!isWebcam ? `<button class="chip-btn" data-action="toggle-quality" title="Switch HD / SD">${(cam.quality || 'hd').toUpperCase()}</button>` : ''}
        ${!isWebcam ? `<button class="chip-btn" data-action="toggle-mode" title="Switch fMP4 / MJPEG">${isMjpeg ? 'MJPEG' : 'fMP4'}</button>` : ''}
        <button class="chip-btn" data-action="snapshot" title="Download Snapshot">Snap</button>
        ${hasMic ? `<button class="chip-btn ${micOn ? 'active-green' : ''}" data-action="toggle-mic" title="Enable / Disable Camera Microphone Audio">${micOn ? '🎙 Mic On' : '🔇 Mic'}</button>` : ''}
        <button class="chip-btn ${motPref.enabled ? 'active-amber' : ''}" data-action="toggle-motion" title="Enable / Disable Real-Time Motion Detection">${motPref.enabled ? '👁 Motion On' : '👁 Motion'}</button>
        <button class="chip-btn ${ampPref.enabled ? 'active-purple' : ''}" data-action="toggle-amp" title="Enable / Disable Motion Amplification">${ampPref.enabled ? `⚡ Amp ${ampPref.strength}×` : '⚡ Amplify'}</button>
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
          hasMic
            ? `
        <div class="section-card">
          <div class="section-card-head">
            <span>${isWebcam ? 'Webcam Microphone (Local Audio Monitor)' : 'Camera Microphone (Live 8 kHz Audio)'}</span>
            <div style="display:flex;gap:5px">
              <button class="chip-btn" data-action="solo-mic" title="Listen only to this camera (mutes all other cameras)">🎧 Solo Mic</button>
              <button class="chip-btn ${micOn ? 'active-green' : ''}" data-role="mic-toggle-btn" data-action="toggle-mic">${micOn ? 'Disable Camera Mic' : 'Enable Camera Mic'}</button>
            </div>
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
            <button class="chip-btn hidden" data-motion-opt="showBoxes">Motion Boxes</button>
            <button class="chip-btn ${motPref.showFlow ? 'active' : ''}" data-motion-opt="showFlow" title="Lucas-Kanade pixel-grid optical flow dots &amp; local direction arrows">Flow Grid</button>
            <button class="chip-btn hidden" data-motion-opt="showVector">Trail &amp; Arrow</button>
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

        <div class="section-card">
          <div class="section-card-head">
            <span>Motion Amplification</span>
            <div class="amp-head-actions">
              <div class="amp-res-toggle" role="group" aria-label="Amplification resolution" title="SD = Fast CPU (252p) · HD = Sharp Native Resolution (WebGL GPU)">
                <button type="button" class="amp-res-btn ${ampPref.quality === 'sd' ? 'active' : ''}" data-amp-quality="sd">SD</button>
                <button type="button" class="amp-res-btn ${ampPref.quality !== 'sd' ? 'active' : ''}" data-amp-quality="hd">HD</button>
              </div>
              <button class="chip-btn" data-action="reset-amp">Reset</button>
              <button class="chip-btn ${ampPref.enabled ? 'active-purple' : ''}" data-role="amp-toggle-btn" data-action="toggle-amp">${ampPref.enabled ? 'Disable Amplify' : 'Enable Amplify'}</button>
            </div>
          </div>
          <div class="ptz-row">
            <button class="chip-btn ${ampPref.mode === 'phase' ? 'active-purple' : ''}" data-amp-mode="phase" title="MIT Riesz Pyramid Phase-Based Magnification (Fourier shift theorem — shifts spatial phase only)">✨ Phase-Based (Riesz)</button>
            <button class="chip-btn ${ampPref.mode === 'warp' ? 'active-purple' : ''}" data-amp-mode="warp" title="Sub-pixel displacement field + bilinear pixel warp">🌊 Motion Warp</button>
            <button class="chip-btn ${ampPref.mode === 'vibration' ? 'active-purple' : ''}" data-amp-mode="vibration" title="Highlight micro-vibrations as a glowing displacement heat overlay">🔬 Vibration Map</button>
            <button class="chip-btn ${ampPref.vibDimBg !== false ? 'active' : ''} ${ampPref.mode === 'vibration' ? '' : 'hidden'}" data-action="toggle-vib-dim" title="Toggle dark dimmed background in Vibration Map mode">🌑 Dark Overlay</button>
          </div>
          <div class="sliders-grid">
            <div class="slider-item">
              <div class="slider-head">
                <span>Amplification Strength</span>
                <strong data-val="ampStrength">${ampPref.strength}×</strong>
              </div>
              <input type="range" min="1" max="50" step="1" value="${ampPref.strength}" data-slider="ampStrength" />
            </div>
            <div class="slider-item">
              <div class="slider-head">
                <span>Frequency Speed</span>
                <strong data-val="ampSpeed">${formatAmpSpeedLabel(ampPref.speed)}</strong>
              </div>
              <input type="range" min="10" max="95" step="5" value="${ampPref.speed}" data-slider="ampSpeed" />
            </div>
            <div class="slider-item">
              <div class="slider-head">
                <span>Noise Gate</span>
                <strong data-val="ampNoiseGate">${ampPref.noiseGate}</strong>
              </div>
              <input type="range" min="0" max="25" step="1" value="${ampPref.noiseGate}" data-slider="ampNoiseGate" />
            </div>
            <div class="slider-item">
              <div class="slider-head">
                <span>Spatial Smooth</span>
                <strong data-val="ampSmooth">${formatAmpSmoothLabel(ampPref.smooth)}</strong>
              </div>
              <input type="range" min="0" max="2" step="1" value="${ampPref.smooth}" data-slider="ampSmooth" />
            </div>
          </div>
          <div class="amp-calib-row">
            <span class="amp-calib-readout">Peak ΔX: <strong data-role="amp-disp">0.00 px · 0 µm</strong></span>
            <div class="amp-calib-inputs" title="ΔX_real = Δx_pixel · (p · D / f)">
              <label>p <input type="number" step="0.1" min="0.5" max="20" value="${ampPref.pitchUm}" data-amp-calib="pitchUm" /> µm</label>
              <label>D <input type="number" step="0.1" min="0.1" max="200" value="${ampPref.distanceM}" data-amp-calib="distanceM" /> m</label>
              <label>f <input type="number" step="0.1" min="1" max="100" value="${ampPref.focalMm}" data-amp-calib="focalMm" /> mm</label>
            </div>
          </div>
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

  if (isWebcam) {
    const videoEl = card.querySelector('.cam-video');
    const wp = new WebcamPlayer(
      cam,
      videoEl,
      (status) => {
        const cur = state.cameras.get(cam.id);
        if (cur) {
          cur.status = status;
          updateCardStatus(cur);
          updateSummary();
        }
      },
      (info) => updateCameraSoundUi(cam.id, info)
    );
    state.webcamPlayers.set(cam.id, wp);
    if (cam.autoStart !== false) {
      wp.start();
    }
  } else if (!isMjpeg) {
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
    const audioPlayer = new AlawAudioPlayer(cam.id, (info) => {
      updateCameraSoundUi(cam.id, info);
    });
    state.audioPlayers.set(cam.id, audioPlayer);
    if (micOn) audioPlayer.enable();
  }
  updateGlobalSoundBanner();

  const ampCanvas = card.querySelector('[data-role="amp-canvas"]');
  const amplifier = new MotionAmplifier(
    cam.id,
    () => card.querySelector('.cam-video, .cam-mjpeg'),
    ampCanvas,
    ampPref,
    {
      onMetrics: ({ peakSensorPx }) => {
        const el = card.querySelector('[data-role="amp-disp"]');
        if (el) el.textContent = formatPhysicalDisplacement(peakSensorPx, getAmpPref(cam.id));
      },
    }
  );
  state.motionAmplifiers.set(cam.id, amplifier);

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
  for (const el of card.querySelectorAll('.cam-video, .cam-mjpeg, .amp-canvas, .motion-canvas')) {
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
  state.selectedCameraId = cameraId && !state.minimizedCams.has(cameraId) ? cameraId : null;
  for (const el of els.grid.querySelectorAll('.cam-card')) {
    el.classList.toggle('selected', el.dataset.camId === state.selectedCameraId);
  }
  syncVerticalTabSelection();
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

  // Header drag-and-drop card reordering (guarded so dragging on .cam-stage still pans zoomed video!)
  let allowCardDrag = false;
  const header = card.querySelector('.cam-header');
  if (header) {
    header.addEventListener('pointerdown', (e) => {
      allowCardDrag = !e.target.closest('button, a, input, select');
    });
    header.addEventListener('pointerup', () => { allowCardDrag = false; });
    header.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, a, input')) return;
      setCameraMaximized(state.maximizedCamId === cameraId ? null : cameraId);
    });
  }

  card.addEventListener('dragstart', (e) => {
    if (!allowCardDrag) {
      e.preventDefault();
      return;
    }
    state.draggedCamId = cameraId;
    card.classList.add('dragging-card');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', cameraId);
  });

  card.addEventListener('dragover', (e) => {
    if (!state.draggedCamId || state.draggedCamId === cameraId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    card.classList.add('drag-over');
  });

  card.addEventListener('dragleave', (e) => {
    if (!card.contains(e.relatedTarget)) {
      card.classList.remove('drag-over');
    }
  });

  card.addEventListener('drop', (e) => {
    e.preventDefault();
    card.classList.remove('drag-over');
    const fromId = state.draggedCamId || e.dataTransfer.getData('text/plain');
    if (fromId && fromId !== cameraId) {
      reorderCamerasClient(fromId, cameraId);
    }
    state.draggedCamId = null;
    allowCardDrag = false;
  });

  card.addEventListener('dragend', () => {
    allowCardDrag = false;
    state.draggedCamId = null;
    card.classList.remove('dragging-card');
    for (const el of els.grid.querySelectorAll('.drag-over')) el.classList.remove('drag-over');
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

  // Live sliders (Exposure, Brightness, Saturation, Contrast, Volume, Motion Sensitivity, Amp & Calibration)
  card.addEventListener('input', (e) => {
    const calib = e.target.closest('[data-amp-calib]');
    if (calib) {
      const k = calib.dataset.ampCalib;
      const v = Number(calib.value);
      if (v > 0) setAmpPref(cameraId, { [k]: v });
      return;
    }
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
      const wp = state.webcamPlayers.get(cameraId);
      if (wp) wp.setVolume(val);
    } else if (key === 'sensitivity') {
      setMotionPref(cameraId, { sensitivity: val });
      if (label) label.textContent = `${val}%`;
    } else if (key === 'ampStrength') {
      setAmpPref(cameraId, { strength: val });
      if (label) label.textContent = `${val}×`;
    } else if (key === 'ampSpeed') {
      setAmpPref(cameraId, { speed: val });
      if (label) label.textContent = formatAmpSpeedLabel(val);
    } else if (key === 'ampNoiseGate') {
      setAmpPref(cameraId, { noiseGate: val });
      if (label) label.textContent = String(val);
    } else if (key === 'ampSmooth') {
      setAmpPref(cameraId, { smooth: val });
      if (label) label.textContent = formatAmpSmoothLabel(val);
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

    // Motion Amplification quality switch (SD CPU 252p vs HD WebGL Full-HD GPU)
    const ampQualityBtn = e.target.closest('[data-amp-quality]');
    if (ampQualityBtn) {
      const quality = normalizeAmpQuality(ampQualityBtn.dataset.ampQuality);
      setAmpPref(cameraId, { quality });
      showCardToast(cameraId, quality === 'hd' ? '✨ Amplify Quality: HD (WebGL GPU)' : '⚡ Amplify Quality: SD (Fast CPU)');
      return;
    }

    // Motion Amplification mode switch (Phase-Based Riesz / Motion Warp / Vibration Map)
    const ampModeBtn = e.target.closest('[data-amp-mode]');
    if (ampModeBtn) {
      const mode = normalizeAmpMode(ampModeBtn.dataset.ampMode);
      setAmpPref(cameraId, { mode, enabled: true });
      for (const b of card.querySelectorAll('[data-amp-mode]')) {
        b.classList.toggle('active-purple', b.dataset.ampMode === mode);
      }
      const dimBtn = card.querySelector('[data-action="toggle-vib-dim"]');
      if (dimBtn) dimBtn.classList.toggle('hidden', mode !== 'vibration');
      const lbl =
        mode === 'vibration'
          ? '🔬 Vibration Map Active'
          : mode === 'warp'
            ? '🌊 Motion Warp Active'
            : '✨ Phase-Based (Riesz) Active';
      showCardToast(cameraId, lbl);
      return;
    }

    // Motion sub-options (boxes / flow / vector / beep / autoSnapshot)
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

      if (action === 'toggle-minimize') {
        setCameraMinimized(cameraId, !state.minimizedCams.has(cameraId));
      } else if (action === 'toggle-maximize') {
        setCameraMaximized(state.maximizedCamId === cameraId ? null : cameraId);
      } else if (action === 'toggle-run') {
        if (cam.protocol === 'webcam') {
          const wp = state.webcamPlayers.get(cameraId);
          if (wp) {
            if (wp.running) wp.stop();
            else wp.start();
          }
        } else {
          const isStopped = !cam.status || cam.status.state === 'stopped' || cam.status.state === 'error';
          await api(`/api/cameras/${cameraId}/${isStopped ? 'start' : 'stop'}`, { method: 'POST' });
        }
      } else if (action === 'restart') {
        if (cam.protocol === 'webcam') {
          const wp = state.webcamPlayers.get(cameraId);
          if (wp) wp.start();
        } else {
          await api(`/api/cameras/${cameraId}/restart`, { method: 'POST' });
        }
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
        if (cam.protocol === 'webcam') {
          const vid = card.querySelector('.cam-video');
          if (vid && vid.videoWidth > 0) {
            const c = document.createElement('canvas');
            c.width = vid.videoWidth;
            c.height = vid.videoHeight;
            c.getContext('2d').drawImage(vid, 0, 0, c.width, c.height);
            const link = document.createElement('a');
            link.href = c.toDataURL('image/jpeg', 0.92);
            link.download = `${(cam.name || cameraId).replace(/[^a-z0-9_-]/gi, '_')}.jpg`;
            link.click();
            showCardToast(cameraId, 'Webcam snapshot saved');
          } else {
            showCardToast(cameraId, 'Webcam not ready yet');
          }
        } else {
          const link = document.createElement('a');
          link.href = `/api/cameras/${cameraId}/snapshot.jpg?t=${Date.now()}`;
          link.download = `${(cam.name || cameraId).replace(/[^a-z0-9_-]/gi, '_')}.jpg`;
          link.click();
          showCardToast(cameraId, 'Snapshot saved');
        }
      } else if (action === 'toggle-mic') {
        const nextEnabled = !cam.micEnabled;
        cam.micEnabled = nextEnabled;
        // Unlock AudioContext immediately inside click gesture
        syncMicAudioState(cameraId, nextEnabled);
        showCardToast(
          cameraId,
          nextEnabled
            ? cam.protocol === 'webcam'
              ? '🎙 Webcam Mic Monitoring Active'
              : '🎙 Camera Mic Enabled'
            : '🔇 Camera Mic Muted'
        );
        try {
          await api(`/api/cameras/${cameraId}/mic`, {
            method: 'POST',
            body: JSON.stringify({ enabled: nextEnabled }),
          });
        } catch (err) {
          showCardToast(cameraId, err.message);
        }
      } else if (action === 'solo-mic') {
        // Enable this camera's mic and mute every other mic-capable camera so user can isolate the sound source
        const ops = [];
        for (const other of state.cameras.values()) {
          if (!other.protocol || (!other.protocol.startsWith('v380') && other.protocol !== 'webcam')) continue;
          const want = other.id === cameraId;
          if (Boolean(other.micEnabled) !== want) {
            other.micEnabled = want;
            syncMicAudioState(other.id, want);
            ops.push(
              api(`/api/cameras/${other.id}/mic`, {
                method: 'POST',
                body: JSON.stringify({ enabled: want }),
              }).catch(() => {})
            );
          }
        }
        showCardToast(cameraId, `🎧 Solo Mic: ${cam.name}`);
        await Promise.all(ops);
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
      } else if (action === 'toggle-amp') {
        const cur = getAmpPref(cameraId);
        const nextEnabled = !cur.enabled;
        setAmpPref(cameraId, { enabled: nextEnabled });
        showCardToast(cameraId, nextEnabled ? `⚡ Motion Amplification ${cur.strength}× Active` : 'Motion Amplification Off');
      } else if (action === 'toggle-vib-dim') {
        const cur = getAmpPref(cameraId);
        const nextDim = cur.vibDimBg === false;
        setAmpPref(cameraId, { vibDimBg: nextDim });
        actionBtn.classList.toggle('active', nextDim);
        showCardToast(cameraId, nextDim ? '🌑 Vibration Dark Overlay: On' : '☀️ Vibration Dark Overlay: Off');
      } else if (action === 'reset-amp') {
        const cur = getAmpPref(cameraId);
        setAmpPref(cameraId, { ...DEFAULT_AMP_PREF, enabled: cur.enabled });
        const p = getAmpPref(cameraId);
        const setSliderVal = (sKey, v, txt) => {
          const inp = card.querySelector(`[data-slider="${sKey}"]`);
          const lbl = card.querySelector(`[data-val="${sKey}"]`);
          if (inp) inp.value = String(v);
          if (lbl) lbl.textContent = txt;
        };
        setSliderVal('ampStrength', p.strength, `${p.strength}×`);
        setSliderVal('ampSpeed', p.speed, formatAmpSpeedLabel(p.speed));
        setSliderVal('ampNoiseGate', p.noiseGate, String(p.noiseGate));
        setSliderVal('ampSmooth', p.smooth, formatAmpSmoothLabel(p.smooth));
        for (const ck of ['pitchUm', 'distanceM', 'focalMm']) {
          const inp = card.querySelector(`[data-amp-calib="${ck}"]`);
          if (inp) inp.value = String(p[ck]);
        }
        for (const b of card.querySelectorAll('[data-amp-mode]')) {
          b.classList.toggle('active-purple', b.dataset.ampMode === p.mode);
        }
        const dimBtn = card.querySelector('[data-action="toggle-vib-dim"]');
        if (dimBtn) {
          dimBtn.classList.toggle('active', p.vibDimBg !== false);
          dimBtn.classList.toggle('hidden', p.mode !== 'vibration');
        }
        showCardToast(cameraId, 'Motion Amplification reset');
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

  const badgeClass = cam.protocol === 'webcam' && st.state === 'streaming' ? 'webcam' : st.state || 'stopped';
  badge.className = `status-badge ${badgeClass}`;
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
  if (parts.length === 0) parts.push(cam.protocol === 'webcam' ? (cam.webcamResolution || '720p').toUpperCase() : (cam.quality || 'hd').toUpperCase());
  hudInfo.textContent = parts.join(' · ');

  if (runBtn) {
    runBtn.textContent = st.state === 'stopped' || st.state === 'error' ? 'Start' : 'Stop';
  }

  // Sync status dot in Vertical Tabs sidebar if enabled
  if (state.vtabsEnabled) {
    const vtab = els.vtabsList && els.vtabsList.querySelector(`[data-vtab-id="${cam.id}"]`);
    if (vtab) {
      const dot = vtab.querySelector('.vtab-dot');
      if (dot) dot.className = `vtab-dot ${badgeClass}`;
      const sub = vtab.querySelector('.vtab-sub');
      if (sub) {
        const protoTag = cam.protocol === 'webcam' ? 'WEBCAM' : cam.protocol === 'rtsp' ? 'RTSP' : cam.deviceId || 'V380';
        const isMin = state.minimizedCams.has(cam.id);
        const right = isMin ? 'Minimized' : isLive ? (st.width && st.height ? `${st.width}×${st.height}` : 'LIVE') : st.state || 'Idle';
        sub.textContent = `${protoTag} · ${right}`;
      }
    }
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

async function detectLocalWebcams(requestPermission = false, selectedDeviceId = '') {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
    els.webcamDetectMsg.textContent = 'Local webcam requires localhost or HTTPS in this browser.';
    return;
  }
  try {
    if (requestPermission && navigator.mediaDevices.getUserMedia) {
      els.webcamDetectMsg.textContent = 'Requesting camera permission...';
      const tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      for (const t of tmp.getTracks()) t.stop();
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === 'videoinput');
    const prevVal = selectedDeviceId || els.camWebcamDevice.value;
    els.camWebcamDevice.innerHTML = '<option value="">Default System Camera</option>';
    cams.forEach((d, idx) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Webcam #${idx + 1}`;
      els.camWebcamDevice.appendChild(opt);
    });
    if (prevVal && Array.from(els.camWebcamDevice.options).some((o) => o.value === prevVal)) {
      els.camWebcamDevice.value = prevVal;
    }
    els.webcamDetectMsg.textContent =
      cams.length > 0
        ? `Detected ${cams.length} local camera(s).${cams.some((c) => !c.label) ? ' Click Detect to reveal names.' : ''}`
        : 'No local webcams found — plug in a USB camera and click Detect.';
  } catch (err) {
    els.webcamDetectMsg.textContent = err && err.message ? err.message : 'Camera permission denied.';
  }
}

function updateProtocolFields() {
  const proto = els.camProtocol.value;
  const isRtsp = proto === 'rtsp';
  const isWebcam = proto === 'webcam';
  const isV380 = !isRtsp && !isWebcam;

  els.qrGroup.classList.toggle('hidden', !isV380);
  els.v380Fields.classList.toggle('hidden', !isV380);
  els.rtspFields.classList.toggle('hidden', !isRtsp);
  els.webcamFields.classList.toggle('hidden', !isWebcam);
  els.authFields.classList.toggle('hidden', isWebcam);
  els.streamOptionFields.classList.toggle('hidden', isWebcam);

  if (isWebcam) {
    detectLocalWebcams(false);
    return;
  }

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
    els.camWebcamRes.value = cam.webcamResolution || '720p';
    els.camUsername.value = cam.username || 'admin';
    els.camPassword.value = '';
    els.camPassword.placeholder = cam.hasPassword ? 'Leave blank to keep saved password' : 'Camera password';
    els.pwHint.textContent = cam.hasPassword ? '(leave blank to keep existing)' : '(stored encrypted locally)';
    els.camPort.value = cam.port || (cam.protocol === 'rtsp' ? 554 : 8800);
    els.camQuality.value = cam.quality || 'hd';
    els.camRenderMode.value = cam.renderMode || 'mse';
    updateProtocolFields();
    if (cam.protocol === 'webcam') {
      detectLocalWebcams(false, cam.webcamDeviceId || '');
    }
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
    els.camWebcamRes.value = '720p';
    els.camUsername.value = prefill?.username || 'admin';
    els.camPassword.value = '';
    els.camPassword.placeholder = 'Enter camera password';
    els.pwHint.textContent = '(stored encrypted locally)';
    els.camPort.value = prefill?.port || 8800;
    els.camQuality.value = 'hd';
    els.camRenderMode.value = 'mse';
    updateProtocolFields();
  }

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
  minimized: false,
  maximized: false,
  config: null,
  deviceId: '',
  dates: [],
  selectedDate: '',
  clips: [],
  favorites: [],
  favoritesTotalAll: 0,
  favoritesScope: 'camera', // 'camera' | 'all'
  hourly: [],
  selectedHour: null, // null = all hours, 0..23
  typeFilter: 'all', // 'all' | 'event' | 'cont' | 'favorites'
  statusFilter: 'all', // 'all' | 'unviewed' | 'viewed' | 'downloaded' | 'movement' | 'still'
  timeQuery: '',
  visibleLimit: 200,
  activeClipId: null,
  activeClipDeviceId: '',
  activeClipRef: null,
  playbackRate: 1,
  autoNext: true,
  playToken: 0,
  downloadJob: null,
  dismissedJobId: null,
  downloadsDir: '',
  singleDownloadingIds: new Set(),
  selectedClipIds: new Set(),
  analysisJob: null,
  dismissedAnalysisJobId: null,
  activeAnalysis: null,
  analyzeSensitivity: (() => {
    const raw = Number(localStorage.getItem(STORAGE_ANALYZE_SENS_KEY));
    return Number.isFinite(raw) && raw >= 10 && raw <= 100 ? Math.round(raw / 5) * 5 : 75;
  })(),
  analyzeMinSize: (() => {
    const raw = Number(localStorage.getItem(STORAGE_ANALYZE_MINSIZE_KEY));
    return Number.isFinite(raw) && raw >= 4 && raw <= 64 ? Math.round(raw / 2) * 2 : 10;
  })(),
  analyzeLocalOnly: localStorage.getItem(STORAGE_ANALYZE_LOCAL_ONLY_KEY) === '1',
  showAnalysisMarkers: localStorage.getItem(STORAGE_TARGET_LOCK_KEY) !== '0',
  zonesByDevice: loadJsonPref(STORAGE_CLOUD_ZONES_KEY), // { [deviceId]: { mode: 'include'|'exclude', boxes: [{x,y,w,h}] } }
  zoneEditMode: false,
  trackZoom: 1, // 1..24x CapCut-style timeline zoom
  trackDragging: false,
  trackScrubPendingTime: null,
  trackScrubRaf: null,
  trackRenderRaf: null,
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
  const prevDownloaded =
    cloudState.config && Array.isArray(cloudState.config.downloadedDevices)
      ? cloudState.config.downloadedDevices
      : [];
  cloudState.config = cfg
    ? {
        ...cfg,
        downloadedDevices: Array.isArray(cfg.downloadedDevices) ? cfg.downloadedDevices : prevDownloaded,
      }
    : cfg;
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
  const downloadedDevs =
    cloudState.config && Array.isArray(cloudState.config.downloadedDevices)
      ? cloudState.config.downloadedDevices
      : [];
  const dlMap = new Map(downloadedDevs.map((d) => [String(d.deviceId), d]));
  els.cloudDeviceSelect.innerHTML = '';

  const seen = new Set();
  for (const cam of v380Cams) {
    const devId = String(cam.deviceId).replace(/[^0-9]/g, '');
    if (!devId || seen.has(devId)) continue;
    seen.add(devId);
    const dlInfo = dlMap.get(devId);
    const opt = document.createElement('option');
    opt.value = devId;
    opt.textContent = dlInfo && dlInfo.clipCount > 0
      ? `${cam.name} (${devId}) · ${dlInfo.clipCount} saved`
      : `${cam.name} (${devId})`;
    els.cloudDeviceSelect.appendChild(opt);
  }

  for (const dl of downloadedDevs) {
    const devId = String(dl.deviceId || '').replace(/[^0-9]/g, '');
    if (!devId || seen.has(devId)) continue;
    seen.add(devId);
    const opt = document.createElement('option');
    opt.value = devId;
    opt.textContent = `Local Archive (${devId}) · ${dl.clipCount} saved`;
    els.cloudDeviceSelect.appendChild(opt);
  }

  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = 'Other Device ID...';
  els.cloudDeviceSelect.appendChild(customOpt);

  const firstId = seen.size > 0 ? Array.from(seen)[0] : '';
  const desired = String(preferredDeviceId || cloudState.deviceId || firstId).replace(/[^0-9]/g, '');
  if (desired && seen.has(desired)) {
    els.cloudDeviceSelect.value = desired;
    els.cloudDeviceCustom.classList.add('hidden');
    cloudState.deviceId = desired;
  } else if (desired) {
    els.cloudDeviceSelect.value = '__custom__';
    els.cloudDeviceCustom.value = desired;
    els.cloudDeviceCustom.classList.remove('hidden');
    cloudState.deviceId = desired;
  } else if (firstId) {
    els.cloudDeviceSelect.value = firstId;
    els.cloudDeviceCustom.classList.add('hidden');
    cloudState.deviceId = firstId;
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

function getClipDeviceId(clip) {
  return String((clip && clip.deviceId) || getActiveCloudDeviceId() || '').replace(/[^0-9]/g, '');
}

function getCameraDisplayName(deviceId) {
  const dev = String(deviceId || '').replace(/[^0-9]/g, '');
  for (const cam of state.cameras.values()) {
    if (String(cam.deviceId || '').replace(/[^0-9]/g, '') === dev) {
      return cam.name;
    }
  }
  return dev ? `Cam ${dev}` : 'Camera';
}

function findActiveCloudClip() {
  if (!cloudState.activeClipId) return null;
  const activeDev = cloudState.activeClipDeviceId || getActiveCloudDeviceId();
  const match = (c) =>
    c.id === cloudState.activeClipId &&
    (!activeDev || getClipDeviceId(c) === String(activeDev));
  return (
    cloudState.clips.find(match) ||
    cloudState.favorites.find(match) ||
    (cloudState.activeClipRef && cloudState.activeClipRef.id === cloudState.activeClipId ? cloudState.activeClipRef : null)
  );
}

function getFilteredCloudClips() {
  const isFavTab = cloudState.typeFilter === 'favorites';
  let list = isFavTab ? cloudState.favorites : cloudState.clips;
  if (!isFavTab && cloudState.selectedHour !== null) {
    list = list.filter((c) => c.hour === cloudState.selectedHour);
  }
  if (cloudState.typeFilter === 'event') {
    list = list.filter((c) => c.recType === 3);
  } else if (cloudState.typeFilter === 'cont') {
    list = list.filter((c) => c.recType !== 3);
  }
  if (cloudState.statusFilter === 'unviewed') {
    list = list.filter((c) => !c.viewed);
  } else if (cloudState.statusFilter === 'viewed') {
    list = list.filter((c) => Boolean(c.viewed));
  } else if (cloudState.statusFilter === 'downloaded') {
    list = list.filter((c) => Boolean(c.downloaded));
  } else if (cloudState.statusFilter === 'movement') {
    list = list.filter((c) => Boolean(c.analyzed && c.hasMovement));
  } else if (cloudState.statusFilter === 'still') {
    list = list.filter((c) => Boolean(c.analyzed && !c.hasMovement));
  }
  const q = cloudState.timeQuery.trim().toLowerCase();
  if (q) {
    list = list.filter((c) => {
      if (String(c.timeLabel || '').toLowerCase().includes(q)) return true;
      if (isFavTab && String(c.date || '').toLowerCase().includes(q)) return true;
      if (isFavTab && cloudState.favoritesScope === 'all' && getCameraDisplayName(c.deviceId).toLowerCase().includes(q)) return true;
      return false;
    });
  }
  return list;
}

function updateFavoritesTabUi() {
  const isFavTab = cloudState.typeFilter === 'favorites';
  const count = cloudState.favoritesScope === 'all'
    ? cloudState.favoritesTotalAll
    : cloudState.favorites.length;
  if (els.btnCloudTabFavorites) {
    els.btnCloudTabFavorites.textContent = count > 0 ? `★ Favorites (${count})` : '★ Favorites';
  }
  if (els.cloudFavScopeBar) {
    els.cloudFavScopeBar.classList.toggle('hidden', !isFavTab);
  }
  if (els.btnFavScopeCamera) {
    els.btnFavScopeCamera.classList.toggle('active', cloudState.favoritesScope === 'camera');
  }
  if (els.btnFavScopeAll) {
    els.btnFavScopeAll.classList.toggle('active', cloudState.favoritesScope === 'all');
    els.btnFavScopeAll.textContent =
      cloudState.favoritesTotalAll > 0 ? `All Cameras (${cloudState.favoritesTotalAll})` : 'All Cameras';
  }
  if (els.cloudFavBarLabel) {
    els.cloudFavBarLabel.textContent =
      cloudState.favoritesScope === 'all'
        ? `${cloudState.favorites.length} bookmarked clip(s) across all cameras`
        : `${cloudState.favorites.length} bookmarked clip(s) for this camera`;
  }
  if (els.cloudTimeSearch) {
    els.cloudTimeSearch.placeholder = isFavTab
      ? 'Filter favorites (date, time, camera...)'
      : 'Jump time (e.g. 19:30)';
  }
}

async function loadCloudFavorites() {
  const activeDev = getActiveCloudDeviceId();
  const qs =
    cloudState.favoritesScope === 'camera' && activeDev
      ? `?deviceId=${encodeURIComponent(activeDev)}`
      : '';
  try {
    const data = await api(`/api/cloud/favorites${qs}`);
    cloudState.favorites = Array.isArray(data.clips) ? data.clips : [];
    cloudState.favoritesTotalAll = Number(data.totalAllCameras) || cloudState.favorites.length;
    updateFavoritesTabUi();
    if (cloudState.typeFilter === 'favorites') {
      renderCloudClipList();
      updateCloudSelectionButtons();
    }
    syncCloudFavoriteToggleBtn();
  } catch {
    // ignore transient errors
  }
}

function formatCloudDateOptionLabel(dObj) {
  if (!dObj || !dObj.date) return '';
  const cnt = Number(dObj.downloadedCount) || 0;
  if (dObj.localOnly) {
    return `${dObj.date} (${cnt} saved · local)`;
  }
  return cnt > 0 ? `${dObj.date} (${cnt} saved)` : dObj.date;
}

function updateCloudSummaryText() {
  if (!cloudState.selectedDate) return;
  const total = cloudState.clips.length;
  const evtCount = cloudState.clips.filter((c) => c.recType === 3).length;
  const dlCount = cloudState.clips.filter((c) => c.downloaded).length;
  const viewedCount = cloudState.clips.filter((c) => c.viewed).length;
  const moveCount = cloudState.clips.filter((c) => c.analyzed && c.hasMovement).length;
  const dObj = cloudState.dates.find((d) => d.date === cloudState.selectedDate);
  const parts = [`${total} clips on ${cloudState.selectedDate}`, `${evtCount} motion`, `${dlCount} saved`, `${viewedCount} viewed`];
  if (moveCount > 0) parts.push(`${moveCount} with movement`);
  if (dObj && dObj.localOnly) parts.push('Local Archive');
  els.cloudSummary.textContent = parts.join(' · ');
}

function updateCloudDateSelectOptionCount(dateStr, delta = 0) {
  if (!dateStr || !els.cloudDateSelect) return;
  const dObj = cloudState.dates.find((d) => d.date === dateStr);
  if (dObj && delta !== 0) {
    dObj.downloadedCount = Math.max(0, (dObj.downloadedCount || 0) + delta);
  }
  for (const opt of els.cloudDateSelect.options) {
    if (opt.value === dateStr) {
      opt.textContent = dObj ? formatCloudDateOptionLabel(dObj) : dateStr;
    }
  }
}

function syncCloudViewedToggleBtn() {
  if (!els.btnCloudToggleViewed) return;
  const clip = findActiveCloudClip();
  if (!clip) {
    els.btnCloudToggleViewed.classList.add('hidden');
    return;
  }
  els.btnCloudToggleViewed.classList.remove('hidden');
  els.btnCloudToggleViewed.classList.toggle('active-green', Boolean(clip.viewed));
  els.btnCloudToggleViewed.textContent = clip.viewed ? '👁 Viewed' : '○ Mark Viewed';
  els.btnCloudToggleViewed.title = clip.viewed ? 'Click to mark as unviewed' : 'Click to mark as viewed';
}

function syncCloudFavoriteToggleBtn() {
  if (!els.btnCloudToggleFavorite) return;
  const clip = findActiveCloudClip();
  if (!clip) {
    els.btnCloudToggleFavorite.classList.add('hidden');
    return;
  }
  els.btnCloudToggleFavorite.classList.remove('hidden');
  els.btnCloudToggleFavorite.classList.toggle('active-amber', Boolean(clip.favorite));
  els.btnCloudToggleFavorite.textContent = clip.favorite ? '★ Favorited' : '☆ Favorite';
  els.btnCloudToggleFavorite.title = clip.favorite
    ? 'Remove from Favorites'
    : 'Bookmark / Favorite this clip for quick playback';
}

async function setCloudClipFavorite(clip, favorite) {
  if (!clip) return;
  const deviceId = getClipDeviceId(clip);
  if (!deviceId) return;
  const nextFav = Boolean(favorite);

  // Optimistic update in both day clips & favorites list
  const dayClip = cloudState.clips.find((c) => c.id === clip.id && getClipDeviceId(c) === deviceId);
  if (dayClip) dayClip.favorite = nextFav;
  clip.favorite = nextFav;
  if (cloudState.activeClipRef && cloudState.activeClipRef.id === clip.id && cloudState.activeClipDeviceId === deviceId) {
    cloudState.activeClipRef.favorite = nextFav;
  }

  const favIdx = cloudState.favorites.findIndex((c) => c.id === clip.id && getClipDeviceId(c) === deviceId);
  if (nextFav) {
    if (favIdx === -1) {
      if (cloudState.favoritesScope === 'all' || deviceId === getActiveCloudDeviceId()) {
        cloudState.favorites.unshift({ ...clip, deviceId, favorite: true, favoritedAt: Date.now() });
      }
      cloudState.favoritesTotalAll += 1;
    } else {
      cloudState.favorites[favIdx].favorite = true;
    }
  } else {
    if (favIdx !== -1) {
      cloudState.favorites.splice(favIdx, 1);
      cloudState.favoritesTotalAll = Math.max(0, cloudState.favoritesTotalAll - 1);
    }
  }

  updateFavoritesTabUi();
  syncCloudFavoriteToggleBtn();
  if (cloudState.typeFilter === 'favorites') {
    renderCloudClipList();
  } else {
    const row = els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${clip.id}"][data-device-id="${deviceId}"]`)
      || els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${clip.id}"]`);
    if (row) renderClipRowBadges(row, dayClip || clip);
  }

  try {
    await api(`/api/cloud/${encodeURIComponent(deviceId)}/clips/${clip.id}/favorite`, {
      method: 'POST',
      body: JSON.stringify({
        favorite: nextFav,
        clip: {
          date: clip.date || cloudState.selectedDate || '',
          timeLabel: clip.timeLabel || '',
          hour: clip.hour,
          recTime: clip.recTime || 0,
          durationSec: clip.durationSec || 0,
          recType: clip.recType || 1,
          recTypeLabel: clip.recTypeLabel || '',
          sizeBytes: clip.sizeBytes || 0,
          sizeLabel: clip.sizeLabel || '',
          channel: clip.channel || 0,
        },
      }),
    });
    await loadCloudFavorites();
  } catch (err) {
    setCloudError(err.message);
  }
}

function renderClipRowBadges(row, clip) {
  const activeSet = new Set(
    cloudState.downloadJob &&
    (cloudState.downloadJob.status === 'downloading' || cloudState.downloadJob.status === 'scanning') &&
    String(cloudState.downloadJob.deviceId) === String(getActiveCloudDeviceId())
      ? cloudState.downloadJob.activeClipIds || []
      : []
  );
  const activeAnSet = new Set(
    cloudState.analysisJob &&
    (cloudState.analysisJob.status === 'analyzing' || cloudState.analysisJob.status === 'scanning') &&
    String(cloudState.analysisJob.deviceId) === String(getActiveCloudDeviceId())
      ? cloudState.analysisJob.activeClipIds || []
      : []
  );
  const isDownloading = activeSet.has(clip.id) || cloudState.singleDownloadingIds.has(clip.id);
  const isAnalyzing = activeAnSet.has(clip.id);
  row.classList.toggle('is-viewed', Boolean(clip.viewed));
  row.classList.toggle('is-downloaded', Boolean(clip.downloaded));
  row.classList.toggle('is-downloading', isDownloading);
  row.classList.toggle('is-analyzing', isAnalyzing);
  row.classList.toggle('is-favorite', Boolean(clip.favorite));
  row.classList.toggle('has-movement', Boolean(clip.analyzed && clip.hasMovement));

  const badgesEl = row.querySelector('[data-clip-badges]');
  if (badgesEl) {
    const parts = [];
    if (isAnalyzing) {
      parts.push('<span class="cloud-badge analyzing" title="Scanning video for actual movement...">🔍 Scan</span>');
    } else if (clip.analyzed) {
      if (clip.hasMovement) {
        const segTxt = clip.movementCount > 1 ? ` (${clip.movementCount})` : '';
        if (clip.slowMovement) {
          parts.push(`<span class="cloud-badge slow-move" title="Slow/orb-like movement detected (${clip.movementCount} segment(s), peak ${clip.maxScore})">✦ Slow Move${segTxt}</span>`);
        } else {
          parts.push(`<span class="cloud-badge movement" title="Actual movement detected (${clip.movementCount} segment(s), peak ${clip.maxScore})">✦ Movement${segTxt}</span>`);
        }
      } else {
        parts.push('<span class="cloud-badge still" title="Analyzed — no movement detected">— Still</span>');
      }
    }
    if (isDownloading) {
      parts.push('<span class="cloud-badge downloading" title="Downloading now...">⏳ DL</span>');
    } else if (clip.downloaded) {
      parts.push('<span class="cloud-badge saved" title="Saved locally on disk — instant offline playback">✓ Saved</span>');
    }
    if (clip.viewed) {
      parts.push('<span class="cloud-badge viewed" title="Already viewed">👁 Viewed</span>');
    }
    badgesEl.innerHTML = parts.join('');
  }

  const favBtn = row.querySelector('[data-clip-fav]');
  if (favBtn) {
    favBtn.classList.toggle('is-fav', Boolean(clip.favorite));
    favBtn.textContent = clip.favorite ? '★' : '☆';
    favBtn.title = clip.favorite ? 'Remove from Favorites' : 'Bookmark / Add to Favorites';
  }

  const dlBtn = row.querySelector('[data-clip-dl]');
  if (dlBtn) {
    dlBtn.disabled = isDownloading;
    dlBtn.classList.toggle('saved', Boolean(clip.downloaded) && !isDownloading);
    dlBtn.textContent = isDownloading ? '⏳' : '⬇';
    dlBtn.title = isDownloading
      ? 'Downloading MP4...'
      : clip.downloaded
        ? 'Already saved locally — click to download MP4 copy to browser'
        : 'Download MP4 (saves locally and downloads file)';
  }
}

async function downloadSingleCloudClip(clip) {
  const deviceId = getClipDeviceId(clip);
  if (!deviceId || !clip) return;
  if (cloudState.singleDownloadingIds.has(clip.id)) return;

  cloudState.singleDownloadingIds.add(clip.id);
  const row = els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${clip.id}"][data-device-id="${deviceId}"]`)
    || els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${clip.id}"]`);
  if (row) renderClipRowBadges(row, clip);
  setCloudError('');

  const label = `${clip.date}_${clip.timeLabel.replace(/:/g, '')}`;
  const downloadUrl =
    `/api/cloud/${encodeURIComponent(deviceId)}/clips/${clip.id}/video.mp4` +
    `?recTime=${clip.recTime}&channel=${clip.channel || 0}&download=1` +
    `&label=${encodeURIComponent(label)}&date=${encodeURIComponent(clip.date || '')}` +
    `&time=${encodeURIComponent(clip.timeLabel || '')}&recType=${clip.recType || 1}`;

  try {
    const res = await fetch(downloadUrl);
    if (!res.ok) {
      let msg = `Download failed (${res.status})`;
      try {
        const j = await res.json();
        if (j && j.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `V380_${deviceId}_${label}.mp4`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);

    const wasDownloaded = Boolean(clip.downloaded);
    clip.downloaded = true;
    if (!wasDownloaded && clip.date) {
      updateCloudDateSelectOptionCount(clip.date, 1);
    }
    updateCloudSummaryText();
  } catch (err) {
    setCloudError(err.message);
  } finally {
    cloudState.singleDownloadingIds.delete(clip.id);
    const curRow = els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${clip.id}"]`);
    if (curRow) renderClipRowBadges(curRow, clip);
  }
}

async function setCloudClipViewed(deviceId, clipId, viewed = true) {
  const dev = String(deviceId || '').replace(/[^0-9]/g, '');
  const clip = cloudState.clips.find((c) => c.id === clipId && getClipDeviceId(c) === dev);
  const favClip = cloudState.favorites.find((c) => c.id === clipId && getClipDeviceId(c) === dev);
  if (clip) clip.viewed = Boolean(viewed);
  if (favClip) favClip.viewed = Boolean(viewed);
  if (cloudState.activeClipRef && cloudState.activeClipRef.id === clipId && cloudState.activeClipDeviceId === dev) {
    cloudState.activeClipRef.viewed = Boolean(viewed);
  }
  const target = (cloudState.typeFilter === 'favorites' ? favClip : clip) || clip || favClip;
  if (target) {
    const row = els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${clipId}"][data-device-id="${dev}"]`)
      || els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${clipId}"]`);
    if (row) renderClipRowBadges(row, target);
    updateCloudSummaryText();
    syncCloudViewedToggleBtn();
  }
  try {
    await api(`/api/cloud/${encodeURIComponent(dev)}/clips/${clipId}/viewed`, {
      method: 'POST',
      body: JSON.stringify({ viewed: Boolean(viewed) }),
    });
  } catch {
    // ignore transient errors
  }
}

function handleCloudClipStateUpdate(msg) {
  const msgDev = String(msg.deviceId || '').replace(/[^0-9]/g, '');
  const cid = Number(msg.clipId);
  const activeDev = getActiveCloudDeviceId();

  const dayClip = msgDev === activeDev ? cloudState.clips.find((c) => c.id === cid) : null;
  const favClip = cloudState.favorites.find((c) => c.id === cid && getClipDeviceId(c) === msgDev);
  const wasDownloaded = dayClip ? Boolean(dayClip.downloaded) : favClip ? Boolean(favClip.downloaded) : false;

  for (const target of [dayClip, favClip]) {
    if (!target) continue;
    if (msg.downloaded !== undefined) target.downloaded = Boolean(msg.downloaded);
    if (msg.viewed !== undefined) target.viewed = Boolean(msg.viewed);
    if (msg.favorite !== undefined) target.favorite = Boolean(msg.favorite);
  }
  if (cloudState.activeClipRef && cloudState.activeClipRef.id === cid && cloudState.activeClipDeviceId === msgDev) {
    if (msg.downloaded !== undefined) cloudState.activeClipRef.downloaded = Boolean(msg.downloaded);
    if (msg.viewed !== undefined) cloudState.activeClipRef.viewed = Boolean(msg.viewed);
    if (msg.favorite !== undefined) cloudState.activeClipRef.favorite = Boolean(msg.favorite);
  }

  const visibleTarget = cloudState.typeFilter === 'favorites' ? favClip : dayClip;
  if (visibleTarget) {
    const row = els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${cid}"][data-device-id="${msgDev}"]`)
      || els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${cid}"]`);
    if (row) renderClipRowBadges(row, visibleTarget);
  }
  updateCloudSummaryText();
  syncCloudViewedToggleBtn();
  syncCloudFavoriteToggleBtn();

  if (msg.favorite !== undefined) {
    loadCloudFavorites();
  }
  if (msg.downloaded && !wasDownloaded && msg.date && msgDev === activeDev) {
    updateCloudDateSelectOptionCount(msg.date, 1);
  }
}

function updateCloudDownloadButtons() {
  const running = Boolean(
    cloudState.downloadJob &&
    (cloudState.downloadJob.status === 'scanning' || cloudState.downloadJob.status === 'downloading')
  );
  const configured = Boolean(cloudState.config && cloudState.config.configured);
  if (els.btnCloudDownloadDay) {
    els.btnCloudDownloadDay.disabled = running || !configured || !cloudState.selectedDate;
  }
  if (els.btnCloudDownloadAll) {
    els.btnCloudDownloadAll.disabled = running || !configured || !getActiveCloudDeviceId() || cloudState.dates.length === 0;
  }
}

function handleCloudDownloadStatus(job) {
  cloudState.downloadJob = job || { status: 'idle' };
  updateCloudDownloadButtons();

  // Refresh active-downloading spinners on visible rows without wiping scroll position
  const visiblePool = cloudState.typeFilter === 'favorites' ? cloudState.favorites : cloudState.clips;
  for (const row of els.cloudClipList.querySelectorAll('.cloud-clip-row')) {
    const cid = Number(row.dataset.clipId);
    const dev = row.dataset.deviceId || getActiveCloudDeviceId();
    const clip = visiblePool.find((c) => c.id === cid && (!dev || getClipDeviceId(c) === dev));
    if (clip) renderClipRowBadges(row, clip);
  }

  if (!els.cloudDlBanner) return;
  if (!job || job.status === 'idle' || (job.id && job.id === cloudState.dismissedJobId && job.status !== 'scanning' && job.status !== 'downloading')) {
    els.cloudDlBanner.classList.add('hidden');
    return;
  }

  const running = job.status === 'scanning' || job.status === 'downloading';
  const processed = (job.completedClips || 0) + (job.skippedClips || 0) + (job.failedClips || 0);
  const total = job.totalClips || 0;
  const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : job.status === 'completed' ? 100 : 0;

  els.cloudDlBanner.classList.remove('hidden', 'done', 'error');
  if (job.status === 'completed') els.cloudDlBanner.classList.add('done');
  else if (job.status === 'error') els.cloudDlBanner.classList.add('error');

  const scopeLabel = job.scope === 'all'
    ? `All Dates (${job.completedDates || 0}/${job.totalDates || 0} days)`
    : `Day ${job.targetDate || job.currentDate || ''}`;

  if (job.status === 'scanning') {
    els.cloudDlTitle.textContent = `Scanning cloud clips for ${scopeLabel}... (${total} found so far)`;
  } else if (job.status === 'downloading') {
    els.cloudDlTitle.textContent = job.cancelling
      ? `Stopping download (${processed} / ${total})...`
      : `⬇ Downloading ${scopeLabel}: ${processed} / ${total} (${pct}%)`;
  } else if (job.status === 'completed') {
    els.cloudDlTitle.textContent = `✓ Download Complete (${scopeLabel}): ${job.completedClips || 0} saved, ${job.skippedClips || 0} already downloaded${job.failedClips ? `, ${job.failedClips} failed` : ''}`;
  } else if (job.status === 'cancelled') {
    els.cloudDlTitle.textContent = `⏹ Download Stopped (${scopeLabel}): ${job.completedClips || 0} saved, ${job.skippedClips || 0} skipped (${total - processed} remaining — click Download again to resume)`;
  } else if (job.status === 'error') {
    els.cloudDlTitle.textContent = `Download Error: ${job.lastError || 'Unknown error'}`;
  }

  const subParts = [];
  if (job.currentDate && running) subParts.push(`Current: ${job.currentDate}`);
  if (job.completedClips || job.skippedClips || job.failedClips) {
    subParts.push(`${job.completedClips || 0} new · ${job.skippedClips || 0} skipped · ${job.failedClips || 0} failed`);
  }
  if (job.saveDir) subParts.push(`Folder: ${job.saveDir}`);
  els.cloudDlSub.textContent = subParts.join(' · ');
  els.cloudDlFill.style.width = `${pct}%`;

  els.btnCloudDlCancel.classList.toggle('hidden', !running);
  els.btnCloudDlCancel.disabled = Boolean(job.cancelling);
  els.btnCloudDlDismiss.classList.toggle('hidden', running);

  if (cloudState.minimized && els.cloudMiniTitle && running) {
    els.cloudMiniTitle.textContent = `⬇ Cloud DL ${processed}/${total || '?'} (${pct}%)`;
  }
}

async function startBulkCloudDownload(scope) {
  const deviceId = getActiveCloudDeviceId();
  if (!deviceId) return;
  if (scope === 'day' && !cloudState.selectedDate) return;

  if (scope === 'all') {
    const dayCount = cloudState.dates.length;
    const ok = confirm(
      `Download ALL cloud recordings across ${dayCount} available date(s) for Camera ${deviceId}?\n\nFiles will be saved under data/cloud_downloads/${deviceId}/ and any already-downloaded clips will be skipped automatically.`
    );
    if (!ok) return;
  }

  setCloudError('');
  cloudState.dismissedJobId = null;
  try {
    const { job } = await api(`/api/cloud/${encodeURIComponent(deviceId)}/download-all`, {
      method: 'POST',
      body: JSON.stringify({
        scope,
        date: scope === 'day' ? cloudState.selectedDate : '',
      }),
    });
    handleCloudDownloadStatus(job);
  } catch (err) {
    setCloudError(err.message);
  }
}

// --- Analyze Video (Slow-Movement & Orb Detection) + On-Video Target Markers + CapCut Zoomable Seekbar ---

function updateCloudSelectionButtons() {
  const count = cloudState.selectedClipIds.size;
  const running = Boolean(
    cloudState.analysisJob &&
    (cloudState.analysisJob.status === 'scanning' || cloudState.analysisJob.status === 'analyzing')
  );
  const configured = Boolean(cloudState.config && cloudState.config.configured);
  const hasLocalDayClips = cloudState.clips.some((c) => c.downloaded) || cloudState.favorites.some((c) => c.downloaded);
  const hasAnyLocalDates = cloudState.dates.some((d) => (d.downloadedCount || 0) > 0) || cloudState.favorites.some((c) => c.downloaded);
  if (els.btnCloudAnalyzeSelected) {
    const hasTarget = count > 0 || Boolean(cloudState.activeClipId);
    els.btnCloudAnalyzeSelected.textContent = count > 0 ? `Analyze Selected (${count})` : 'Analyze Current';
    els.btnCloudAnalyzeSelected.disabled = running || (!configured && !hasLocalDayClips) || !hasTarget;
  }
  if (els.btnCloudAnalyzeDay) {
    els.btnCloudAnalyzeDay.disabled = running || (!configured && !hasLocalDayClips) || !cloudState.selectedDate;
  }
  if (els.btnCloudAnalyzeAll) {
    els.btnCloudAnalyzeAll.disabled = running || (!configured && !hasAnyLocalDates) || !getActiveCloudDeviceId() || cloudState.dates.length === 0;
  }
  if (els.btnCloudClearSelection) {
    els.btnCloudClearSelection.classList.toggle('hidden', count === 0);
  }
}

function handleCloudClipAnalysisUpdate(msg) {
  const msgDev = String(msg.deviceId || '').replace(/[^0-9]/g, '');
  const activeDev = getActiveCloudDeviceId();
  const cid = Number(msg.clipId);
  const dayClip = msgDev === activeDev ? cloudState.clips.find((c) => c.id === cid) : null;
  const favClip = cloudState.favorites.find((c) => c.id === cid && getClipDeviceId(c) === msgDev);
  for (const clip of [dayClip, favClip]) {
    if (!clip) continue;
    clip.analyzed = true;
    clip.hasMovement = Boolean(msg.hasMovement);
    clip.slowMovement = Boolean(msg.slowMovement);
    clip.movementCount = Number(msg.movementCount) || 0;
    clip.maxScore = Number(msg.maxScore) || 0;
  }
  const visibleTarget = cloudState.typeFilter === 'favorites' ? favClip : dayClip;
  if (visibleTarget) {
    const row = els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${cid}"][data-device-id="${msgDev}"]`)
      || els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${cid}"]`);
    if (row) renderClipRowBadges(row, visibleTarget);
    updateCloudSummaryText();
  }
  const playingDev = cloudState.activeClipDeviceId || activeDev;
  if (cloudState.activeClipId === cid && playingDev === msgDev && msg.analysis) {
    cloudState.activeAnalysis = msg.analysis;
    renderSmartTrackMarkers();
    refreshActiveClipRowPanel();
  }
}

function handleCloudAnalysisStatus(job) {
  cloudState.analysisJob = job || { status: 'idle' };
  updateCloudSelectionButtons();

  const visiblePool = cloudState.typeFilter === 'favorites' ? cloudState.favorites : cloudState.clips;
  for (const row of els.cloudClipList.querySelectorAll('.cloud-clip-row')) {
    const cid = Number(row.dataset.clipId);
    const dev = row.dataset.deviceId || getActiveCloudDeviceId();
    const clip = visiblePool.find((c) => c.id === cid && (!dev || getClipDeviceId(c) === dev));
    if (clip) renderClipRowBadges(row, clip);
  }

  if (!els.cloudAnBanner) return;
  if (!job || job.status === 'idle' || (job.id && job.id === cloudState.dismissedAnalysisJobId && job.status !== 'scanning' && job.status !== 'analyzing')) {
    els.cloudAnBanner.classList.add('hidden');
    return;
  }

  const running = job.status === 'scanning' || job.status === 'analyzing';
  const processed = (job.analyzedClips || 0) + (job.skippedClips || 0) + (job.failedClips || 0);
  const total = job.totalClips || 0;
  const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : job.status === 'completed' ? 100 : 0;

  els.cloudAnBanner.classList.remove('hidden', 'done', 'error');
  if (job.status === 'completed') els.cloudAnBanner.classList.add('done');
  else if (job.status === 'error') els.cloudAnBanner.classList.add('error');

  const scopeLabel =
    job.scope === 'all'
      ? `All Dates (${job.totalDates || 0} days)`
      : job.scope === 'selected'
        ? `Selected (${total} clip${total === 1 ? '' : 's'})`
        : `Day ${job.targetDate || job.currentDate || ''}`;

  const sensLabel =
    typeof job.sensitivity === 'number'
      ? `${job.sensitivity}%`
      : formatAnalyzeSensitivityLabel(job.sensitivity || cloudState.analyzeSensitivity);

  if (job.status === 'scanning') {
    els.cloudAnTitle.textContent = `🔍 Preparing video list for ${scopeLabel}... (${total} clips)`;
  } else if (job.status === 'analyzing') {
    els.cloudAnTitle.textContent = job.cancelling
      ? `Stopping analysis (${processed} / ${total})...`
      : `🔍 Analyzing ${scopeLabel} (${sensLabel}): ${processed} / ${total} (${pct}%) · ${job.movementFoundClips || 0} with movement`;
  } else if (job.status === 'completed') {
    els.cloudAnTitle.textContent = `✓ Analysis Complete (${scopeLabel}): ${job.movementFoundClips || 0} clip(s) with movement · ${job.analyzedClips || 0} scanned, ${job.skippedClips || 0} cached`;
  } else if (job.status === 'cancelled') {
    els.cloudAnTitle.textContent = `⏹ Analysis Stopped (${scopeLabel}): ${processed} / ${total} checked · ${job.movementFoundClips || 0} with movement`;
  } else if (job.status === 'error') {
    els.cloudAnTitle.textContent = `Analysis Error: ${job.lastError || 'Unknown error'}`;
  }

  const subParts = [];
  if (job.currentDate && running) subParts.push(`Date: ${job.currentDate}`);
  if (job.localClips || job.cloudClips || job.localOnly) {
    subParts.push(`💾 ${job.localClips || 0} local · ☁️ ${job.cloudClips || 0} cloud`);
  }
  if (job.skippedNotDownloaded) subParts.push(`${job.skippedNotDownloaded} skipped (not downloaded)`);
  if (job.workers && running) subParts.push(`⚡ ${job.workers} workers`);
  subParts.push(`Sensitivity: ${sensLabel}`);
  if (job.minSize) subParts.push(`Min Size: ${job.minSize}×${job.minSize} px`);
  if (job.failedClips) subParts.push(`${job.failedClips} failed`);
  if (job.lastError && job.status !== 'error') subParts.push(job.lastError);
  els.cloudAnSub.textContent = subParts.join(' · ');
  els.cloudAnFill.style.width = `${pct}%`;

  els.btnCloudAnCancel.classList.toggle('hidden', !running);
  els.btnCloudAnCancel.disabled = Boolean(job.cancelling);
  els.btnCloudAnDismiss.classList.toggle('hidden', running);
}

function getCloudZoneConfig(deviceId = getActiveCloudDeviceId()) {
  const key = String(deviceId || 'default');
  const saved = cloudState.zonesByDevice && cloudState.zonesByDevice[key];
  if (!saved || typeof saved !== 'object') {
    return { mode: 'include', boxes: [] };
  }
  return {
    mode: saved.mode === 'exclude' ? 'exclude' : 'include',
    boxes: Array.isArray(saved.boxes) ? saved.boxes : [],
  };
}

function saveCloudZoneConfig(cfg, deviceId = getActiveCloudDeviceId()) {
  const key = String(deviceId || 'default');
  if (!cloudState.zonesByDevice || typeof cloudState.zonesByDevice !== 'object') {
    cloudState.zonesByDevice = {};
  }
  cloudState.zonesByDevice[key] = {
    mode: cfg.mode === 'exclude' ? 'exclude' : 'include',
    boxes: (cfg.boxes || []).map((b) => ({
      x: +Math.max(0, Math.min(1, b.x)).toFixed(4),
      y: +Math.max(0, Math.min(1, b.y)).toFixed(4),
      w: +Math.max(0.02, Math.min(1, b.w)).toFixed(4),
      h: +Math.max(0.02, Math.min(1, b.h)).toFixed(4),
    })),
  };
  saveJsonPref(STORAGE_CLOUD_ZONES_KEY, cloudState.zonesByDevice);
  renderCloudZonesUi();
}

function syncTargetLockToggleUi() {
  const on = Boolean(cloudState.showAnalysisMarkers);
  if (els.btnCloudTargetLock) {
    els.btnCloudTargetLock.classList.toggle('active-purple', on);
    els.btnCloudTargetLock.classList.toggle('active', on);
    els.btnCloudTargetLock.textContent = on ? '🎯 Target Lock: On' : '🎯 Target Lock: Off';
  }
  if (els.btnCloudAnalysisOverlay) {
    els.btnCloudAnalysisOverlay.classList.toggle('active-purple', on);
    els.btnCloudAnalysisOverlay.classList.toggle('active', on);
    els.btnCloudAnalysisOverlay.textContent = on ? '🎯 Target Lock' : '🎯 Lock Off';
  }
  drawCloudAnalysisOverlay();
}

function toggleTargetLockOverlay() {
  cloudState.showAnalysisMarkers = !cloudState.showAnalysisMarkers;
  try {
    localStorage.setItem(STORAGE_TARGET_LOCK_KEY, cloudState.showAnalysisMarkers ? '1' : '0');
  } catch {}
  syncTargetLockToggleUi();
}

function renderCloudZonesUi(previewBox = null) {
  const cfg = getCloudZoneConfig();
  const count = cfg.boxes.length;
  const isExclude = cfg.mode === 'exclude';

  if (els.btnCloudEditZones) {
    els.btnCloudEditZones.classList.toggle('active', cloudState.zoneEditMode || count > 0);
    els.btnCloudEditZones.textContent = cloudState.zoneEditMode
      ? `✓ Done Editing (${count})`
      : count > 0
        ? `📐 ${isExclude ? 'Exclude' : 'Hit Boxes'} (${count})`
        : '📐 Hit Boxes';
  }

  if (els.cloudZoneBar) {
    els.cloudZoneBar.classList.toggle('hidden', !cloudState.zoneEditMode);
  }
  for (const b of document.querySelectorAll('[data-zone-mode]')) {
    b.classList.toggle('active', b.dataset.zoneMode === cfg.mode);
  }
  if (els.cloudZoneHint) {
    els.cloudZoneHint.textContent = `Drag on video to draw ${isExclude ? 'an ignore mask' : 'a hit box'} · Drag to move · Corner to resize · × to remove`;
  }

  const ov = els.cloudZoneOverlay;
  if (!ov) return;
  ov.classList.toggle('editing', cloudState.zoneEditMode);
  ov.innerHTML = '';

  // Hide hit box overlays whenever not in Hit Box edit mode
  if (!cloudState.zoneEditMode) return;

  cfg.boxes.forEach((box, idx) => {
    const el = document.createElement('div');
    el.className = `cloud-zone-box ${isExclude ? 'exclude' : ''}`;
    el.dataset.zoneIdx = String(idx);
    el.style.left = `${box.x * 100}%`;
    el.style.top = `${box.y * 100}%`;
    el.style.width = `${box.w * 100}%`;
    el.style.height = `${box.h * 100}%`;
    el.innerHTML = `
      <span class="cloud-zone-label">${isExclude ? 'Ignore' : 'Zone'} ${idx + 1}</span>
      <button type="button" class="cloud-zone-del" data-zone-del="${idx}" title="Remove box">&times;</button>
      <span class="cloud-zone-resize" data-zone-resize="${idx}" title="Drag to resize"></span>
    `;
    ov.appendChild(el);
  });

  if (previewBox) {
    const el = document.createElement('div');
    el.className = `cloud-zone-box preview ${isExclude ? 'exclude' : ''}`;
    el.style.left = `${previewBox.x * 100}%`;
    el.style.top = `${previewBox.y * 100}%`;
    el.style.width = `${previewBox.w * 100}%`;
    el.style.height = `${previewBox.h * 100}%`;
    ov.appendChild(el);
  }
}

function formatAnalyzeSensitivityLabel(val) {
  const n = Math.max(10, Math.min(100, Number(val) || 75));
  const tier = n <= 35 ? 'Strict' : n <= 65 ? 'High' : 'Ultra';
  return `${n}% (${tier})`;
}

function syncAnalyzeSensitivityUi() {
  const n = Math.max(10, Math.min(100, Number(cloudState.analyzeSensitivity) || 75));
  cloudState.analyzeSensitivity = n;
  if (els.cloudAnalyzeSens) els.cloudAnalyzeSens.value = String(n);
  if (els.cloudAnalyzeSensVal) els.cloudAnalyzeSensVal.textContent = formatAnalyzeSensitivityLabel(n);

  const sz = Math.max(4, Math.min(64, Math.round((Number(cloudState.analyzeMinSize) || 10) / 2) * 2));
  cloudState.analyzeMinSize = sz;
  if (els.cloudAnalyzeMinSize) els.cloudAnalyzeMinSize.value = String(sz);
  if (els.cloudAnalyzeMinSizeVal) els.cloudAnalyzeMinSizeVal.textContent = `${sz}×${sz} px`;

  if (els.btnCloudLocalOnly) {
    const on = Boolean(cloudState.analyzeLocalOnly);
    els.btnCloudLocalOnly.classList.toggle('active-green', on);
    els.btnCloudLocalOnly.classList.toggle('active', on);
    els.btnCloudLocalOnly.textContent = on ? '💾 Local Only: On' : '💾 Local Only: Off';
  }
}

async function startCloudVideoAnalysis(scope) {
  const deviceId = getActiveCloudDeviceId();
  if (!deviceId) return;
  const sensitivity = els.cloudAnalyzeSens ? Number(els.cloudAnalyzeSens.value) || 75 : cloudState.analyzeSensitivity;
  const minSize = els.cloudAnalyzeMinSize ? Number(els.cloudAnalyzeMinSize.value) || 10 : cloudState.analyzeMinSize;
  const configured = Boolean(cloudState.config && cloudState.config.configured);
  const localOnly = Boolean(cloudState.analyzeLocalOnly) || !configured;
  const zoneCfg = getCloudZoneConfig(deviceId);

  let clipsPayload = [];
  if (scope === 'selected') {
    const ids = cloudState.selectedClipIds.size > 0
      ? Array.from(cloudState.selectedClipIds)
      : cloudState.activeClipId
        ? [cloudState.activeClipId]
        : [];
    const lookupPool = cloudState.typeFilter === 'favorites'
      ? [...cloudState.favorites, ...cloudState.clips]
      : [...cloudState.clips, ...cloudState.favorites];
    clipsPayload = ids
      .map((id) => lookupPool.find((c) => c.id === id))
      .filter(Boolean)
      .map((c) => ({ id: c.id, recTime: c.recTime, channel: c.channel || 0, date: c.date, timeLabel: c.timeLabel }));
    if (clipsPayload.length === 0) {
      setCloudError('Select one or more clips (using the checkboxes) or open a clip first.');
      return;
    }
  } else if (scope === 'day' && cloudState.clips.length > 0) {
    // Pass already-loaded day clips directly so Analyze Day starts immediately without re-listing from cloud!
    clipsPayload = cloudState.clips.map((c) => ({
      id: c.id,
      recTime: c.recTime,
      channel: c.channel || 0,
      date: c.date || cloudState.selectedDate,
      timeLabel: c.timeLabel || '',
    }));
  } else if (scope === 'all') {
    const zoneNote = zoneCfg.boxes.length > 0
      ? ` using ${zoneCfg.boxes.length} ${zoneCfg.mode === 'exclude' ? 'exclude mask(s)' : 'hit box(es)'}`
      : ' (full frame)';
    const srcNote = localOnly
      ? 'LOCAL ONLY (only already-downloaded MP4s on disk — zero cloud traffic)'
      : 'locally downloaded MP4s read straight off disk; un-downloaded clips fetched from cloud';
    const ok = confirm(
      `Analyze ${localOnly ? 'all DOWNLOADED' : 'ALL'} recordings across ${cloudState.dates.length} date(s) for Camera ${deviceId} at ${formatAnalyzeSensitivityLabel(sensitivity)} sensitivity (Min Size ${minSize}×${minSize} px)${zoneNote}?\n\nSource: ${srcNote}.`
    );
    if (!ok) return;
  }

  setCloudError('');
  cloudState.dismissedAnalysisJobId = null;
  try {
    const { job } = await api(`/api/cloud/${encodeURIComponent(deviceId)}/analyze`, {
      method: 'POST',
      body: JSON.stringify({
        scope,
        date: scope === 'day' ? cloudState.selectedDate : '',
        clips: clipsPayload,
        sensitivity,
        minSize,
        localOnly,
        zones: zoneCfg.boxes,
        zoneMode: zoneCfg.mode,
        forceReanalyze: scope === 'selected',
      }),
    });
    handleCloudAnalysisStatus(job);
  } catch (err) {
    setCloudError(err.message);
  }
}

async function loadActiveClipAnalysis(deviceId, clipId, token) {
  cloudState.activeAnalysis = null;
  renderSmartTrackMarkers();
  if (!deviceId || !clipId) return;
  try {
    const res = await api(`/api/cloud/${encodeURIComponent(deviceId)}/clips/${clipId}/analysis`);
    if (cloudState.playToken !== token) return;
    cloudState.activeAnalysis = res && res.analysis ? res.analysis : null;
    renderSmartTrackMarkers();
    refreshActiveClipRowPanel();
  } catch {
    // ignore
  }
}

function formatTrackTime(sec, showCentis = true) {
  const s = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  const whole = Math.floor(rem);
  const cs = Math.floor((rem - whole) * 100);
  const mm = String(mins).padStart(2, '0');
  const ss = String(whole).padStart(2, '0');
  return showCentis ? `${mm}:${ss}.${String(cs).padStart(2, '0')}` : `${mm}:${ss}`;
}

function getEffectiveVideoDuration() {
  const vd = els.cloudVideo ? els.cloudVideo.duration : 0;
  if (Number.isFinite(vd) && vd > 0) return vd;
  if (cloudState.activeAnalysis && cloudState.activeAnalysis.durationSec > 0) {
    return cloudState.activeAnalysis.durationSec;
  }
  const clip = cloudState.clips.find((c) => c.id === cloudState.activeClipId);
  return clip && clip.durationSec > 0 ? clip.durationSec : 0;
}

function seekCloudVideoSmooth(targetSec, { pauseFirst = false } = {}) {
  const dur = getEffectiveVideoDuration();
  if (!dur || !els.cloudVideo) return;
  const clamped = Math.max(0, Math.min(dur, targetSec));
  if (pauseFirst && !els.cloudVideo.paused) {
    els.cloudVideo.pause();
  }
  cloudState.trackScrubPendingTime = clamped;
  updateSmartTrackPlayhead(clamped, dur, true);
  updateActiveRowPlaybackProgress(clamped, dur, Boolean(els.cloudVideo && !els.cloudVideo.paused));

  if (!cloudState.trackScrubRaf) {
    cloudState.trackScrubRaf = requestAnimationFrame(() => {
      cloudState.trackScrubRaf = null;
      if (cloudState.trackScrubPendingTime === null) return;
      const t = cloudState.trackScrubPendingTime;
      cloudState.trackScrubPendingTime = null;
      try {
        els.cloudVideo.currentTime = t;
      } catch {}
    });
  }
}

function setSmartTrackZoom(nextZoom, anchorRatio = null) {
  const z = Math.max(1, Math.min(24, Math.round(nextZoom * 2) / 2));
  const vp = els.cloudTrackViewport;
  const inner = els.cloudTrackInner;
  if (!vp || !inner) return;

  const dur = getEffectiveVideoDuration();
  const curTime = els.cloudVideo ? els.cloudVideo.currentTime || 0 : 0;
  const playRatio = dur > 0 ? Math.max(0, Math.min(1, curTime / dur)) : 0;
  const ratio = anchorRatio !== null ? anchorRatio : playRatio;
  const oldInnerW = inner.clientWidth || vp.clientWidth || 1;
  const oldAnchorScreenX = ratio * oldInnerW - vp.scrollLeft;

  cloudState.trackZoom = z;
  inner.style.width = `${z * 100}%`;
  if (els.trackZoomSlider) els.trackZoomSlider.value = String(z);
  if (els.trackZoomVal) els.trackZoomVal.textContent = `${z.toFixed(1)}×`;

  const stepSec = dur > 0 ? Math.max(0.04, Math.min(4, dur / 22) / z) : 0.5 / z;
  if (els.trackPrecisionBadge) {
    if (z <= 1.5) {
      els.trackPrecisionBadge.textContent = `Fast Seek (~${stepSec.toFixed(1)}s/scroll)`;
      els.trackPrecisionBadge.classList.remove('fine');
    } else if (z < 8) {
      els.trackPrecisionBadge.textContent = `Smooth (~${stepSec.toFixed(2)}s/scroll)`;
      els.trackPrecisionBadge.classList.add('fine');
    } else {
      els.trackPrecisionBadge.textContent = `Frame Precision (~${stepSec.toFixed(2)}s/scroll)`;
      els.trackPrecisionBadge.classList.add('fine');
    }
  }

  const newInnerW = inner.clientWidth || vp.clientWidth * z;
  const desiredScreenX =
    oldAnchorScreenX >= 0 && oldAnchorScreenX <= vp.clientWidth
      ? oldAnchorScreenX
      : vp.clientWidth * 0.5;
  vp.scrollLeft = Math.max(0, ratio * newInnerW - desiredScreenX);

  renderSmartTrackRuler();
  renderSmartTrackMarkers();
  updateSmartTrackPlayhead(curTime, dur, false);
}

function renderSmartTrackRuler() {
  if (!els.cloudTrackRuler || !els.cloudTrackInner) return;
  const dur = getEffectiveVideoDuration();
  els.cloudTrackRuler.innerHTML = '';
  if (!dur || dur <= 0) return;

  const widthPx = els.cloudTrackInner.clientWidth || els.cloudTrackViewport.clientWidth || 500;
  const pxPerSec = widthPx / dur;
  const candidates = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];
  let majorStep = 10;
  for (const c of candidates) {
    if (c * pxPerSec >= 64) {
      majorStep = c;
      break;
    }
  }
  const minorStep = majorStep >= 0.5 ? majorStep / 2 : majorStep;
  const frag = document.createDocumentFragment();

  for (let t = 0; t <= dur + 0.001; t += minorStep) {
    const pct = (t / dur) * 100;
    if (pct > 100.1) break;
    const isMajor = Math.abs(Math.round(t / majorStep) * majorStep - t) < 0.005;
    const el = document.createElement('div');
    el.className = `track-tick ${isMajor ? 'major' : ''}`;
    el.style.left = `${pct}%`;
    if (isMajor) {
      const lbl = document.createElement('span');
      lbl.className = 'track-tick-lbl';
      lbl.textContent = majorStep < 1 ? formatTrackTime(t, true).slice(0, 7) : formatTrackTime(t, false);
      el.appendChild(lbl);
    }
    frag.appendChild(el);
  }
  els.cloudTrackRuler.appendChild(frag);
}

function renderSmartTrackMarkers() {
  const analysis = cloudState.activeAnalysis;
  const dur = getEffectiveVideoDuration();

  const segs = analysis && Array.isArray(analysis.segments) ? analysis.segments : [];
  if (els.trackMoveNav) {
    els.trackMoveNav.classList.toggle('hidden', segs.length === 0);
  }
  if (els.trackMoveCount) {
    els.trackMoveCount.textContent = `${segs.length} move${segs.length === 1 ? '' : 's'}`;
  }

  if (els.cloudTrackSegments) {
    els.cloudTrackSegments.innerHTML = '';
    if (dur > 0 && segs.length > 0) {
      for (const seg of segs) {
        const leftPct = Math.max(0, Math.min(100, (seg.startSec / dur) * 100));
        const widthPct = Math.max(0.4, Math.min(100 - leftPct, ((seg.endSec - seg.startSec) / dur) * 100));
        const band = document.createElement('div');
        band.className = `track-move-seg ${seg.kind === 'slow' ? 'slow' : 'motion'}`;
        band.style.left = `${leftPct}%`;
        band.style.width = `${widthPct}%`;
        band.title = `${seg.kind === 'slow' ? '✦ Slow / Orb Movement' : '✦ Movement'}: ${formatTrackTime(seg.startSec, true)} – ${formatTrackTime(seg.endSec, true)} (click to jump)`;
        band.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          seekCloudVideoSmooth(seg.startSec);
        });
        els.cloudTrackSegments.appendChild(band);
      }
    }
  }

  const wave = els.cloudTrackWaveCanvas;
  if (wave) {
    const w = Math.max(200, Math.min(4096, Math.round(els.cloudTrackInner.clientWidth || 600)));
    const h = 40;
    wave.width = w;
    wave.height = h;
    const ctx = wave.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    const energy = analysis && Array.isArray(analysis.energy) ? analysis.energy : null;
    if (energy && energy.length > 0 && dur > 0) {
      const stepSec = analysis.energyStepSec || 0.5;
      for (let i = 0; i < energy.length; i++) {
        const v = energy[i];
        if (v <= 0) continue;
        const x = ((i * stepSec) / dur) * w;
        const bw = Math.max(2, (stepSec / dur) * w - 1);
        const bh = Math.max(4, Math.min(h - 6, (v / 100) * (h - 6)));
        ctx.fillStyle = analysis.slowMovement ? 'rgba(232, 121, 249, 0.55)' : 'rgba(251, 113, 133, 0.55)';
        ctx.fillRect(x, h - bh, bw, bh);
      }
    }
  }
}

function updateSmartTrackPlayhead(curSec, durSec, keepVisible = false) {
  const dur = durSec || getEffectiveVideoDuration();
  const t = Math.max(0, Number(curSec) || 0);
  const pct = dur > 0 ? Math.max(0, Math.min(100, (t / dur) * 100)) : 0;

  if (els.trackTimecode) {
    els.trackTimecode.textContent = `${formatTrackTime(t, true)} / ${formatTrackTime(dur, true)}`;
  }
  if (els.cloudTrackPlayhead) {
    els.cloudTrackPlayhead.style.left = `${pct}%`;
  }
  if (els.cloudTrackPlayed) {
    els.cloudTrackPlayed.style.width = `${pct}%`;
  }
  if (els.btnTrackPlayPause && els.cloudVideo) {
    els.btnTrackPlayPause.textContent = els.cloudVideo.paused ? '▶' : '⏸';
  }

  if (keepVisible && cloudState.trackZoom > 1 && els.cloudTrackViewport && els.cloudTrackInner) {
    const vp = els.cloudTrackViewport;
    const x = (pct / 100) * els.cloudTrackInner.clientWidth;
    const margin = vp.clientWidth * 0.18;
    if (x < vp.scrollLeft + margin) {
      vp.scrollLeft = Math.max(0, x - margin);
    } else if (x > vp.scrollLeft + vp.clientWidth - margin) {
      vp.scrollLeft = Math.max(0, x - (vp.clientWidth - margin));
    }
  }
}

function drawCloudAnalysisOverlay() {
  const canvas = els.cloudAnalysisCanvas;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (canvas.width !== 960 || canvas.height !== 540) {
    canvas.width = 960;
    canvas.height = 540;
  }
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (!cloudState.showAnalysisMarkers || !cloudState.activeAnalysis || !cloudState.activeAnalysis.hasMovement) {
    return;
  }
  const frames = cloudState.activeAnalysis.frames || [];
  if (frames.length === 0) return;

  const t = els.cloudVideo ? els.cloudVideo.currentTime || 0 : 0;

  let prev = null;
  let next = null;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.t <= t) prev = f;
    if (f.t >= t) {
      next = f;
      break;
    }
  }

  let cur = null;
  const closeEnough = prev && next && Math.hypot(next.cx - prev.cx, next.cy - prev.cy) <= 0.35;
  if (closeEnough && next.t - prev.t <= 0.55 && t - prev.t <= 0.35 && next.t - t <= 0.35) {
    const span = next.t - prev.t;
    const u = span > 0.001 ? (t - prev.t) / span : 0;
    const lerp = (a, b) => a + (b - a) * u;
    cur = {
      t,
      kind: prev.kind === 'slow' || next.kind === 'slow' ? 'slow' : 'motion',
      score: lerp(prev.score, next.score),
      cx: lerp(prev.cx, next.cx),
      cy: lerp(prev.cy, next.cy),
      x: lerp(prev.x, next.x),
      y: lerp(prev.y, next.y),
      w: lerp(prev.w, next.w),
      h: lerp(prev.h, next.h),
    };
  } else if (prev && t - prev.t <= 0.28) {
    cur = prev;
  } else if (next && next.t - t <= 0.28) {
    cur = next;
  }
  if (!cur) return;

  const W = canvas.width;
  const H = canvas.height;
  const isSlow = cur.kind === 'slow';
  const mainCol = isSlow ? '#e879f9' : '#fb7185';
  const glowCol = isSlow ? 'rgba(232, 121, 249, 0.85)' : 'rgba(244, 63, 94, 0.85)';

  // 1. Recent movement path trail (last 2.0s) so slow-drifting orbs leave a visible path
  const trailPts = frames.filter((f) => f.t <= t && t - f.t <= 2.0);
  if (trailPts.length >= 2) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 1; i < trailPts.length; i++) {
      const p0 = trailPts[i - 1];
      const p1 = trailPts[i];
      if (Math.hypot(p1.cx - p0.cx, p1.cy - p0.cy) > 0.25) continue;
      const alpha = Math.max(0.15, 1 - (t - p1.t) / 2.0);
      ctx.strokeStyle = isSlow ? `rgba(232, 121, 249, ${alpha * 0.85})` : `rgba(251, 113, 133, ${alpha * 0.85})`;
      ctx.lineWidth = 2 + alpha * 2.5;
      ctx.beginPath();
      ctx.moveTo(p0.cx * W, p0.cy * H);
      ctx.lineTo(p1.cx * W, p1.cy * H);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Pulsing target bracket box around exact movement location
  const bx = cur.x * W;
  const by = cur.y * H;
  const bw = Math.max(36, cur.w * W);
  const bh = Math.max(36, cur.h * H);
  const pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.008);
  const corner = Math.min(18, bw * 0.28, bh * 0.28);

  ctx.save();
  ctx.fillStyle = isSlow ? `rgba(192, 132, 252, ${0.10 + pulse * 0.08})` : `rgba(244, 63, 94, ${0.10 + pulse * 0.08})`;
  ctx.fillRect(bx, by, bw, bh);

  ctx.strokeStyle = mainCol;
  ctx.shadowColor = glowCol;
  ctx.shadowBlur = 10;
  ctx.lineWidth = 2.8;
  ctx.beginPath();
  ctx.moveTo(bx, by + corner); ctx.lineTo(bx, by); ctx.lineTo(bx + corner, by);
  ctx.moveTo(bx + bw - corner, by); ctx.lineTo(bx + bw, by); ctx.lineTo(bx + bw, by + corner);
  ctx.moveTo(bx + bw, by + bh - corner); ctx.lineTo(bx + bw, by + bh); ctx.lineTo(bx + bw - corner, by + bh);
  ctx.moveTo(bx + corner, by + bh); ctx.lineTo(bx, by + bh); ctx.lineTo(bx, by + bh - corner);
  ctx.stroke();

  const cx = cur.cx * W;
  const cy = cur.cy * H;
  ctx.beginPath();
  ctx.arc(cx, cy, 4.5 + pulse * 1.5, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = mainCol;
  ctx.stroke();

  const label = `${isSlow ? '✦ SLOW MOVEMENT' : '✦ MOVEMENT'} · ${formatTrackTime(t, true)}`;
  ctx.font = '700 13px system-ui, -apple-system, sans-serif';
  const tw = ctx.measureText(label).width;
  const pillW = tw + 16;
  const pillH = 22;
  const pillX = Math.max(8, Math.min(W - pillW - 8, bx));
  const pillY = by > 30 ? by - pillH - 6 : by + bh + 6;
  ctx.shadowBlur = 0;
  ctx.fillStyle = isSlow ? 'rgba(88, 28, 135, 0.88)' : 'rgba(136, 19, 55, 0.88)';
  ctx.beginPath();
  ctx.roundRect(pillX, pillY, pillW, pillH, 6);
  ctx.fill();
  ctx.strokeStyle = mainCol;
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = '#fdf4ff';
  ctx.fillText(label, pillX + 8, pillY + 15);
  ctx.restore();
}

function startCloudTrackLoop() {
  if (cloudState.trackRenderRaf) return;
  const tick = () => {
    if (!cloudState.open || cloudState.minimized) {
      cloudState.trackRenderRaf = null;
      return;
    }
    cloudState.trackRenderRaf = requestAnimationFrame(tick);
    const vid = els.cloudVideo;
    if (vid && !cloudState.trackDragging && cloudState.trackScrubPendingTime === null) {
      const curT = vid.currentTime || 0;
      const effDur = getEffectiveVideoDuration();
      updateSmartTrackPlayhead(curT, effDur, !vid.paused);
      updateActiveRowPlaybackProgress(curT, effDur, !vid.paused);
    }
    drawCloudAnalysisOverlay();
  };
  cloudState.trackRenderRaf = requestAnimationFrame(tick);
}

function stopCloudTrackLoop() {
  if (cloudState.trackRenderRaf) {
    cancelAnimationFrame(cloudState.trackRenderRaf);
    cloudState.trackRenderRaf = null;
  }
}

function jumpToCloudMovement(direction) {
  const segs = cloudState.activeAnalysis && cloudState.activeAnalysis.segments ? cloudState.activeAnalysis.segments : [];
  if (segs.length === 0 || !els.cloudVideo) return;
  const t = els.cloudVideo.currentTime || 0;
  if (direction > 0) {
    const next = segs.find((s) => s.startSec > t + 0.25) || segs[0];
    seekCloudVideoSmooth(next.startSec);
  } else {
    let prev = null;
    for (const s of segs) {
      if (s.startSec < t - 0.35) prev = s;
    }
    seekCloudVideoSmooth((prev || segs[segs.length - 1]).startSec);
  }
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
  const activeDev = cloudState.activeClipDeviceId || getActiveCloudDeviceId();
  const idx = filtered.findIndex(
    (c) => c.id === cloudState.activeClipId && (!activeDev || getClipDeviceId(c) === activeDev)
  );
  // Clips are sorted newest-first: earlier in time = idx + 1, later in time = idx - 1
  els.btnCloudPrev.disabled = idx === -1 || idx >= filtered.length - 1;
  els.btnCloudNext.disabled = idx <= 0;
}

function buildActiveClipNowPanelHtml(clip) {
  const isPlaying = Boolean(els.cloudVideo && !els.cloudVideo.paused && !els.cloudVideo.ended && els.cloudVideo.readyState >= 2);
  const curT = els.cloudVideo ? els.cloudVideo.currentTime || 0 : 0;
  const dur = getEffectiveVideoDuration() || clip.durationSec || 0;
  const pct = dur > 0 ? Math.max(0, Math.min(100, (curT / dur) * 100)) : 0;

  const chips = [];
  if (clip.date) chips.push(`<span class="cloud-clip-now-chip">📅 ${escapeHtml(clip.date)}</span>`);
  chips.push(
    clip.downloaded
      ? '<span class="cloud-clip-now-chip">💾 Local MP4</span>'
      : '<span class="cloud-clip-now-chip">☁️ Cloud Stream</span>'
  );
  if (clip.sizeLabel) chips.push(`<span class="cloud-clip-now-chip">${escapeHtml(clip.sizeLabel)}</span>`);
  chips.push(`<span class="cloud-clip-now-chip">#${escapeHtml(String(clip.id))}</span>`);
  if (cloudState.playbackRate && cloudState.playbackRate !== 1) {
    chips.push(`<span class="cloud-clip-now-chip">${cloudState.playbackRate}× speed</span>`);
  }
  if (typeof cloudFx !== 'undefined' && cloudFx.amp && cloudFx.amp.enabled) {
    chips.push(`<span class="cloud-clip-now-chip fx">⚡ Amp ${cloudFx.amp.strength}×</span>`);
  }
  if (typeof cloudFx !== 'undefined' && cloudFx.motion && cloudFx.motion.enabled) {
    chips.push('<span class="cloud-clip-now-chip fx">👁 Flow</span>');
  }

  let analysisChip = '<span class="cloud-clip-now-chip">Not analyzed yet</span>';
  const an = cloudState.activeAnalysis;
  if (an && an.hasMovement) {
    const segs = Array.isArray(an.segments) ? an.segments : [];
    const firstSpan = segs.length > 0
      ? ` · ${formatTrackTime(segs[0].startSec, false)}–${formatTrackTime(segs[0].endSec, false)}`
      : '';
    const cnt = segs.length || an.movementCount || 1;
    const isSlow = Boolean(an.slowMovement);
    analysisChip = `<span class="cloud-clip-now-chip ${isSlow ? 'slow' : 'move'}">✦ ${cnt} ${isSlow ? 'slow move' : 'movement'}${cnt === 1 ? '' : 's'} (peak ${Math.round(an.maxScore || 0)})${escapeHtml(firstSpan)}</span>`;
  } else if (an && !an.hasMovement) {
    analysisChip = '<span class="cloud-clip-now-chip still">✓ Analyzed · No movement</span>';
  } else if (clip.analyzed) {
    if (clip.hasMovement) {
      const cnt = clip.movementCount || 1;
      analysisChip = `<span class="cloud-clip-now-chip ${clip.slowMovement ? 'slow' : 'move'}">✦ ${cnt} ${clip.slowMovement ? 'slow move' : 'movement'}${cnt === 1 ? '' : 's'} (peak ${Math.round(clip.maxScore || 0)})</span>`;
    } else {
      analysisChip = '<span class="cloud-clip-now-chip still">✓ Analyzed · No movement</span>';
    }
  }

  return `
    <div class="cloud-clip-now-row">
      <div class="cloud-clip-now-meta">${chips.join('')}</div>
    </div>
    <div class="cloud-clip-now-row">
      <div class="cloud-clip-now-meta">${analysisChip}</div>
      <span class="cloud-clip-now-time" data-now-time>${formatTrackTime(curT, false)} / ${formatTrackTime(dur, false)}</span>
    </div>
    <div class="cloud-clip-now-progress">
      <div class="cloud-clip-now-progress-fill" data-now-fill style="width:${pct.toFixed(1)}%"></div>
    </div>
  `;
}

function attachOrRemoveActiveRowPanel(row, clip, isActive) {
  const pillEl = row.querySelector('[data-now-pill]');
  const existingPanel = row.querySelector('.cloud-clip-now-panel');
  if (isActive) {
    const isPlaying = Boolean(els.cloudVideo && !els.cloudVideo.paused && !els.cloudVideo.ended);
    lastActiveRowTimeStr = '';
    lastActiveRowPct = -1;
    lastActiveRowPlaying = isPlaying;
    if (pillEl) {
      pillEl.classList.remove('hidden');
      pillEl.classList.toggle('paused', !isPlaying);
      const txtEl = pillEl.querySelector('[data-now-pill-text]');
      if (txtEl) txtEl.textContent = isPlaying ? 'NOW PLAYING' : 'PAUSED';
    }
    const panel = existingPanel || document.createElement('div');
    panel.className = 'cloud-clip-now-panel';
    panel.innerHTML = buildActiveClipNowPanelHtml(clip);
    if (!existingPanel) row.appendChild(panel);
  } else {
    if (pillEl) pillEl.classList.add('hidden');
    if (existingPanel) existingPanel.remove();
  }
}

function refreshActiveClipRowPanel() {
  const clip = findActiveCloudClip();
  const activeDev = cloudState.activeClipDeviceId || getActiveCloudDeviceId();
  if (!clip || !els.cloudClipList) return;
  const row =
    els.cloudClipList.querySelector(`.cloud-clip-row.active[data-clip-id="${clip.id}"][data-device-id="${activeDev}"]`) ||
    els.cloudClipList.querySelector('.cloud-clip-row.active');
  if (row) {
    attachOrRemoveActiveRowPanel(row, clip, true);
  }
}

let lastActiveRowTimeStr = '';
let lastActiveRowPct = -1;
let lastActiveRowPlaying = null;

function updateActiveRowPlaybackProgress(curTime, dur, isPlaying) {
  if (!els.cloudClipList) return;
  const row = els.cloudClipList.querySelector('.cloud-clip-row.active');
  if (!row) return;

  if (lastActiveRowPlaying !== isPlaying) {
    lastActiveRowPlaying = isPlaying;
    const pillEl = row.querySelector('[data-now-pill]');
    if (pillEl) {
      pillEl.classList.toggle('paused', !isPlaying);
      const txtEl = pillEl.querySelector('[data-now-pill-text]');
      if (txtEl) txtEl.textContent = isPlaying ? 'NOW PLAYING' : 'PAUSED';
    }
  }

  const pct = dur > 0 ? Math.max(0, Math.min(100, Math.round((curTime / dur) * 200) / 2)) : 0;
  if (pct !== lastActiveRowPct) {
    lastActiveRowPct = pct;
    const fill = row.querySelector('[data-now-fill]');
    if (fill) fill.style.width = `${pct}%`;
  }

  const timeStr = `${formatTrackTime(curTime, false)} / ${formatTrackTime(dur, false)}`;
  if (timeStr !== lastActiveRowTimeStr) {
    lastActiveRowTimeStr = timeStr;
    const tEl = row.querySelector('[data-now-time]');
    if (tEl) tEl.textContent = timeStr;
  }
}

function scrollToActiveCloudClip() {
  if (!cloudState.activeClipId || !els.cloudClipList) return;
  const activeDev = cloudState.activeClipDeviceId || getActiveCloudDeviceId();
  let row =
    els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${cloudState.activeClipId}"][data-device-id="${activeDev}"]`) ||
    els.cloudClipList.querySelector('.cloud-clip-row.active');

  if (!row) {
    const filtered = getFilteredCloudClips();
    const idx = filtered.findIndex(
      (c) => c.id === cloudState.activeClipId && (!activeDev || getClipDeviceId(c) === activeDev)
    );
    if (idx !== -1 && idx >= cloudState.visibleLimit) {
      cloudState.visibleLimit = idx + 50;
      renderCloudClipList();
      row = els.cloudClipList.querySelector('.cloud-clip-row.active');
    }
  }
  if (row) {
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.remove('locate-flash');
    void row.offsetWidth;
    row.classList.add('locate-flash');
  }
}

function renderCloudClipList() {
  const isFavTab = cloudState.typeFilter === 'favorites';
  const filtered = getFilteredCloudClips();
  els.cloudClipList.innerHTML = '';
  lastActiveRowTimeStr = '';
  lastActiveRowPct = -1;
  lastActiveRowPlaying = null;

  if (filtered.length === 0) {
    if (isFavTab) {
      const otherHint =
        cloudState.favoritesScope === 'camera' && cloudState.favoritesTotalAll > 0
          ? ` (${cloudState.favoritesTotalAll} saved on other cameras — switch to "All Cameras" above.)`
          : '';
      els.cloudClipList.innerHTML = `<div class="cloud-empty-list">No bookmarked clips yet. Click ☆ on any recording or in the player bar to bookmark it for playback.${escapeHtml(otherHint)}</div>`;
    } else {
      els.cloudClipList.innerHTML = `<div class="cloud-empty-list">No cloud clips match the current filter.</div>`;
    }
    els.btnCloudLoadMore.classList.add('hidden');
    updateCloudNavButtons();
    return;
  }

  const activeDev = cloudState.activeClipDeviceId || getActiveCloudDeviceId();
  const slice = filtered.slice(0, cloudState.visibleLimit);
  for (const clip of slice) {
    const clipDev = getClipDeviceId(clip);
    const isThisActive = clip.id === cloudState.activeClipId && (!activeDev || clipDev === activeDev);
    const row = document.createElement('div');
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.className = `cloud-clip-row ${isThisActive ? 'active' : ''}`;
    row.dataset.clipId = String(clip.id);
    row.dataset.deviceId = clipDev;
    const isEvt = clip.recType === 3;
    const isChecked = cloudState.selectedClipIds.has(clip.id);
    const metaRight = clip.durationSec > 0
      ? `${clip.durationSec}s${clip.sizeLabel ? ` · ${clip.sizeLabel}` : ''}`
      : (clip.sizeLabel || 'MP4');
    const dateTag = isFavTab && clip.date
      ? `<span class="cloud-clip-date-tag">${escapeHtml(clip.date)}</span>`
      : '';
    const camTag = isFavTab && cloudState.favoritesScope === 'all'
      ? `<span class="cloud-clip-cam-tag">${escapeHtml(getCameraDisplayName(clipDev))}</span>`
      : '';
    row.innerHTML = `
      <div class="cloud-clip-row-top">
        <div class="cloud-clip-main">
          <input type="checkbox" class="cloud-row-check" data-clip-check ${isChecked ? 'checked' : ''} title="Select clip for Analyze Selected" aria-label="Select clip" />
          <span class="cloud-now-pill ${isThisActive ? '' : 'hidden'}" data-now-pill><span class="cloud-now-eq"><i></i><i></i><i></i></span><span data-now-pill-text>NOW PLAYING</span></span>
          ${camTag}
          ${dateTag}
          <span class="cloud-clip-time">${escapeHtml(clip.timeLabel)}</span>
          <span class="cloud-badge ${isEvt ? 'event' : 'cont'}">${isEvt ? 'Event' : 'Cont'}</span>
          <span class="cloud-clip-badges" data-clip-badges></span>
        </div>
        <div class="cloud-clip-right">
          <span class="cloud-clip-meta-right">${escapeHtml(metaRight)}</span>
          <button type="button" class="cloud-row-fav-btn" data-clip-fav title="Bookmark / Add to Favorites" aria-label="Favorite recording">☆</button>
          <button type="button" class="cloud-row-dl-btn" data-clip-dl title="Download MP4" aria-label="Download recording">⬇</button>
        </div>
      </div>
    `;
    renderClipRowBadges(row, clip);
    if (isThisActive) {
      attachOrRemoveActiveRowPanel(row, clip, true);
    }
    row.querySelector('[data-clip-check]').addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.checked) cloudState.selectedClipIds.add(clip.id);
      else cloudState.selectedClipIds.delete(clip.id);
      updateCloudSelectionButtons();
    });
    row.querySelector('[data-clip-fav]').addEventListener('click', (e) => {
      e.stopPropagation();
      setCloudClipFavorite(clip, !clip.favorite);
    });
    row.querySelector('[data-clip-dl]').addEventListener('click', (e) => {
      e.stopPropagation();
      downloadSingleCloudClip(clip);
    });
    row.addEventListener('click', () => playCloudClip(clip));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        playCloudClip(clip);
      }
    });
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
  const deviceId = getClipDeviceId(clip);
  if (!deviceId) return;

  cloudState.activeClipId = clip.id;
  cloudState.activeClipDeviceId = deviceId;
  cloudState.activeClipRef = clip;
  cloudState.playToken += 1;
  const myToken = cloudState.playToken;
  lastActiveRowTimeStr = '';
  lastActiveRowPct = -1;
  lastActiveRowPlaying = null;

  // Expand active row with Now Playing card & collapse previously active row without wiping scroll position
  for (const row of els.cloudClipList.querySelectorAll('.cloud-clip-row')) {
    const isThis = Number(row.dataset.clipId) === clip.id && (!row.dataset.deviceId || row.dataset.deviceId === deviceId);
    const wasActive = row.classList.contains('active');
    row.classList.toggle('active', isThis);
    if (isThis) {
      attachOrRemoveActiveRowPanel(row, clip, true);
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } else if (wasActive) {
      attachOrRemoveActiveRowPanel(row, null, false);
    }
  }
  updateCloudNavButtons();

  const label = `${clip.date}_${clip.timeLabel.replace(/:/g, '')}`;
  const playUrl = `/api/cloud/${encodeURIComponent(deviceId)}/clips/${clip.id}/video.mp4?recTime=${clip.recTime}&channel=${clip.channel || 0}`;
  const downloadUrl = `${playUrl}&download=1&label=${encodeURIComponent(label)}&date=${encodeURIComponent(clip.date || '')}&time=${encodeURIComponent(clip.timeLabel || '')}&recType=${clip.recType || 1}`;

  const durLabel = clip.durationSec > 0 ? `${clip.durationSec}s` : 'Saved MP4';
  const camPrefix = deviceId !== getActiveCloudDeviceId() ? `${getCameraDisplayName(deviceId)} · ` : '';
  els.cloudClipTitle.textContent = `📍 ${camPrefix}${clip.date} · ${clip.timeLabel} (${clip.recTypeLabel})`;
  els.cloudClipTitle.title = 'Click to locate and scroll to this clip in the list';
  els.cloudClipMeta.textContent = `Duration: ${durLabel} · Size: ${clip.sizeLabel || '—'} · Clip #${clip.id}${clip.downloaded ? ' · Saved Locally' : ''}`;
  if (els.cloudMiniTitle) {
    els.cloudMiniTitle.textContent = `☁️ ${clip.timeLabel} · ${clip.date}`;
  }
  els.btnCloudDownload.href = downloadUrl;
  els.btnCloudDownload.download = `V380_${deviceId}_${label}.mp4`;
  els.btnCloudDownload.classList.remove('hidden');
  syncCloudViewedToggleBtn();
  syncCloudFavoriteToggleBtn();
  updateCloudSelectionButtons();
  loadActiveClipAnalysis(deviceId, clip.id, myToken);
  setSmartTrackZoom(1);
  updateSmartTrackPlayhead(0, clip.durationSec || 0, false);

  setCloudError('');
  setCloudVideoOverlay(true, clip.downloaded ? `Opening saved clip ${clip.timeLabel}...` : `Fetching ${clip.timeLabel} (${clip.durationSec}s) from V380 Cloud...`, true);

  els.cloudVideo.pause();
  resetCloudFxState();
  els.cloudVideo.src = playUrl;
  els.cloudVideo.playbackRate = cloudState.playbackRate;
  els.cloudVideo.load();

  let readyHandled = false;
  const onReady = () => {
    if (readyHandled || cloudState.playToken !== myToken) return;
    readyHandled = true;
    setCloudVideoOverlay(false);
    if (clip.durationSec <= 0 && Number.isFinite(els.cloudVideo.duration) && els.cloudVideo.duration > 0) {
      clip.durationSec = Math.round(els.cloudVideo.duration);
      els.cloudClipMeta.textContent = `Duration: ${clip.durationSec}s · Size: ${clip.sizeLabel || '—'} · Clip #${clip.id}${clip.downloaded ? ' · Saved Locally' : ''}`;
      const row = els.cloudClipList.querySelector(`.cloud-clip-row[data-clip-id="${clip.id}"]`);
      const metaEl = row && row.querySelector('.cloud-clip-meta-right');
      if (metaEl) {
        metaEl.textContent = `${clip.durationSec}s${clip.sizeLabel ? ` · ${clip.sizeLabel}` : ''}`;
      }
      renderSmartTrackRuler();
      renderSmartTrackMarkers();
      updateSmartTrackPlayhead(els.cloudVideo.currentTime || 0, els.cloudVideo.duration, true);
      refreshActiveClipRowPanel();
    }
    els.cloudVideo.playbackRate = cloudState.playbackRate;
    els.cloudVideo.play().catch(() => {});
    if (!clip.viewed) {
      setCloudClipViewed(deviceId, clip.id, true);
    }
  };
  const onError = () => {
    if (cloudState.playToken !== myToken) return;
    setCloudVideoOverlay(true, 'Failed to load this cloud clip. Your token may have expired — open Token / PCAP Setup to refresh.', false);
  };

  els.cloudVideo.addEventListener('loadeddata', onReady, { once: true });
  els.cloudVideo.addEventListener('canplay', onReady, { once: true });
  els.cloudVideo.addEventListener('error', onError, { once: true });
}

async function loadCloudClipsForDate(date, forceRefresh = false, parentWarning = '') {
  const deviceId = getActiveCloudDeviceId();
  if (!deviceId || !date) return;

  cloudState.selectedDate = date;
  cloudState.selectedHour = null;
  cloudState.visibleLimit = 200;
  setCloudError(parentWarning || '');
  els.cloudSummary.textContent = `Loading clips for ${date}...`;
  els.cloudClipList.innerHTML = `<div class="cloud-empty-list">Loading recordings for ${escapeHtml(date)}...</div>`;

  try {
    const refreshParam = forceRefresh ? '&refresh=1' : '';
    const data = await api(`/api/cloud/${encodeURIComponent(deviceId)}/clips?date=${encodeURIComponent(date)}${refreshParam}`);
    cloudState.clips = Array.isArray(data.clips) ? data.clips : [];
    cloudState.hourly = Array.isArray(data.hourly) ? data.hourly : [];
    cloudState.downloadsDir = data.downloadsDir || '';
    cloudState.selectedClipIds.clear();
    if (data.cloudWarning || parentWarning) {
      setCloudError(data.cloudWarning || parentWarning);
    }
    updateCloudSummaryText();
    updateCloudDownloadButtons();
    updateCloudSelectionButtons();
    renderCloudTimeline();
    renderCloudClipList();
    syncCloudViewedToggleBtn();
    syncCloudFavoriteToggleBtn();
  } catch (err) {
    cloudState.clips = [];
    cloudState.hourly = [];
    updateCloudDownloadButtons();
    updateCloudSelectionButtons();
    renderCloudTimeline();
    renderCloudClipList();
    setCloudError(err.message);
    els.cloudSummary.textContent = 'Failed to load clips';
  }
}

async function loadCloudDates(forceRefresh = false) {
  const deviceId = getActiveCloudDeviceId();
  const configured = Boolean(cloudState.config && cloudState.config.configured);
  if (!deviceId) {
    cloudState.dates = [];
    cloudState.selectedDate = '';
    cloudState.clips = [];
    cloudState.hourly = [];
    els.cloudDateSelect.innerHTML = '<option value="">No camera selected</option>';
    els.cloudSummary.textContent = 'Enter a numeric V380 Device ID to browse recordings.';
    updateCloudDownloadButtons();
    updateCloudSelectionButtons();
    renderCloudTimeline();
    renderCloudClipList();
    return;
  }

  const prevDate = forceRefresh ? cloudState.selectedDate : '';
  setCloudError('');
  els.cloudSummary.textContent = `Loading available dates for Device ${deviceId}...`;
  els.cloudDateSelect.innerHTML = '<option>Loading...</option>';
  loadCloudFavorites();

  try {
    const { dates, cloudWarning } = await api(`/api/cloud/${encodeURIComponent(deviceId)}/dates`);
    cloudState.dates = Array.isArray(dates) ? dates : [];
    els.cloudDateSelect.innerHTML = '';

    if (cloudState.dates.length === 0) {
      els.cloudDateSelect.innerHTML = '<option value="">No dates found</option>';
      cloudState.selectedDate = '';
      cloudState.clips = [];
      cloudState.hourly = [];
      cloudState.selectedClipIds.clear();
      updateCloudDownloadButtons();
      updateCloudSelectionButtons();
      renderCloudTimeline();
      renderCloudClipList();
      syncCloudViewedToggleBtn();
      els.cloudSummary.textContent = `No cloud or downloaded recordings found for Device ${deviceId}.`;
      if (cloudWarning) setCloudError(cloudWarning);
      return;
    }

    for (const d of cloudState.dates) {
      const opt = document.createElement('option');
      opt.value = d.date;
      opt.textContent = formatCloudDateOptionLabel(d);
      els.cloudDateSelect.appendChild(opt);
    }

    const chosen = prevDate && cloudState.dates.some((d) => d.date === prevDate)
      ? prevDate
      : cloudState.dates[0].date;
    els.cloudDateSelect.value = chosen;
    updateCloudDownloadButtons();
    updateCloudSelectionButtons();
    await loadCloudClipsForDate(chosen, forceRefresh, cloudWarning || '');
  } catch (err) {
    cloudState.dates = [];
    cloudState.selectedDate = '';
    cloudState.clips = [];
    cloudState.hourly = [];
    cloudState.selectedClipIds.clear();
    els.cloudDateSelect.innerHTML = '<option value="">No dates</option>';
    updateCloudDownloadButtons();
    updateCloudSelectionButtons();
    renderCloudTimeline();
    renderCloudClipList();
    syncCloudViewedToggleBtn();
    if (!configured) {
      els.cloudSetupPanel.classList.remove('hidden');
      els.cloudSummary.textContent = 'No local downloads for this camera. Import a PCAP or enter your V380 Cloud token above to browse cloud recordings.';
    } else {
      setCloudError(err.message);
      els.cloudSummary.textContent = 'Could not load cloud dates';
    }
  }
}

async function openCloudModal(preferredDeviceId = '') {
  const alreadyOpen = cloudState.open;
  cloudState.open = true;
  cloudState.minimized = false;
  els.cloudMiniBar.classList.add('hidden');
  els.cloudModal.classList.remove('hidden');
  setCloudError('');
  els.cloudPcapMsg.textContent = '';
  els.cloudConfigMsg.textContent = '';
  syncCloudFxEngines();
  startCloudTrackLoop();

  // If already open (just minimized) and no new device requested, simply restore instantly!
  if (alreadyOpen && (!preferredDeviceId || preferredDeviceId === cloudState.deviceId)) {
    return;
  }

  syncAnalyzeSensitivityUi();
  syncTargetLockToggleUi();

  try {
    const [cfg, dlStat, anStat] = await Promise.all([
      api('/api/cloud/config'),
      api('/api/cloud/downloads/status').catch(() => ({ job: null })),
      api('/api/cloud/analysis/status').catch(() => ({ job: null })),
    ]);
    updateCloudAuthUi(cfg);
    populateCloudDeviceSelect(preferredDeviceId);
    renderCloudZonesUi();
    if (dlStat && dlStat.job) handleCloudDownloadStatus(dlStat.job);
    if (anStat && anStat.job) handleCloudAnalysisStatus(anStat.job);

    await loadCloudDates();
    await loadCloudFavorites();
    els.cloudSetupPanel.classList.toggle('hidden', Boolean(cfg.configured) || cloudState.dates.length > 0 || cloudState.favoritesTotalAll > 0);
  } catch (err) {
    populateCloudDeviceSelect(preferredDeviceId);
    renderCloudZonesUi();
    setCloudError(err.message);
  }
}

function minimizeCloudWindow() {
  if (!cloudState.open) return;
  cloudState.minimized = true;
  stopCloudTrackLoop();
  els.cloudModal.classList.add('hidden');
  els.cloudMiniBar.classList.remove('hidden');
}

function restoreCloudWindow() {
  if (!cloudState.open) return;
  cloudState.minimized = false;
  els.cloudMiniBar.classList.add('hidden');
  els.cloudModal.classList.remove('hidden');
  syncCloudFxEngines();
  startCloudTrackLoop();
}

function toggleMaximizeCloudWindow() {
  cloudState.maximized = !cloudState.maximized;
  els.cloudModal.classList.toggle('maximized', cloudState.maximized);
  els.btnCloudMaximize.textContent = cloudState.maximized ? '❐' : '□';
  els.btnCloudMaximize.title = cloudState.maximized ? 'Restore floating window size' : 'Maximize window';
  requestAnimationFrame(() => {
    renderSmartTrackRuler();
    renderSmartTrackMarkers();
  });
}

function closeCloudModal() {
  if (!cloudState.open) return;
  cloudState.open = false;
  cloudState.minimized = false;
  cloudState.zoneEditMode = false;
  renderCloudZonesUi();
  cloudState.playToken += 1;
  stopCloudTrackLoop();
  els.cloudVideo.pause();
  if (cloudMotionDetector) cloudMotionDetector.stop();
  if (cloudMotionAmplifier) cloudMotionAmplifier.stop();
  els.cloudModal.classList.add('hidden');
  els.cloudMiniBar.classList.add('hidden');
}

// Drag Cloud Playback floating window via titlebar
(() => {
  const drag = { active: false, startX: 0, startY: 0, origLeft: 0, origTop: 0 };
  const hdr = els.cloudWindowHeader;
  if (!hdr) return;

  hdr.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input, select, a')) return;
    toggleMaximizeCloudWindow();
  });

  hdr.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (e.target.closest('button, input, select, a')) return;
    if (cloudState.maximized) return;
    const rect = els.cloudModal.getBoundingClientRect();
    drag.active = true;
    drag.startX = e.clientX;
    drag.startY = e.clientY;
    drag.origLeft = rect.left;
    drag.origTop = rect.top;
    els.cloudModal.style.left = `${rect.left}px`;
    els.cloudModal.style.top = `${rect.top}px`;
    els.cloudModal.classList.add('dragging-win');
    hdr.setPointerCapture(e.pointerId);
  });

  hdr.addEventListener('pointermove', (e) => {
    if (!drag.active) return;
    const nextLeft = Math.max(0, Math.min(window.innerWidth - 180, drag.origLeft + (e.clientX - drag.startX)));
    const nextTop = Math.max(0, Math.min(window.innerHeight - 54, drag.origTop + (e.clientY - drag.startY)));
    els.cloudModal.style.left = `${nextLeft}px`;
    els.cloudModal.style.top = `${nextTop}px`;
  });

  const endWinDrag = (e) => {
    if (!drag.active) return;
    drag.active = false;
    els.cloudModal.classList.remove('dragging-win');
    try { hdr.releasePointerCapture(e.pointerId); } catch {}
  };
  hdr.addEventListener('pointerup', endWinDrag);
  hdr.addEventListener('pointercancel', endWinDrag);
})();

els.btnCloudMinimize.addEventListener('click', minimizeCloudWindow);
els.btnCloudMaximize.addEventListener('click', toggleMaximizeCloudWindow);
els.btnCloudRestore.addEventListener('click', restoreCloudWindow);
els.btnCloudMiniClose.addEventListener('click', closeCloudModal);

// --- Cloud Playback Optical Flow & Eulerian Motion Amplification ---

const savedCloudFx = loadJsonPref(STORAGE_CLOUD_FX_KEY);
const cloudFx = {
  motion: {
    ...DEFAULT_MOTION_PREF,
    ...(savedCloudFx.motion || {}),
    showBoxes: false,
    showVector: false,
    enabled: false, // Start clean when page loads; user clicks Flow / Motion to activate
  },
  amp: {
    ...DEFAULT_AMP_PREF,
    ...(savedCloudFx.amp || {}),
    mode: normalizeAmpMode((savedCloudFx.amp || {}).mode),
    quality: normalizeAmpQuality((savedCloudFx.amp || {}).quality),
    enabled: false,
  },
  panelOpen: false,
  alertTimer: null,
};

function saveCloudFx() {
  saveJsonPref(STORAGE_CLOUD_FX_KEY, {
    motion: { ...cloudFx.motion, enabled: false },
    amp: { ...cloudFx.amp, enabled: false },
  });
}

const cloudMotionDetector = new MotionDetector(
  '__cloud_playback__',
  () => els.cloudVideo,
  els.cloudMotionCanvas,
  cloudFx.motion,
  {
    playbackMode: true,
    onMetrics: ({ triggered, scorePct, dirLabel }) => {
      if (els.cloudMotionMeter) {
        els.cloudMotionMeter.style.width = `${Math.min(100, Math.round(scorePct * 3.5))}%`;
      }
      if (els.cloudMotionScore) {
        els.cloudMotionScore.textContent = dirLabel
          ? `${scorePct.toFixed(1)}% · ${dirLabel}`
          : `${scorePct.toFixed(1)}%`;
      }
      if (triggered) {
        if (els.cloudMotionPill) {
          els.cloudMotionPill.textContent = dirLabel ? `● MOTION ${dirLabel}` : '● MOTION';
          els.cloudMotionPill.classList.remove('hidden');
        }
        if (cloudFx.alertTimer) clearTimeout(cloudFx.alertTimer);
        cloudFx.alertTimer = setTimeout(() => {
          if (els.cloudMotionPill) els.cloudMotionPill.classList.add('hidden');
        }, 1800);
      } else if (scorePct === 0 && els.cloudMotionPill) {
        els.cloudMotionPill.classList.add('hidden');
      }
    },
  }
);

const cloudMotionAmplifier = new MotionAmplifier(
  '__cloud_playback__',
  () => els.cloudVideo,
  els.cloudAmpCanvas,
  cloudFx.amp,
  {
    playbackMode: true,
    onMetrics: ({ peakSensorPx }) => {
      if (els.cloudAmpDisp) {
        els.cloudAmpDisp.textContent = formatPhysicalDisplacement(peakSensorPx, cloudFx.amp);
      }
    },
  }
);

function resetCloudFxState() {
  cloudMotionDetector.resetState();
  cloudMotionAmplifier.resetState();
}

function syncCloudFxUi() {
  const m = cloudFx.motion;
  const a = cloudFx.amp;

  els.btnCloudMotion.classList.toggle('active-amber', m.enabled);
  els.btnCloudMotion.textContent = m.enabled ? '👁 Flow On' : '👁 Flow / Motion';
  els.btnCloudMotionPane.classList.toggle('active-amber', m.enabled);
  els.btnCloudMotionPane.textContent = m.enabled ? 'Disable Flow / Motion' : 'Enable Flow / Motion';

  for (const btn of document.querySelectorAll('[data-cloud-mot-opt]')) {
    btn.classList.toggle('active', Boolean(m[btn.dataset.cloudMotOpt]));
  }
  els.cloudMotSens.value = String(m.sensitivity);
  els.cloudMotSensVal.textContent = `${m.sensitivity}%`;

  els.btnCloudAmp.classList.toggle('active-purple', a.enabled);
  els.btnCloudAmp.textContent = a.enabled ? `⚡ Amp ${a.strength}×` : '⚡ Amplify';
  els.btnCloudAmpPane.classList.toggle('active-purple', a.enabled);
  els.btnCloudAmpPane.textContent = a.enabled ? 'Disable Amplify' : 'Enable Amplify';
  const qTag = a.quality === 'sd' ? 'SD' : 'HD';
  els.cloudHudAmp.classList.toggle('hidden', !a.enabled);
  els.cloudHudAmp.textContent =
    a.mode === 'vibration'
      ? `🔬 VIB ${a.strength}× ${qTag}`
      : a.mode === 'warp'
        ? `🌊 WARP ${a.strength}× ${qTag}`
        : `✨ PHASE ${a.strength}× ${qTag}`;

  for (const btn of document.querySelectorAll('[data-cloud-amp-quality]')) {
    btn.classList.toggle('active', btn.dataset.cloudAmpQuality === a.quality);
  }
  for (const btn of document.querySelectorAll('[data-cloud-amp-mode]')) {
    btn.classList.toggle('active-purple', btn.dataset.cloudAmpMode === a.mode);
  }
  if (els.btnCloudVibDim) {
    els.btnCloudVibDim.classList.toggle('hidden', a.mode !== 'vibration');
    els.btnCloudVibDim.classList.toggle('active', a.vibDimBg !== false);
  }
  els.cloudAmpStrength.value = String(a.strength);
  els.cloudAmpStrengthVal.textContent = `${a.strength}×`;
  els.cloudAmpSpeed.value = String(a.speed);
  els.cloudAmpSpeedVal.textContent = formatAmpSpeedLabel(a.speed);
  els.cloudAmpNoiseGate.value = String(a.noiseGate);
  els.cloudAmpNoiseGateVal.textContent = String(a.noiseGate);
  els.cloudAmpSmooth.value = String(a.smooth);
  els.cloudAmpSmoothVal.textContent = formatAmpSmoothLabel(a.smooth);
  if (els.cloudAmpPitch) els.cloudAmpPitch.value = String(a.pitchUm);
  if (els.cloudAmpDist) els.cloudAmpDist.value = String(a.distanceM);
  if (els.cloudAmpFocal) els.cloudAmpFocal.value = String(a.focalMm);

  els.cloudFxPanel.classList.toggle('hidden', !cloudFx.panelOpen);
  els.btnCloudFxPanel.classList.toggle('active', cloudFx.panelOpen);
  refreshActiveClipRowPanel();
}

function syncCloudFxEngines() {
  syncCloudFxUi();
  if (!cloudState.open) {
    cloudMotionDetector.stop();
    cloudMotionAmplifier.stop();
    return;
  }
  cloudMotionDetector.updateConfig(cloudFx.motion);
  cloudMotionAmplifier.updateConfig(cloudFx.amp);
}

const toggleCloudMotion = () => {
  cloudFx.motion.enabled = !cloudFx.motion.enabled;
  if (cloudFx.motion.enabled) cloudFx.panelOpen = true;
  syncCloudFxEngines();
};

const toggleCloudAmp = () => {
  cloudFx.amp.enabled = !cloudFx.amp.enabled;
  if (cloudFx.amp.enabled) cloudFx.panelOpen = true;
  syncCloudFxEngines();
};

els.btnCloudMotion.addEventListener('click', toggleCloudMotion);
els.btnCloudMotionPane.addEventListener('click', toggleCloudMotion);
els.btnCloudAmp.addEventListener('click', toggleCloudAmp);
els.btnCloudAmpPane.addEventListener('click', toggleCloudAmp);
els.btnCloudFxPanel.addEventListener('click', () => {
  cloudFx.panelOpen = !cloudFx.panelOpen;
  syncCloudFxUi();
});

for (const btn of document.querySelectorAll('[data-cloud-mot-opt]')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.cloudMotOpt;
    cloudFx.motion[key] = !cloudFx.motion[key];
    saveCloudFx();
    syncCloudFxEngines();
  });
}

els.cloudMotSens.addEventListener('input', () => {
  cloudFx.motion.sensitivity = Number(els.cloudMotSens.value);
  saveCloudFx();
  syncCloudFxEngines();
});

for (const btn of document.querySelectorAll('[data-cloud-amp-quality]')) {
  btn.addEventListener('click', () => {
    cloudFx.amp.quality = normalizeAmpQuality(btn.dataset.cloudAmpQuality);
    saveCloudFx();
    syncCloudFxEngines();
  });
}

for (const btn of document.querySelectorAll('[data-cloud-amp-mode]')) {
  btn.addEventListener('click', () => {
    cloudFx.amp.mode = btn.dataset.cloudAmpMode;
    cloudFx.amp.enabled = true;
    saveCloudFx();
    syncCloudFxEngines();
  });
}

if (els.btnCloudVibDim) {
  els.btnCloudVibDim.addEventListener('click', () => {
    cloudFx.amp.vibDimBg = cloudFx.amp.vibDimBg === false;
    saveCloudFx();
    syncCloudFxEngines();
  });
}

els.cloudAmpStrength.addEventListener('input', () => {
  cloudFx.amp.strength = Number(els.cloudAmpStrength.value);
  saveCloudFx();
  syncCloudFxEngines();
});

els.cloudAmpSpeed.addEventListener('input', () => {
  cloudFx.amp.speed = Number(els.cloudAmpSpeed.value);
  saveCloudFx();
  syncCloudFxEngines();
});

els.cloudAmpNoiseGate.addEventListener('input', () => {
  cloudFx.amp.noiseGate = Number(els.cloudAmpNoiseGate.value);
  saveCloudFx();
  syncCloudFxEngines();
});

els.cloudAmpSmooth.addEventListener('input', () => {
  cloudFx.amp.smooth = Number(els.cloudAmpSmooth.value);
  saveCloudFx();
  syncCloudFxEngines();
});

for (const [el, key] of [
  [els.cloudAmpPitch, 'pitchUm'],
  [els.cloudAmpDist, 'distanceM'],
  [els.cloudAmpFocal, 'focalMm'],
]) {
  if (!el) continue;
  el.addEventListener('input', () => {
    const v = Number(el.value);
    if (v > 0) {
      cloudFx.amp[key] = v;
      saveCloudFx();
    }
  });
}

els.btnCloudAmpReset.addEventListener('click', () => {
  const wasEnabled = cloudFx.amp.enabled;
  cloudFx.amp = { ...DEFAULT_AMP_PREF, enabled: wasEnabled };
  saveCloudFx();
  syncCloudFxEngines();
});

// Keep Motion Amplification & Optical Flow alive while manually scrubbing the seekbar (even when paused!).
// Large time jumps (> 1.5s) auto-reset temporal baselines inside step()/tick(); clip changes reset on 'emptied'.
function handleCloudVideoSeeked() {
  if (!cloudState.open) return;
  if (cloudFx.amp.enabled) {
    cloudMotionAmplifier.step({ allowPaused: true, force: true });
  }
  if (cloudFx.motion.enabled) {
    cloudMotionDetector.tick({ allowPaused: true });
  }
}
els.cloudVideo.addEventListener('seeked', handleCloudVideoSeeked);
els.cloudVideo.addEventListener('emptied', resetCloudFxState);
syncCloudFxUi();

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
    renderCloudZonesUi();
    loadCloudDates();
  } else {
    els.cloudDeviceCustom.focus();
  }
});

els.cloudDeviceCustom.addEventListener('change', () => {
  cloudState.deviceId = getActiveCloudDeviceId();
  renderCloudZonesUi();
  if (cloudState.deviceId) loadCloudDates();
});

els.cloudDateSelect.addEventListener('change', () => {
  if (els.cloudDateSelect.value) {
    loadCloudClipsForDate(els.cloudDateSelect.value);
  }
});

document.getElementById('btnCloudRefresh').addEventListener('click', () => loadCloudDates(true));
els.btnCloudDownloadDay.addEventListener('click', () => startBulkCloudDownload('day'));
els.btnCloudDownloadAll.addEventListener('click', () => startBulkCloudDownload('all'));
els.btnCloudDlCancel.addEventListener('click', async () => {
  try {
    const { job } = await api('/api/cloud/downloads/cancel', { method: 'POST' });
    handleCloudDownloadStatus(job);
  } catch (err) {
    setCloudError(err.message);
  }
});
els.btnCloudDlDismiss.addEventListener('click', () => {
  if (cloudState.downloadJob && cloudState.downloadJob.id) {
    cloudState.dismissedJobId = cloudState.downloadJob.id;
  }
  els.cloudDlBanner.classList.add('hidden');
});
els.btnCloudToggleViewed.addEventListener('click', () => {
  const clip = findActiveCloudClip();
  if (!clip) return;
  const deviceId = getClipDeviceId(clip);
  if (!deviceId) return;
  setCloudClipViewed(deviceId, clip.id, !clip.viewed);
});
if (els.btnCloudToggleFavorite) {
  els.btnCloudToggleFavorite.addEventListener('click', () => {
    const clip = findActiveCloudClip();
    if (!clip) return;
    setCloudClipFavorite(clip, !clip.favorite);
  });
}

// Wire Analyze Video + On-Video Markers + Selection + CapCut-Style Smart Seekbar
if (els.cloudAnalyzeSens) {
  els.cloudAnalyzeSens.addEventListener('input', () => {
    const val = Math.max(10, Math.min(100, Number(els.cloudAnalyzeSens.value) || 75));
    cloudState.analyzeSensitivity = val;
    try {
      localStorage.setItem(STORAGE_ANALYZE_SENS_KEY, String(val));
    } catch {}
    syncAnalyzeSensitivityUi();
  });
}
if (els.cloudAnalyzeMinSize) {
  els.cloudAnalyzeMinSize.addEventListener('input', () => {
    const sz = Math.max(4, Math.min(64, Math.round((Number(els.cloudAnalyzeMinSize.value) || 10) / 2) * 2));
    cloudState.analyzeMinSize = sz;
    try {
      localStorage.setItem(STORAGE_ANALYZE_MINSIZE_KEY, String(sz));
    } catch {}
    syncAnalyzeSensitivityUi();
  });
}
els.btnCloudAnalyzeSelected.addEventListener('click', () => startCloudVideoAnalysis('selected'));
els.btnCloudAnalyzeDay.addEventListener('click', () => startCloudVideoAnalysis('day'));
els.btnCloudAnalyzeAll.addEventListener('click', () => startCloudVideoAnalysis('all'));
els.btnCloudAnCancel.addEventListener('click', async () => {
  try {
    const { job } = await api('/api/cloud/analysis/cancel', { method: 'POST' });
    handleCloudAnalysisStatus(job);
  } catch (err) {
    setCloudError(err.message);
  }
});
els.btnCloudAnDismiss.addEventListener('click', () => {
  if (cloudState.analysisJob && cloudState.analysisJob.id) {
    cloudState.dismissedAnalysisJobId = cloudState.analysisJob.id;
  }
  els.cloudAnBanner.classList.add('hidden');
});
els.btnCloudAnalysisOverlay.addEventListener('click', toggleTargetLockOverlay);
els.btnCloudTargetLock.addEventListener('click', toggleTargetLockOverlay);
if (els.btnCloudLocalOnly) {
  els.btnCloudLocalOnly.addEventListener('click', () => {
    cloudState.analyzeLocalOnly = !cloudState.analyzeLocalOnly;
    try {
      localStorage.setItem(STORAGE_ANALYZE_LOCAL_ONLY_KEY, cloudState.analyzeLocalOnly ? '1' : '0');
    } catch {}
    syncAnalyzeSensitivityUi();
  });
}

els.btnCloudEditZones.addEventListener('click', () => {
  cloudState.zoneEditMode = !cloudState.zoneEditMode;
  renderCloudZonesUi();
});

for (const btn of document.querySelectorAll('[data-zone-mode]')) {
  btn.addEventListener('click', () => {
    const cfg = getCloudZoneConfig();
    cfg.mode = btn.dataset.zoneMode === 'exclude' ? 'exclude' : 'include';
    saveCloudZoneConfig(cfg);
  });
}

els.btnZonePresetClock.addEventListener('click', () => {
  const cfg = getCloudZoneConfig();
  cfg.mode = 'exclude';
  // Standard V380 top-right digital clock overlay strip (user can still drag/resize to fit exact font size)
  const clockBox = { x: 0.58, y: 0.0, w: 0.42, h: 0.12 };
  const exists = cfg.boxes.some((b) => Math.abs(b.x - clockBox.x) < 0.05 && Math.abs(b.y - clockBox.y) < 0.04);
  if (!exists) cfg.boxes.push(clockBox);
  saveCloudZoneConfig(cfg);
});

els.btnCloudClearZones.addEventListener('click', () => {
  const cfg = getCloudZoneConfig();
  cfg.boxes = [];
  saveCloudZoneConfig(cfg);
});

// Interactive pointer drawing, moving, resizing, and deleting of Hit Boxes directly on the Cloud Playback video
(function initCloudZoneEditor() {
  const ov = els.cloudZoneOverlay;
  if (!ov) return;

  let action = null; // { type: 'draw'|'move'|'resize', idx, startX, startY, origBox }

  const getNormPos = (e) => {
    const r = ov.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width))),
      y: Math.max(0, Math.min(1, (e.clientY - r.top) / Math.max(1, r.height))),
    };
  };

  ov.addEventListener('pointerdown', (e) => {
    if (!cloudState.zoneEditMode || e.button !== 0) return;

    const delBtn = e.target.closest('[data-zone-del]');
    if (delBtn) {
      e.preventDefault();
      e.stopPropagation();
      const idx = Number(delBtn.dataset.zoneDel);
      const cfg = getCloudZoneConfig();
      cfg.boxes.splice(idx, 1);
      saveCloudZoneConfig(cfg);
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    const pt = getNormPos(e);
    const cfg = getCloudZoneConfig();

    const resHandle = e.target.closest('[data-zone-resize]');
    if (resHandle) {
      const idx = Number(resHandle.dataset.zoneResize);
      if (cfg.boxes[idx]) {
        action = { type: 'resize', idx, startX: pt.x, startY: pt.y, origBox: { ...cfg.boxes[idx] } };
        try { ov.setPointerCapture(e.pointerId); } catch {}
        return;
      }
    }

    const boxEl = e.target.closest('.cloud-zone-box');
    if (boxEl && boxEl.dataset.zoneIdx !== undefined) {
      const idx = Number(boxEl.dataset.zoneIdx);
      if (cfg.boxes[idx]) {
        action = { type: 'move', idx, startX: pt.x, startY: pt.y, origBox: { ...cfg.boxes[idx] } };
        try { ov.setPointerCapture(e.pointerId); } catch {}
        return;
      }
    }

    action = { type: 'draw', startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y };
    try { ov.setPointerCapture(e.pointerId); } catch {}
  });

  ov.addEventListener('pointermove', (e) => {
    if (!action) return;
    e.preventDefault();
    const pt = getNormPos(e);

    if (action.type === 'draw') {
      action.curX = pt.x;
      action.curY = pt.y;
      const x = Math.min(action.startX, pt.x);
      const y = Math.min(action.startY, pt.y);
      const w = Math.abs(pt.x - action.startX);
      const h = Math.abs(pt.y - action.startY);
      renderCloudZonesUi({ x, y, w, h });
    } else if (action.type === 'move') {
      const cfg = getCloudZoneConfig();
      const b = cfg.boxes[action.idx];
      if (!b) return;
      const dx = pt.x - action.startX;
      const dy = pt.y - action.startY;
      b.x = Math.max(0, Math.min(1 - action.origBox.w, action.origBox.x + dx));
      b.y = Math.max(0, Math.min(1 - action.origBox.h, action.origBox.y + dy));
      saveCloudZoneConfig(cfg);
    } else if (action.type === 'resize') {
      const cfg = getCloudZoneConfig();
      const b = cfg.boxes[action.idx];
      if (!b) return;
      b.w = Math.max(0.04, Math.min(1 - action.origBox.x, action.origBox.w + (pt.x - action.startX)));
      b.h = Math.max(0.04, Math.min(1 - action.origBox.y, action.origBox.h + (pt.y - action.startY)));
      saveCloudZoneConfig(cfg);
    }
  });

  const endZoneAction = (e) => {
    if (!action) return;
    if (action.type === 'draw') {
      const x = Math.min(action.startX, action.curX);
      const y = Math.min(action.startY, action.curY);
      const w = Math.abs(action.curX - action.startX);
      const h = Math.abs(action.curY - action.startY);
      if (w >= 0.03 && h >= 0.03) {
        const cfg = getCloudZoneConfig();
        cfg.boxes.push({ x, y, w, h });
        saveCloudZoneConfig(cfg);
      } else {
        renderCloudZonesUi();
      }
    }
    action = null;
    try { ov.releasePointerCapture(e.pointerId); } catch {}
  };
  ov.addEventListener('pointerup', endZoneAction);
  ov.addEventListener('pointercancel', endZoneAction);
})();
els.btnCloudSelectFiltered.addEventListener('click', () => {
  const filtered = getFilteredCloudClips();
  const allSelected = filtered.length > 0 && filtered.every((c) => cloudState.selectedClipIds.has(c.id));
  if (allSelected) {
    for (const c of filtered) cloudState.selectedClipIds.delete(c.id);
  } else {
    for (const c of filtered) cloudState.selectedClipIds.add(c.id);
  }
  updateCloudSelectionButtons();
  renderCloudClipList();
});
els.btnCloudClearSelection.addEventListener('click', () => {
  cloudState.selectedClipIds.clear();
  updateCloudSelectionButtons();
  renderCloudClipList();
});

// CapCut Smart Seekbar wiring
els.btnTrackPlayPause.addEventListener('click', () => {
  if (!els.cloudVideo || !els.cloudVideo.src) return;
  if (els.cloudVideo.paused) els.cloudVideo.play().catch(() => {});
  else els.cloudVideo.pause();
});
els.btnTrackPrevMove.addEventListener('click', () => jumpToCloudMovement(-1));
els.btnTrackNextMove.addEventListener('click', () => jumpToCloudMovement(1));
els.btnTrackZoomOut.addEventListener('click', () => setSmartTrackZoom(cloudState.trackZoom / 1.5));
els.btnTrackZoomIn.addEventListener('click', () => setSmartTrackZoom(cloudState.trackZoom * 1.5));
els.btnTrackZoomFit.addEventListener('click', () => setSmartTrackZoom(1));
els.trackZoomSlider.addEventListener('input', () => setSmartTrackZoom(Number(els.trackZoomSlider.value) || 1));

els.cloudVideo.addEventListener('loadedmetadata', () => {
  setSmartTrackZoom(cloudState.trackZoom);
  renderSmartTrackRuler();
  renderSmartTrackMarkers();
  updateSmartTrackPlayhead(els.cloudVideo.currentTime || 0, getEffectiveVideoDuration(), false);
  refreshActiveClipRowPanel();
});
els.cloudVideo.addEventListener('play', () => {
  if (els.btnTrackPlayPause) els.btnTrackPlayPause.textContent = '⏸';
  updateActiveRowPlaybackProgress(els.cloudVideo.currentTime || 0, getEffectiveVideoDuration(), true);
});
els.cloudVideo.addEventListener('pause', () => {
  if (els.btnTrackPlayPause) els.btnTrackPlayPause.textContent = '▶';
  updateActiveRowPlaybackProgress(els.cloudVideo.currentTime || 0, getEffectiveVideoDuration(), false);
});
if (els.cloudClipTitle) {
  els.cloudClipTitle.addEventListener('click', scrollToActiveCloudClip);
}

// CapCut-style pointer scrub & wheel-scroll scrubbing (Zoomed in = smoother/slower, Zoomed out = faster!)
(function initSmartTrackInteractions() {
  const vp = els.cloudTrackViewport;
  const inner = els.cloudTrackInner;
  if (!vp || !inner) return;

  const timeFromPointer = (clientX) => {
    const dur = getEffectiveVideoDuration();
    if (!dur) return 0;
    const rect = inner.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * dur;
  };

  vp.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.track-move-seg')) return;
    if (!getEffectiveVideoDuration()) return;
    cloudState.trackDragging = true;
    try { vp.setPointerCapture(e.pointerId); } catch {}
    seekCloudVideoSmooth(timeFromPointer(e.clientX));
  });

  vp.addEventListener('pointermove', (e) => {
    if (!cloudState.trackDragging) return;
    seekCloudVideoSmooth(timeFromPointer(e.clientX));
  });

  const endTrackDrag = (e) => {
    if (!cloudState.trackDragging) return;
    cloudState.trackDragging = false;
    try { vp.releasePointerCapture(e.pointerId); } catch {}
  };
  vp.addEventListener('pointerup', endTrackDrag);
  vp.addEventListener('pointercancel', endTrackDrag);

  vp.addEventListener(
    'wheel',
    (e) => {
      const dur = getEffectiveVideoDuration();
      if (!dur) return;
      e.preventDefault();

      // Ctrl+Wheel (or trackpad pinch) zooms the CapCut track in/out anchored at cursor!
      if (e.ctrlKey || e.metaKey) {
        const rect = inner.getBoundingClientRect();
        const anchorRatio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
        const factor = e.deltaY < 0 ? 1.35 : 1 / 1.35;
        setSmartTrackZoom(cloudState.trackZoom * factor, anchorRatio);
        return;
      }

      // Scrolling over the track scrubs playback smoothly:
      //  - Zoomed out (1x) -> fast scrubbing across the clip
      //  - Zoomed in (8x..24x) -> ultra-smooth slow frame-by-frame scrubbing!
      const rawDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (rawDelta === 0) return;
      const notches = Math.max(-3, Math.min(3, rawDelta / 100));
      const baseStepSec = Math.max(0.4, Math.min(4.0, dur / 22));
      const scaledStepSec = baseStepSec / Math.max(1, cloudState.trackZoom);
      const curT =
        cloudState.trackScrubPendingTime !== null
          ? cloudState.trackScrubPendingTime
          : els.cloudVideo.currentTime || 0;
      seekCloudVideoSmooth(curT + notches * scaledStepSec);
    },
    { passive: false }
  );
})();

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
    updateFavoritesTabUi();
    if (cloudState.typeFilter === 'favorites') {
      loadCloudFavorites();
    }
    renderCloudClipList();
    updateCloudSelectionButtons();
  });
}

for (const btn of document.querySelectorAll('[data-fav-scope]')) {
  btn.addEventListener('click', () => {
    cloudState.favoritesScope = btn.dataset.favScope === 'all' ? 'all' : 'camera';
    cloudState.visibleLimit = 200;
    updateFavoritesTabUi();
    loadCloudFavorites();
  });
}

for (const chip of document.querySelectorAll('[data-cloud-status-filter]')) {
  chip.addEventListener('click', () => {
    const key = chip.dataset.cloudStatusFilter;
    const next = cloudState.statusFilter === key ? 'all' : key;
    cloudState.statusFilter = next;
    for (const c of document.querySelectorAll('[data-cloud-status-filter]')) {
      c.classList.toggle('active', c.dataset.cloudStatusFilter === next);
    }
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
  const activeDev = cloudState.activeClipDeviceId || getActiveCloudDeviceId();
  const idx = filtered.findIndex(
    (c) => c.id === cloudState.activeClipId && (!activeDev || getClipDeviceId(c) === activeDev)
  );
  if (idx !== -1 && idx + 1 < filtered.length) {
    playCloudClip(filtered[idx + 1]);
  }
});

els.btnCloudNext.addEventListener('click', () => {
  const filtered = getFilteredCloudClips();
  const activeDev = cloudState.activeClipDeviceId || getActiveCloudDeviceId();
  const idx = filtered.findIndex(
    (c) => c.id === cloudState.activeClipId && (!activeDev || getClipDeviceId(c) === activeDev)
  );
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
    refreshActiveClipRowPanel();
  });
}

els.btnCloudAutoNext.addEventListener('click', () => {
  cloudState.autoNext = !cloudState.autoNext;
  els.btnCloudAutoNext.classList.toggle('active-green', cloudState.autoNext);
  els.btnCloudAutoNext.textContent = cloudState.autoNext ? 'Auto-Next: On' : 'Auto-Next: Off';
});

els.cloudVideo.addEventListener('ended', () => {
  updateActiveRowPlaybackProgress(getEffectiveVideoDuration(), getEffectiveVideoDuration(), false);
  if (!cloudState.autoNext || !cloudState.open) return;
  const filtered = getFilteredCloudClips();
  const activeDev = cloudState.activeClipDeviceId || getActiveCloudDeviceId();
  const idx = filtered.findIndex(
    (c) => c.id === cloudState.activeClipId && (!activeDev || getClipDeviceId(c) === activeDev)
  );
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
els.soundSourceBadge.addEventListener('click', () => {
  const targetId = state.topSoundCameraId;
  if (!targetId) return;
  if (state.maximizedCamId && state.maximizedCamId !== targetId) {
    setCameraMaximized(null);
  }
  if (state.minimizedCams.has(targetId)) {
    setCameraMinimized(targetId, false);
  }
  selectCamera(targetId);
  const card = els.grid.querySelector(`[data-cam-id="${targetId}"]`);
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    showCardToast(targetId, '🔊 Active Sound Source');
  }
});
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
els.btnVerticalTabs.addEventListener('click', () => setVerticalTabsEnabled(!state.vtabsEnabled));
els.btnVtabRestoreAll.addEventListener('click', restoreAllMinimizedCams);
document.getElementById('btnRestoreAllEmpty').addEventListener('click', restoreAllMinimizedCams);
els.btnDetectWebcams.addEventListener('click', () => detectLocalWebcams(true));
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
    state.gridLayout = btn.dataset.layout;
    if (state.maximizedCamId) setCameraMaximized(null);
    else applyGridLayoutClass();
  });
}

els.cameraForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  els.formError.classList.add('hidden');

  const editId = els.editCameraId.value;
  const proto = els.camProtocol.value;
  const selectedWebcamOpt = els.camWebcamDevice.selectedOptions && els.camWebcamDevice.selectedOptions[0];
  const payload = {
    name: els.camName.value.trim(),
    protocol: proto,
    qrCode: els.qrInput.value.trim(),
    deviceId: els.camDeviceId.value.trim(),
    ip: els.camIp.value.trim(),
    rtspUrl: els.camRtspUrl.value.trim(),
    webcamDeviceId: proto === 'webcam' ? els.camWebcamDevice.value : '',
    webcamLabel: proto === 'webcam' && selectedWebcamOpt ? selectedWebcamOpt.textContent : '',
    webcamResolution: proto === 'webcam' ? els.camWebcamRes.value : '720p',
    port: Number(els.camPort.value) || (proto === 'rtsp' ? 554 : 8800),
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
    (cloudState.open && !cloudState.minimized && els.cloudModal.contains(document.activeElement)) ||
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
    const anyModalOpen =
      (cloudState.open && !cloudState.minimized && els.cloudModal.contains(document.activeElement)) ||
      !els.cameraModal.classList.contains('hidden') ||
      !els.discoverModal.classList.contains('hidden') ||
      !els.motionModal.classList.contains('hidden');
    if (cloudState.open && !cloudState.minimized && els.cloudModal.contains(document.activeElement)) {
      closeCloudModal();
    }
    closeCameraModal();
    els.discoverModal.classList.add('hidden');
    els.motionModal.classList.add('hidden');
    if (!anyModalOpen && state.maximizedCamId) {
      setCameraMaximized(null);
    }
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
setVerticalTabsEnabled(state.vtabsEnabled);
checkHealth();
loadMotionEvents();
connectWs();
