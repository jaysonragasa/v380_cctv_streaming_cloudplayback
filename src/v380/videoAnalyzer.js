'use strict';

const fs = require('fs');
const { spawn } = require('child_process');

const WORK_W = 320;
const WORK_H = 180;
const SAMPLE_FPS = 15; // 0.067s/frame — matches native V380 15-16fps so brief 0.25s flying orbs hit 2-6 frames!
const SYM_LAG = 6;     // 0.40s symmetric 3-frame lookback & lookahead (kills I-frame jumps, clock ticks & ghosts!)
const RING_LEN = 54;   // 3.60s rolling history (supports 3-tap median up to 3.0s behind cIdx + 0.40s lookahead)
const ANALYZER_VERSION = 4; // Bump when algorithm changes so old cached day/all results auto-refresh!

function normalizeMinSize(minSize) {
  const n = Number(minSize);
  if (Number.isFinite(n) && n > 0) {
    return Math.max(4, Math.min(64, Math.round(n)));
  }
  return 10; // Default 10x10 px minimum moving object size (filters tiny dust/noise specks)
}

function normalizeSensitivity(sensitivity) {
  if (typeof sensitivity === 'number' && Number.isFinite(sensitivity)) {
    return Math.max(10, Math.min(100, Math.round(sensitivity)));
  }
  const s = String(sensitivity || '').trim().toLowerCase();
  if (s === 'ultra') return 85;
  if (s === 'high') return 60;
  if (s === 'normal') return 35;
  const parsed = Number(s);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.max(10, Math.min(100, Math.round(parsed)));
  }
  return 75;
}

/**
 * Map a continuous 10..100 sensitivity slider to detection thresholds:
 *  - 10..35%: strict / clear movement (people, vehicles, bright objects)
 *  - 40..70%: subtle movement (flying insects, distant motion, shadows)
 *  - 75..100%: ultra-sensitive (very faint, slow-drifting orbs & tiny insects)
 */
function getSensitivityProfile(sensitivity) {
  const level = normalizeSensitivity(sensitivity);
  const t = (level - 10) / 90; // 0.0 .. 1.0
  return {
    level,
    pixelThresh: +(21.0 - t * 15.0).toFixed(2),   // 21.0 (10%) -> 6.0 (100%)
    shortThresh: +(22.0 - t * 15.0).toFixed(2),   // 22.0 (10%) -> 7.0 (100%)
    symThresh: +(16.5 - t * 11.8).toFixed(2),     // 16.5 (10%) -> 7.98 (75%) -> 4.7 (100%) — I-frame & clock immune!
    minClusterCells: t >= 0.55 ? 1 : t >= 0.30 ? 2 : 3,
    minPersistFrames: t >= 0.35 ? 2 : 3,
    scoreScale: +(1.2 + t * 1.1).toFixed(2),
  };
}

function normalizeZones(zones) {
  if (!Array.isArray(zones)) return [];
  const out = [];
  for (const z of zones) {
    if (!z || typeof z !== 'object') continue;
    const x = Math.max(0, Math.min(1, Number(z.x) || 0));
    const y = Math.max(0, Math.min(1, Number(z.y) || 0));
    const w = Math.max(0, Math.min(1 - x, Number(z.w) || 0));
    const h = Math.max(0, Math.min(1 - y, Number(z.h) || 0));
    if (w >= 0.015 && h >= 0.015) {
      out.push({
        x: +x.toFixed(4),
        y: +y.toFixed(4),
        w: +w.toFixed(4),
        h: +h.toFixed(4),
      });
    }
    if (out.length >= 16) break;
  }
  return out;
}

function buildZoneFingerprint(zones, zoneMode) {
  const clean = normalizeZones(zones);
  if (clean.length === 0) return 'full';
  const mode = zoneMode === 'exclude' ? 'exclude' : 'include';
  return `${mode}:${clean.map((z) => `${z.x},${z.y},${z.w},${z.h}`).join(';')}`;
}

function buildRoiMask(zones, zoneMode) {
  const clean = normalizeZones(zones);
  if (clean.length === 0) return null; // null = full frame active
  const isExclude = zoneMode === 'exclude';
  const mask = new Uint8Array(WORK_W * WORK_H);
  mask.fill(isExclude ? 1 : 0);
  const fillVal = isExclude ? 0 : 1;

  for (const z of clean) {
    const x0 = Math.max(0, Math.floor(z.x * WORK_W));
    const y0 = Math.max(0, Math.floor(z.y * WORK_H));
    const x1 = Math.min(WORK_W, Math.ceil((z.x + z.w) * WORK_W));
    const y1 = Math.min(WORK_H, Math.ceil((z.y + z.h) * WORK_H));
    for (let y = y0; y < y1; y++) {
      const row = y * WORK_W;
      for (let x = x0; x < x1; x++) {
        mask[row + x] = fillVal;
      }
    }
  }
  return mask;
}

/**
 * Separable O(N) sliding-window box average (used to subtract smooth local wall illumination/IR flicker
 * so flat wall brightness gradients vanish while compact insects, orbs, and real moving edges pop out cleanly).
 */
function boxAverageSeparable(src, tmp, dst, w, h, radius) {
  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    let cnt = 0;
    for (let x = 0; x <= radius && x < w; x++) {
      acc += src[row + x];
      cnt += 1;
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc / cnt;
      const addX = x + radius + 1;
      const remX = x - radius;
      if (addX < w) {
        acc += src[row + addX];
        cnt += 1;
      }
      if (remX >= 0) {
        acc -= src[row + remX];
        cnt -= 1;
      }
    }
  }
  // Vertical pass
  for (let x = 0; x < w; x++) {
    let acc = 0;
    let cnt = 0;
    for (let y = 0; y <= radius && y < h; y++) {
      acc += tmp[y * w + x];
      cnt += 1;
    }
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = acc / cnt;
      const addY = y + radius + 1;
      const remY = y - radius;
      if (addY < h) {
        acc += tmp[addY * w + x];
        cnt += 1;
      }
      if (remY >= 0) {
        acc -= tmp[remY * w + x];
        cnt -= 1;
      }
    }
  }
}

/**
 * Decode an MP4 file into a stream of 240x135 8-bit grayscale frames at 4 fps via FFmpeg
 * and analyze for BOTH fast moving objects (flying insects, people) and ultra-slow drifting objects (orbs).
 *
 * Uses a rolling multi-horizon frame ring buffer (0.25s, 1.25s, 3.0s) + wide local-illumination subtraction
 * so smooth brightness/IR shifts on blank walls NEVER freeze or hijack the target lock.
 */
function analyzeVideoFile(
  mp4Path,
  { ffmpegPath = 'ffmpeg', sensitivity = 75, minSize = 10, zones = [], zoneMode = 'include', abortSignal = null } = {}
) {
  return new Promise((resolve, reject) => {
    if (!mp4Path || !fs.existsSync(mp4Path)) {
      return reject(new Error('Video file not found for analysis'));
    }

    const profile = getSensitivityProfile(sensitivity);
    const cleanMinSize = normalizeMinSize(minSize);
    // Min size is expressed in 640x360 reference pixels -> scale by 0.5 into 320x180 working resolution
    const minWorkDim = cleanMinSize * 0.5;
    const minBlobAreaPx = Math.max(3, Math.round(minWorkDim * minWorkDim * 0.62));
    const minBlobSpanWork = Math.max(1.8, minWorkDim * 0.85);
    const minBlobMinorWork = Math.max(2, Math.floor(minWorkDim * 0.5));
    const cleanZones = normalizeZones(zones);
    const cleanZoneMode = zoneMode === 'exclude' ? 'exclude' : 'include';
    const roiMask = buildRoiMask(cleanZones, cleanZoneMode);
    let roiPixelCount = WORK_W * WORK_H;
    if (roiMask) {
      roiPixelCount = 0;
      for (let i = 0; i < roiMask.length; i++) if (roiMask[i]) roiPixelCount += 1;
    }
    const frameBytes = WORK_W * WORK_H;
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-threads', '2',
      '-i', mp4Path,
      '-vf', `fps=${SAMPLE_FPS},scale=${WORK_W}:${WORK_H}:flags=area,format=gray`,
      '-f', 'rawvideo',
      '-pix_fmt', 'gray',
      'pipe:1',
    ];

    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      try { proc.kill('SIGKILL'); } catch {}
    };
    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return reject(new Error('Analysis aborted'));
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    // Rolling ring buffer of normalized frames (54 frames = 3.60s @ 15fps)
    const ring = Array.from({ length: RING_LEN }, () => new Float32Array(frameBytes));
    const curNorm = new Float32Array(frameBytes);
    const bgRef = new Float32Array(frameBytes);
    const gradMap = new Float32Array(frameBytes);
    const noiseFloor = new Float32Array(frameBytes);
    const signedShort = new Float32Array(frameBytes);
    const signedBg = new Float32Array(frameBytes);
    const signedSymPrev = new Float32Array(frameBytes);
    const signedSymNext = new Float32Array(frameBytes);
    // 4x downsampled (80x45) coarse illumination buffers -> 16x faster r=22 smooth lighting subtraction!
    const CW = WORK_W >> 2; // 80
    const CH = WORK_H >> 2; // 45
    const coarseIn = new Float32Array(CW * CH);
    const coarseTmp = new Float32Array(CW * CH);
    const coarseOut = new Float32Array(CW * CH);
    const cleanBg = new Float32Array(frameBytes);
    const cleanSymPrev = new Float32Array(frameBytes);
    const cleanSymNext = new Float32Array(frameBytes);
    const smoothBg = new Float32Array(frameBytes);
    const smoothSymPrev = new Float32Array(frameBytes);
    const smoothSymNext = new Float32Array(frameBytes);

    // Pixel-level same-polarity connected-component buffers (prevents disconnected ghost/trail merging!)
    const pxSign = new Uint8Array(frameBytes); // 0 = inactive, 1 = brightened (+), 2 = darkened (-)
    const pxVisited = new Uint8Array(frameBytes);
    const floodStack = new Int32Array(frameBytes);

    let frameIdx = 0; // total decoded frames ingested into ring
    let refStd = 0;
    let leftover = Buffer.alloc(0);
    // Multi-target spatial tracks: keeps stationary wall/clock shimmer strictly isolated from real moving insects/orbs
    const allTracks = [];
    const activeTracks = [];

    // Signed 3x3 box smoothing: opposite-sign H.264 I-frame ringing on fine textures (lace curtains, text)
    // cancels out to ~0, while coherent moving orbs/insects (same sign across 3x3) remain full strength!
    const boxSmooth3x3Signed = (src, dst) => {
      for (let y = 1; y < WORK_H - 1; y++) {
        const r0 = (y - 1) * WORK_W;
        const r1 = y * WORK_W;
        const r2 = (y + 1) * WORK_W;
        for (let x = 1; x < WORK_W - 1; x++) {
          dst[r1 + x] =
            (src[r0 + x - 1] + src[r0 + x] + src[r0 + x + 1] +
             src[r1 + x - 1] + src[r1 + x] + src[r1 + x + 1] +
             src[r2 + x - 1] + src[r2 + x] + src[r2 + x + 1]) / 9;
        }
      }
    };

    const removeLocalIllumination = (signedDiff, signedOut) => {
      // Robust Huber-clamped r=22px (~88px in 720p) local lighting shift removal computed on 4x coarse grid (80x45, r=5):
      // Smooth 44x44px lighting shifts are virtually identical while running ~16x faster per frame!
      for (let cy = 0; cy < CH; cy++) {
        const y0 = cy << 2;
        const cRow = cy * CW;
        for (let cx = 0; cx < CW; cx++) {
          const x0 = cx << 2;
          let acc = 0;
          for (let dy = 0; dy < 4; dy++) {
            const r = (y0 + dy) * WORK_W + x0;
            let d = signedDiff[r]; acc += d > 22 ? 22 : d < -22 ? -22 : d;
            d = signedDiff[r + 1]; acc += d > 22 ? 22 : d < -22 ? -22 : d;
            d = signedDiff[r + 2]; acc += d > 22 ? 22 : d < -22 ? -22 : d;
            d = signedDiff[r + 3]; acc += d > 22 ? 22 : d < -22 ? -22 : d;
          }
          coarseIn[cRow + cx] = acc * 0.0625;
        }
      }
      boxAverageSeparable(coarseIn, coarseTmp, coarseOut, CW, CH, 5);
      for (let y = 0; y < WORK_H; y++) {
        const row = y * WORK_W;
        const cRow = (y >> 2) * CW;
        if (roiMask) {
          for (let x = 0; x < WORK_W; x++) {
            const idx = row + x;
            signedOut[idx] = roiMask[idx] ? signedDiff[idx] - coarseOut[cRow + (x >> 2)] : 0;
          }
        } else {
          for (let x = 0; x < WORK_W; x++) {
            const idx = row + x;
            signedOut[idx] = signedDiff[idx] - coarseOut[cRow + (x >> 2)];
          }
        }
      }
    };

    /**
     * Analyze frame `cIdx` once its `SYM_LAG` lookahead frame is available in `ring` (or at EOF).
     * Combines two complementary channels:
     *  1. 3-Frame Symmetric Channel (`cur - prevSym` AND `cur - nextSym` same sign):
     *     Mathematically cancels H.264 I-frame step shifts, digital clock ticks, and vacated-trail ghosts
     *     to ZERO — so fast orbs flying right across patterned lace curtains shine at 100% full strength!
     *  2. 3-Tap Temporal Median Channel (`cur - median(t-1s, t-2s, t-3s)`):
     *     Catches ultra-slow drifting orbs that linger over pixels longer than 0.40s while staying ghost-free.
     */
    let lastGradIdx = -99;
    const bgCandGate = profile.pixelThresh * 0.72;
    const symCandGate = profile.symThresh * 0.35;

    const analyzeCenterFrame = (cIdx, hasLookahead) => {
      if (cIdx <= 0) return;
      const t = +(cIdx / SAMPLE_FPS).toFixed(3);
      const cur = ring[cIdx % RING_LEN];

      const shortLag = Math.min(cIdx, 3); // ~0.20s instantaneous velocity reference
      const shortRef = ring[(cIdx - shortLag) % RING_LEN];
      const l1 = Math.min(cIdx, SAMPLE_FPS);       // 1.0s
      const l2 = Math.min(cIdx, SAMPLE_FPS * 2);   // 2.0s
      const l3 = Math.min(cIdx, SAMPLE_FPS * 3);   // 3.0s
      const r1 = ring[(cIdx - l1) % RING_LEN];
      const r2 = ring[(cIdx - l2) % RING_LEN];
      const r3 = ring[(cIdx - l3) % RING_LEN];

      const useSym = hasLookahead && cIdx >= SYM_LAG;
      const symPrevRef = useSym ? ring[(cIdx - SYM_LAG) % RING_LEN] : null;
      const symNextRef = useSym ? ring[(cIdx + SYM_LAG) % RING_LEN] : null;

      let bgCand = 0;
      let symCand = 0;
      for (let i = 0; i < frameBytes; i++) {
        if (roiMask && !roiMask[i]) {
          bgRef[i] = 128;
          signedShort[i] = 0;
          signedBg[i] = 0;
          if (useSym) {
            signedSymPrev[i] = 0;
            signedSymNext[i] = 0;
          }
          continue;
        }
        const a = r1[i];
        const b = r2[i];
        const c = r3[i];
        const med = a < b ? (b < c ? b : a < c ? c : a) : (a < c ? a : b < c ? c : b);
        bgRef[i] = med;

        const cv = cur[i];
        const ds = cv - shortRef[i];
        signedShort[i] = ds;
        const dbg = cv - med;
        signedBg[i] = dbg;
        if (dbg > bgCandGate || dbg < -bgCandGate) bgCand += 1;

        if (useSym) {
          const dp = cv - symPrevRef[i];
          const dn = cv - symNextRef[i];
          signedSymPrev[i] = dp;
          signedSymNext[i] = dn;
          if ((dp > symCandGate && dn > symCandGate) || (dp < -symCandGate && dn < -symCandGate)) {
            symCand += 1;
          }
        }

        const ads = ds < 0 ? -ds : ds;
        if (ads < 12) {
          noiseFloor[i] = noiseFloor[i] * 0.94 + ads * 0.06;
        }
      }

      // Fast-path: on quiet frames with fewer candidate pixels than minBlobAreaPx, skip heavy blur & clustering!
      const runSym = useSym && symCand >= minBlobAreaPx;
      const runBg = bgCand >= minBlobAreaPx;
      if (!runSym && !runBg) {
        for (let i = activeTracks.length - 1; i >= 0; i--) {
          if (t - activeTracks[i].lastT > 1.0) activeTracks.splice(i, 1);
        }
        return;
      }

      if (runBg) {
        // Local spatial edge gradient of median background (refreshed every 8 frames = ~0.5s)
        if (cIdx - lastGradIdx >= 8) {
          lastGradIdx = cIdx;
          for (let y = 1; y < WORK_H - 1; y++) {
            const row = y * WORK_W;
            for (let x = 1; x < WORK_W - 1; x++) {
              const idx = row + x;
              const gx = bgRef[idx + 1] - bgRef[idx - 1];
              const gy = bgRef[idx + WORK_W] - bgRef[idx - WORK_W];
              const agx = gx < 0 ? -gx : gx;
              const agy = gy < 0 ? -gy : gy;
              gradMap[idx] = agx > agy ? agx : agy;
            }
          }
        }
        removeLocalIllumination(signedBg, cleanBg);
        boxSmooth3x3Signed(cleanBg, smoothBg);
      }

      if (runSym) {
        removeLocalIllumination(signedSymPrev, cleanSymPrev);
        removeLocalIllumination(signedSymNext, cleanSymNext);
        boxSmooth3x3Signed(cleanSymPrev, smoothSymPrev);
        boxSmooth3x3Signed(cleanSymNext, smoothSymNext);
      }

      // Build dual-channel foreground pixel polarity mask (symFast OR slowBg)
      pxSign.fill(0);
      pxVisited.fill(0);

      let activePxCount = 0;
      for (let y = 1; y < WORK_H - 1; y++) {
        const row = y * WORK_W;
        for (let x = 1; x < WORK_W - 1; x++) {
          const idx = row + x;
          if (roiMask && !roiMask[idx]) continue;
          const nf = noiseFloor[idx];

          // Channel 1: 3-frame symmetric fast-motion detector (zero edgeTol blind spot over lace curtains!)
          // Raw floor at 0.42x kills 3x3 halo fringes (where raw ~ 0) without fracturing translucent orbs over textured surfaces!
          let symSign = 0;
          if (runSym) {
            const symTh = Math.max(profile.symThresh, nf * 2.1 + 2.2);
            const sp = smoothSymPrev[idx];
            const sn = smoothSymNext[idx];
            const rp = cleanSymPrev[idx];
            const rn = cleanSymNext[idx];
            if (sp > symTh && sn > symTh && rp > symTh * 0.42 && rn > symTh * 0.42) {
              symSign = 1;
            } else if (sp < -symTh && sn < -symTh && rp < -symTh * 0.42 && rn < -symTh * 0.42) {
              symSign = 2;
            }
          }

          if (symSign) {
            pxSign[idx] = symSign;
            activePxCount += 1;
            continue;
          }

          // Channel 2: 3-tap median slow-drift background detector (catches ultra-slow drifting orbs!)
          if (runBg) {
            const edgeTol = Math.min(10.0, gradMap[idx] * 0.10);
            const pxLThresh = Math.max(profile.pixelThresh, nf * 2.4 + 2.4) + edgeTol;
            const sBg = smoothBg[idx];
            const rBg = cleanBg[idx];
            const aSBg = sBg < 0 ? -sBg : sBg;
            const aRBg = rBg < 0 ? -rBg : rBg;
            if (aSBg > pxLThresh && aRBg > pxLThresh && (sBg >= 0) === (rBg >= 0)) {
              pxSign[idx] = sBg >= 0 ? 1 : 2;
              activePxCount += 1;
            }
          }
        }
      }

      // Skip global camera shake / sudden IR day-night switch (> 62% of active ROI changed simultaneously)
      const isGlobalFlash = roiPixelCount > 500 && activePxCount > roiPixelCount * 0.62;

      // Exact same-polarity pixel-level 8-connected components (accurate N x N px size gating!)
      const frameBlobs = [];
      if (!isGlobalFlash && activePxCount >= minBlobAreaPx) {
        for (let y = 1; y < WORK_H - 1; y++) {
          const row = y * WORK_W;
          for (let x = 1; x < WORK_W - 1; x++) {
            const startIdx = row + x;
            const sign = pxSign[startIdx];
            if (!sign || pxVisited[startIdx]) continue;

            let sp = 0;
            floodStack[sp++] = startIdx;
            pxVisited[startIdx] = 1;

            let bMinPxX = x, bMaxPxX = x, bMinPxY = y, bMaxPxY = y;
            let sumX = 0, sumY = 0, sumW = 0;
            let peakLong = 0, peakShort = 0, peakSym = 0, areaPx = 0;

            while (sp > 0) {
              const curP = floodStack[--sp];
              const cx = curP % WORK_W;
              const cy = (curP / WORK_W) | 0;
              const slRaw = runBg ? smoothBg[curP] : 0;
              // Compute local 3x3 signed velocity on-demand ONLY for active pixels inside detected blobs!
              const ssRaw =
                (signedShort[curP - WORK_W - 1] + signedShort[curP - WORK_W] + signedShort[curP - WORK_W + 1] +
                 signedShort[curP - 1] + signedShort[curP] + signedShort[curP + 1] +
                 signedShort[curP + WORK_W - 1] + signedShort[curP + WORK_W] + signedShort[curP + WORK_W + 1]) / 9;
              const sl = slRaw < 0 ? -slRaw : slRaw;
              const ss = ssRaw < 0 ? -ssRaw : ssRaw;
              let sy = 0;
              if (runSym) {
                const aP = smoothSymPrev[curP];
                const aN = smoothSymNext[curP];
                if ((aP > 0 && aN > 0) || (aP < 0 && aN < 0)) {
                  const ap = aP < 0 ? -aP : aP;
                  const an = aN < 0 ? -aN : aN;
                  sy = ap < an ? ap : an;
                }
              }
              const sig = sy > sl ? sy : sl;
              const w = Math.max(1, ss * 1.3 + sig);
              sumX += (cx + 0.5) * w;
              sumY += (cy + 0.5) * w;
              sumW += w;
              if (cx < bMinPxX) bMinPxX = cx;
              if (cx > bMaxPxX) bMaxPxX = cx;
              if (cy < bMinPxY) bMinPxY = cy;
              if (cy > bMaxPxY) bMaxPxY = cy;
              if (sig > peakLong) peakLong = sig;
              if (ss > peakShort) peakShort = ss;
              if (sy > peakSym) peakSym = sy;
              areaPx += 1;

              // Radius-2 same-polarity bridging: reconnects translucent orbs split by a 1px dark lace/shelf crack
              // without merging opposite-polarity trails or inflating isolated tiny specks!
              for (let dy = -2; dy <= 2; dy++) {
                const ny = cy + dy;
                if (ny < 1 || ny >= WORK_H - 1) continue;
                const nrow = ny * WORK_W;
                for (let dx = -2; dx <= 2; dx++) {
                  const nx = cx + dx;
                  if (nx < 1 || nx >= WORK_W - 1) continue;
                  const ni = nrow + nx;
                  if (pxSign[ni] === sign && !pxVisited[ni]) {
                    pxVisited[ni] = 1;
                    floodStack[sp++] = ni;
                  }
                }
              }
            }

            const blobPxW = bMaxPxX - bMinPxX + 1;
            const blobPxH = bMaxPxY - bMinPxY + 1;
            const blobSpanWork = Math.max(blobPxW, blobPxH);
            const blobMinorWork = Math.min(blobPxW, blobPxH);
            const meetsSizeGate =
              areaPx >= minBlobAreaPx &&
              blobSpanWork >= minBlobSpanWork &&
              blobMinorWork >= minBlobMinorWork;

            if (meetsSizeGate) {
              const effShort = peakSym > peakShort ? peakSym : peakShort;
              const activeMotionBonus = effShort >= profile.symThresh ? effShort * 1.25 : 0;
              const compactnessBonus = areaPx <= 1800 ? 1.0 : Math.max(0.45, 1800 / areaPx);
              const priority = (peakLong * 0.72 + activeMotionBonus) * compactnessBonus;
              const blobScore = Math.min(
                100,
                +((peakLong * 0.55 + effShort * 0.55) * profile.scoreScale * 0.55 + Math.min(18, Math.sqrt(areaPx) * 0.75)).toFixed(1)
              );
              const cxNorm = (sumX / sumW) / WORK_W;
              const cyNorm = (sumY / sumW) / WORK_H;
              const padX = 0.022;
              const padY = 0.032;
              const bx = Math.max(0, bMinPxX / WORK_W - padX);
              const by = Math.max(0, bMinPxY / WORK_H - padY);
              const bw = Math.min(1 - bx, blobPxW / WORK_W + padX * 2);
              const bh = Math.min(1 - by, blobPxH / WORK_H + padY * 2);
              const isSlow = peakSym < profile.symThresh && peakShort < profile.shortThresh * 0.9 && peakLong >= profile.pixelThresh;
              const isOsdStrip = cleanZones.length === 0 && (cyNorm < 0.11 || cyNorm > 0.91) && bh < 0.13;
              frameBlobs.push({
                t,
                frameIdx: cIdx,
                priority,
                score: blobScore,
                peakShort: effShort,
                peakSym,
                peakLong,
                kind: isSlow ? 'slow' : 'motion',
                isOsdStrip,
                cx: +cxNorm.toFixed(4),
                cy: +cyNorm.toFixed(4),
                x: +bx.toFixed(4),
                y: +by.toFixed(4),
                w: +bw.toFixed(4),
                h: +bh.toFixed(4),
                areaPx,
              });
            }
          }
        }
      }

      // Expire stale tracks (> 1.0s since last sighting)
      for (let i = activeTracks.length - 1; i >= 0; i--) {
        if (t - activeTracks[i].lastT > 1.0) {
          activeTracks.splice(i, 1);
        }
      }

      if (frameBlobs.length > 0) {
        frameBlobs.sort((a, b) => b.priority - a.priority);
        // Reserve top room blobs so OSD timestamp digits at extreme sensitivity never evict real room motion
        const roomBlobs = frameBlobs.filter((b) => !b.isOsdStrip).slice(0, 4);
        const osdBlobs = frameBlobs.filter((b) => b.isOsdStrip).slice(0, 2);
        const topBlobs = [...roomBlobs, ...osdBlobs];
        const usedTracks = new Set();

        for (const blob of topBlobs) {
          let bestTrack = null;
          let bestDist = Infinity;
          const isFastBlob = blob.peakSym >= profile.symThresh || blob.peakShort >= profile.shortThresh;

          for (const tr of activeTracks) {
            if (usedTracks.has(tr)) continue;
            // Keep thin OSD strip blobs strictly quarantined from room tracks so clock ticks can never pollute room motion!
            if (Boolean(tr.isOsdStrip) !== Boolean(blob.isOsdStrip)) continue;
            const dt = Math.max(0.05, t - tr.lastT);
            const maxJump = isFastBlob
              ? Math.min(0.55, Math.max(0.28, dt * 2.8 + 0.15))
              : Math.max(0.055, Math.hypot(blob.w, blob.h) * 0.65);
            const d = Math.hypot(blob.cx - tr.lastCx, blob.cy - tr.lastCy);
            if (d <= maxJump && d < bestDist) {
              bestDist = d;
              bestTrack = tr;
            }
          }

          if (bestTrack) {
            bestTrack.frames.push(blob);
            bestTrack.lastT = t;
            bestTrack.lastCx = blob.cx;
            bestTrack.lastCy = blob.cy;
            usedTracks.add(bestTrack);
          } else {
            const tr = { frames: [blob], lastT: t, lastCx: blob.cx, lastCy: blob.cy, isOsdStrip: blob.isOsdStrip };
            allTracks.push(tr);
            activeTracks.push(tr);
            usedTracks.add(tr);
          }
        }
      }
    };

    const processFrame = (buf) => {
      // 1. Global exposure (mean + AGC multiplicative gain) normalization over active ROI pixels
      let sum = 0;
      let sumSq = 0;
      if (roiMask && roiPixelCount > 0) {
        for (let i = 0; i < frameBytes; i++) {
          if (roiMask[i]) {
            const v = buf[i];
            sum += v;
            sumSq += v * v;
          }
        }
      } else {
        for (let i = 0; i < frameBytes; i++) {
          const v = buf[i];
          sum += v;
          sumSq += v * v;
        }
      }
      const denom = Math.max(1, roiPixelCount);
      const mean = sum / denom;
      const variance = Math.max(0, sumSq / denom - mean * mean);
      const curStd = Math.sqrt(variance);
      if (frameIdx === 0) {
        refStd = curStd;
      } else if (curStd >= 14) {
        refStd = refStd >= 14 ? refStd * 0.96 + curStd * 0.04 : curStd;
      }
      const gain =
        curStd >= 14 && refStd >= 14
          ? Math.max(0.82, Math.min(1.22, refStd / curStd))
          : 1.0;

      for (let i = 0; i < frameBytes; i++) {
        curNorm[i] = (buf[i] - mean) * gain + 128;
      }

      ring[frameIdx % RING_LEN].set(curNorm);
      if (frameIdx === 0) {
        noiseFloor.fill(1.6);
      } else if (frameIdx >= SYM_LAG) {
        // Now that frame `frameIdx` is in the ring, we have full lookahead for center frame `frameIdx - SYM_LAG`!
        analyzeCenterFrame(frameIdx - SYM_LAG, true);
      }
      frameIdx += 1;
    };

    proc.stdout.on('data', (chunk) => {
      if (aborted) return;
      const combined = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
      let offset = 0;
      while (offset + frameBytes <= combined.length) {
        processFrame(combined.subarray(offset, offset + frameBytes));
        offset += frameBytes;
      }
      leftover = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    });

    proc.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });

    proc.on('error', (err) => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      reject(err);
    });

    proc.on('close', (code) => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      if (aborted) return reject(new Error('Analysis aborted'));
      if (code !== 0 && frameIdx === 0) {
        return reject(new Error(stderr.trim() || `FFmpeg video analysis failed (code ${code})`));
      }

      // Flush the final SYM_LAG frames at EOF using the slowBg median channel
      const tailStart = Math.max(1, frameIdx - SYM_LAG);
      for (let cIdx = tailStart; cIdx < frameIdx; cIdx++) {
        analyzeCenterFrame(cIdx, false);
      }

      const durationSec = +(frameIdx / SAMPLE_FPS).toFixed(2);

      // 8. Independently validate each spatial track so stationary wall shimmer / OSD digital clock ticks
      //    can NEVER survive or steal target lock from a real flying insect or slow-drifting orb!
      const bestByFrameIdx = new Map();
      const strongShortGate = Math.max(profile.shortThresh * 1.4, 15.0);

      // Count aggregate thin-strip OSD ticks across the entire clip so even fragmented 1s clock ticks get recognized
      let topOsdTickCount = 0;
      let botOsdTickCount = 0;
      if (cleanZones.length === 0) {
        for (const tr of allTracks) {
          let minCy = 1, maxCy = 0, sumH = 0;
          for (const f of tr.frames) {
            if (f.cy < minCy) minCy = f.cy;
            if (f.cy > maxCy) maxCy = f.cy;
            sumH += f.h;
          }
          const avgCy = (minCy + maxCy) * 0.5;
          const vSpan = maxCy - minCy;
          const avgH = sumH / tr.frames.length;
          if (vSpan < 0.055 && avgH < 0.14) {
            if (avgCy < 0.12) topOsdTickCount += tr.frames.length;
            else if (avgCy > 0.89) botOsdTickCount += tr.frames.length;
          }
        }
      }

      for (const tr of allTracks) {
        if (tr.frames.length < profile.minPersistFrames) continue;

        let minCx = 1, maxCx = 0, minCy = 1, maxCy = 0;
        let strongShortFrames = 0;
        let totalAreaPx = 0;
        let sumH = 0;
        for (const f of tr.frames) {
          if (f.cx < minCx) minCx = f.cx;
          if (f.cx > maxCx) maxCx = f.cx;
          if (f.cy < minCy) minCy = f.cy;
          if (f.cy > maxCy) maxCy = f.cy;
          if (f.peakShort >= strongShortGate) strongShortFrames += 1;
          totalAreaPx += f.areaPx || 1;
          sumH += f.h;
        }
        const travel = Math.hypot(maxCx - minCx, maxCy - minCy);
        const vertSpan = maxCy - minCy;
        const avgCy = (minCy + maxCy) * 0.5;
        const avgH = sumH / tr.frames.length;
        const avgArea = tr.frames.reduce((a, f) => a + f.w * f.h, 0) / tr.frames.length;
        const avgAreaPx = totalAreaPx / tr.frames.length;
        const activeRatio = tr.frames.length / Math.max(1, frameIdx);

        // Static / periodic OSD digital timestamp filter (when no custom ROI is set):
        // Confined strictly inside the thin top/bottom timestamp text row with near-zero vertical motion!
        const isStaticClock =
          cleanZones.length === 0 &&
          avgH < 0.14 &&
          vertSpan < 0.055 &&
          ((avgCy < 0.12 && (topOsdTickCount >= 4 || (travel < 0.06 && activeRatio > 0.12))) ||
           (avgCy > 0.89 && (botOsdTickCount >= 4 || (travel < 0.06 && activeRatio > 0.12)))) &&
          avgArea < 0.12;
        if (isStaticClock) continue;

        // Reject stationary wall shimmer / H.264 I-frame breathing / IR wall glare:
        // Real flying insects & slow drifting orbs displace past 0.045, while strong fast movement
        // triggers strongShortFrames >= 2.
        if (travel < 0.045 && strongShortFrames < 2) continue;
        if (avgAreaPx > 2600 && travel < 0.065 && strongShortFrames < 3) continue;

        for (const f of tr.frames) {
          const prev = bestByFrameIdx.get(f.frameIdx);
          if (!prev || f.priority > prev.priority) {
            bestByFrameIdx.set(f.frameIdx, f);
          }
        }
      }

      const validatedDetections = Array.from(bestByFrameIdx.values()).sort((a, b) => a.frameIdx - b.frameIdx);

      // 9. Group validated detections into distinct movement segments:
      //    Split when gap > 0.55s OR when a new movement starts far across the room (> 0.38 normalized distance)
      const candidateSegments = [];
      for (const det of validatedDetections) {
        const prevSeg = candidateSegments[candidateSegments.length - 1];
        const prevDet = prevSeg ? prevSeg.frames[prevSeg.frames.length - 1] : null;
        const dt = prevSeg ? det.t - prevSeg.endSec : Infinity;
        const spatialJump = prevDet ? Math.hypot(det.cx - prevDet.cx, det.cy - prevDet.cy) : 0;
        if (prevSeg && dt <= 0.55 && !(dt > 0.2 && spatialJump > 0.38)) {
          prevSeg.frames.push(det);
          prevSeg.endSec = det.t;
        } else {
          candidateSegments.push({
            startSec: det.t,
            endSec: det.t,
            frames: [det],
          });
        }
      }

      const validSegments = [];
      const validFrames = [];
      let maxScore = 0;
      let hasSlow = false;

      for (const seg of candidateSegments) {
        if (seg.frames.length < profile.minPersistFrames) continue;

        let minCx = 1, maxCx = 0, minCy = 1, maxCy = 0;
        let peakFrame = seg.frames[0];
        let slowFrames = 0;
        for (const f of seg.frames) {
          if (f.cx < minCx) minCx = f.cx;
          if (f.cx > maxCx) maxCx = f.cx;
          if (f.cy < minCy) minCy = f.cy;
          if (f.cy > maxCy) maxCy = f.cy;
          if (f.score > peakFrame.score) peakFrame = f;
          if (f.kind === 'slow') slowFrames += 1;
        }
        const travel = Math.hypot(maxCx - minCx, maxCy - minCy);
        const isSlowSeg = slowFrames >= Math.ceil(seg.frames.length * 0.45);
        if (isSlowSeg) hasSlow = true;
        if (peakFrame.score > maxScore) maxScore = peakFrame.score;

        validSegments.push({
          startSec: seg.startSec,
          endSec: +(seg.endSec + 1 / SAMPLE_FPS).toFixed(2),
          peakSec: peakFrame.t,
          peakScore: peakFrame.score,
          kind: isSlowSeg ? 'slow' : 'motion',
          travel: +travel.toFixed(4),
          box: { x: peakFrame.x, y: peakFrame.y, w: peakFrame.w, h: peakFrame.h },
        });

        for (const f of seg.frames) {
          validFrames.push({
            t: f.t,
            score: f.score,
            kind: isSlowSeg ? 'slow' : f.kind,
            cx: f.cx,
            cy: f.cy,
            x: f.x,
            y: f.y,
            w: f.w,
            h: f.h,
          });
        }
      }

      const binsCount = Math.max(1, Math.ceil(durationSec * 2)); // 0.5s bins
      const energy = new Array(binsCount).fill(0);
      for (const f of validFrames) {
        const b = Math.min(binsCount - 1, Math.floor(f.t * 2));
        if (f.score > energy[b]) energy[b] = f.score;
      }

      resolve({
        analyzerVersion: ANALYZER_VERSION,
        sensitivity: profile.level,
        minSize: cleanMinSize,
        zoneMode: cleanZoneMode,
        zones: cleanZones,
        zoneKey: buildZoneFingerprint(cleanZones, cleanZoneMode),
        durationSec,
        analyzedFrames: frameIdx,
        hasMovement: validSegments.length > 0,
        slowMovement: hasSlow,
        movementCount: validSegments.length,
        maxScore: +maxScore.toFixed(1),
        segments: validSegments,
        frames: validFrames,
        energy,
        energyStepSec: 0.5,
      });
    });
  });
}

module.exports = { analyzeVideoFile, getSensitivityProfile, normalizeSensitivity, normalizeMinSize, normalizeZones, buildZoneFingerprint, ANALYZER_VERSION };
