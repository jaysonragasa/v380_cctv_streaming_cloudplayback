'use strict';

const EventEmitter = require('events');
const { spawn } = require('child_process');
const { V380Client } = require('../v380/client');
const { Mp4BoxSplitter } = require('./mp4BoxSplitter');

const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);

function buildRtspUrl(camera) {
  let raw = (camera.rtspUrl || '').trim();
  const user = encodeURIComponent(camera.username || 'admin');
  const pass = encodeURIComponent(camera.password || '');
  const hasCreds = Boolean(camera.username || camera.password);

  if (raw && !raw.startsWith('/')) {
    const withScheme = /^rtsp:\/\//i.test(raw) ? raw : `rtsp://${raw}`;
    try {
      const u = new URL(withScheme);
      if (!u.port && camera.port) {
        u.port = String(camera.port);
      }
      if ((!u.pathname || u.pathname === '/') && !raw.includes('/')) {
        u.pathname = camera.quality === 'sd' ? '/live/ch00_1' : '/live/ch00_0';
      }
      if (!u.username && hasCreds) {
        u.username = camera.username || 'admin';
        u.password = camera.password || '';
      }
      return u.toString();
    } catch {
      return withScheme;
    }
  }

  const host = (camera.ip || '').trim();
  const port = Number(camera.port) || 554;
  let pathPart = raw || (camera.quality === 'sd' ? '/live/ch00_1' : '/live/ch00_0');
  if (!pathPart.startsWith('/')) pathPart = `/${pathPart}`;

  const authPart = hasCreds ? `${user}:${pass}@` : '';
  return `rtsp://${authPart}${host}:${port}${pathPart}`;
}

/**
 * Manages the live stream pipeline for one CCTV camera (V380 native or RTSP).
 *
 * Outputs:
 *  - fMP4 init + media segments (low-CPU MSE streaming)
 *  - OR MJPEG frames (universal compatibility mode)
 *  - On-demand JPEG snapshots
 *
 * Events:
 *  - 'status'  (statusObj)
 *  - 'init'    ({ cameraId, data: Buffer, mimeType: string })
 *  - 'segment' ({ cameraId, data: Buffer })
 *  - 'jpeg'    ({ cameraId, data: Buffer })
 */
class CameraSession extends EventEmitter {
  constructor(camera, { ffmpegPath = 'ffmpeg' } = {}) {
    super();
    this.camera = { ...camera };
    this.ffmpegPath = ffmpegPath;

    this.state = 'stopped';
    this.message = 'Idle';
    this.lastError = '';
    this.activeSource = '';
    this.activeHost = '';
    this.deviceVersion = 0;
    this.codec = '';
    this.width = 0;
    this.height = 0;
    this.fps = 0;
    this.bytesReceived = 0;
    this.framesEmitted = 0;
    this.startedAt = null;
    this.capabilities = null;
    this.micEnabled = Boolean(camera.micEnabled);

    this.v380Client = null;
    this.ffmpeg = null;
    this.splitter = new Mp4BoxSplitter();
    this.initSegment = null;
    this.mimeType = 'video/mp4; codecs="avc1.42e01e"';
    this.recentSegments = [];
    this.latestJpeg = null;
    this.latestKeyframe = null;
    this.jpegBuf = Buffer.alloc(0);

    this.running = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.ffmpegStartedForV380 = false;
    this.fpsCounter = 0;
    this.fpsTimer = null;

    this.splitter.on('init', ({ data, mimeType }) => {
      this.initSegment = data;
      this.mimeType = mimeType;
      this.recentSegments = [];
      this.emit('init', { cameraId: this.camera.id, data, mimeType });
    });

    this.splitter.on('segment', ({ data }) => {
      this.framesEmitted += 1;
      if (this.camera.protocol === 'rtsp') {
        this.fpsCounter += 1;
      }
      this.bytesReceived += data.length;
      if (this.state !== 'streaming') {
        this.setStatus('streaming', this.buildStreamingLabel());
      }
      this.recentSegments.push(data);
      if (this.recentSegments.length > 2) {
        this.recentSegments.shift();
      }
      this.emit('segment', { cameraId: this.camera.id, data });
    });
  }

  getStatus() {
    return {
      id: this.camera.id,
      state: this.state,
      message: this.message,
      lastError: this.lastError,
      source: this.activeSource,
      host: this.activeHost,
      deviceVersion: this.deviceVersion,
      codec: this.codec,
      mimeType: this.mimeType,
      renderMode: this.camera.renderMode || 'mse',
      quality: this.camera.quality || 'hd',
      width: this.width,
      height: this.height,
      fps: this.fps,
      bytesReceived: this.bytesReceived,
      framesEmitted: this.framesEmitted,
      startedAt: this.startedAt,
      hasInit: Boolean(this.initSegment),
      hasSnapshot: Boolean(this.latestJpeg || this.latestKeyframe),
      capabilities: this.capabilities,
      micEnabled: this.micEnabled,
    };
  }

  buildStreamingLabel() {
    const modeTag = (this.camera.renderMode || 'mse').toUpperCase();
    const srcTag = (this.activeSource || this.camera.protocol || '').toUpperCase();
    const codecTag = this.codec ? ` ${this.codec.toUpperCase()}` : '';
    return `Live (${srcTag}${codecTag} · ${modeTag})`;
  }

  setStatus(state, message, extra = {}) {
    this.state = state;
    this.message = message;
    if (extra.lastError !== undefined) this.lastError = extra.lastError;
    if (extra.source !== undefined) this.activeSource = extra.source;
    if (extra.host !== undefined) this.activeHost = extra.host;
    if (extra.deviceVersion !== undefined) this.deviceVersion = extra.deviceVersion;
    if (extra.codec !== undefined && extra.codec) this.codec = extra.codec;
    if (extra.width) this.width = extra.width;
    if (extra.height) this.height = extra.height;
    if (extra.capabilities) this.capabilities = extra.capabilities;
    this.emit('status', this.getStatus());
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.reconnectAttempt = 0;
    this.startedAt = new Date().toISOString();
    this.startFpsMeter();
    this.launchPipeline();
  }

  restart(updatedCamera) {
    if (updatedCamera) {
      this.camera = { ...updatedCamera };
    }
    this.stop();
    this.start();
  }

  stop() {
    this.running = false;
    this.clearReconnect();
    this.stopFpsMeter();
    this.teardownPipeline();
    this.initSegment = null;
    this.recentSegments = [];
    this.fps = 0;
    this.setStatus('stopped', 'Stopped', { lastError: '' });
  }

  startFpsMeter() {
    this.stopFpsMeter();
    this.fpsCounter = 0;
    this.fpsTimer = setInterval(() => {
      if (this.state === 'streaming') {
        this.fps = Math.round(this.fpsCounter / 2);
        this.fpsCounter = 0;
        this.emit('status', this.getStatus());
      } else {
        this.fps = 0;
        this.fpsCounter = 0;
      }
    }, 2000);
  }

  stopFpsMeter() {
    if (this.fpsTimer) {
      clearInterval(this.fpsTimer);
      this.fpsTimer = null;
    }
  }

  clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  teardownPipeline() {
    this.ffmpegStartedForV380 = false;
    this.splitter.reset();
    this.jpegBuf = Buffer.alloc(0);

    if (this.v380Client) {
      try {
        this.v380Client.removeAllListeners();
        this.v380Client.stop();
      } catch {
        // ignore
      }
      this.v380Client = null;
    }

    if (this.ffmpeg) {
      const proc = this.ffmpeg;
      this.ffmpeg = null;
      try {
        proc.removeAllListeners();
        if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end();
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  scheduleReconnect(reason, fatal = false) {
    this.teardownPipeline();
    if (!this.running) return;

    if (fatal) {
      this.running = false;
      this.stopFpsMeter();
      this.setStatus('error', reason, { lastError: reason });
      return;
    }

    this.reconnectAttempt += 1;
    const delaySec = Math.min(20, 3 * Math.pow(1.6, Math.min(this.reconnectAttempt - 1, 4)));
    const delayMs = Math.round(delaySec * 1000);
    this.setStatus('reconnecting', `${reason} — retrying in ${Math.round(delaySec)}s`, {
      lastError: reason,
    });

    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => {
      if (this.running) {
        this.launchPipeline();
      }
    }, delayMs);
  }

  launchPipeline() {
    this.teardownPipeline();
    this.initSegment = null;
    this.recentSegments = [];
    this.bytesReceived = 0;

    if (this.camera.protocol === 'rtsp') {
      this.launchRtsp();
    } else {
      this.launchV380();
    }
  }

  launchV380() {
    const modeMap = {
      'v380-auto': 'auto',
      'v380-lan': 'lan',
      'v380-cloud': 'cloud',
    };
    const mode = modeMap[this.camera.protocol] || 'auto';

    this.setStatus('connecting', `Connecting to V380 ${this.camera.deviceId}...`, { lastError: '' });

    const client = new V380Client({
      deviceId: this.camera.deviceId,
      ip: this.camera.ip,
      port: this.camera.port || 8800,
      username: this.camera.username || 'admin',
      password: this.camera.password || '',
      mode,
      quality: this.camera.quality === 'sd' ? 0 : 1,
    });
    this.v380Client = client;

    client.on('status', (st) => {
      if (!this.running || this.v380Client !== client) return;
      this.setStatus(st.state === 'streaming' && !this.initSegment && this.camera.renderMode !== 'mjpeg' ? 'buffering' : st.state, st.message, {
        source: st.source || '',
        host: st.host || '',
        deviceVersion: st.deviceVersion || 0,
        codec: st.codec || this.codec,
        width: st.width || this.width,
        height: st.height || this.height,
        capabilities: st.capabilities || this.capabilities,
      });
    });

    client.on('control_progress', (evt) => {
      if (!this.running || this.v380Client !== client) return;
      this.emit('control_progress', { cameraId: this.camera.id, ...evt });
    });

    client.on('video', ({ data, isKeyframe, codec }) => {
      if (!this.running || this.v380Client !== client) return;

      if ((this.camera.renderMode || 'mse') !== 'mjpeg') {
        this.fpsCounter += 1;
      }

      if (isKeyframe) {
        this.latestKeyframe = data;
      }

      if (!this.ffmpegStartedForV380) {
        if (!isKeyframe) return; // Wait for first IDR keyframe before starting FFmpeg
        this.codec = codec || 'h264';
        this.ffmpegStartedForV380 = true;
        this.reconnectAttempt = 0;
        this.spawnFfmpegForPipe(this.codec);
      }

      if (this.ffmpeg && this.ffmpeg.stdin && !this.ffmpeg.stdin.destroyed && this.ffmpeg.stdin.writable) {
        this.ffmpeg.stdin.write(data);
      }
    });

    client.on('audio', ({ data, rawType }) => {
      if (!this.running || this.v380Client !== client || !this.micEnabled) return;
      if (rawType === 0x1a && data && data.length > 0) {
        // codec 1 = 8000 Hz mono G.711 A-law
        this.emit('audio', { cameraId: this.camera.id, codec: 1, data });
      }
    });

    client.on('error', (err) => {
      if (!this.running || this.v380Client !== client) return;
      this.scheduleReconnect(err.message || 'V380 stream error', Boolean(err.fatal));
    });

    client.on('close', ({ reason }) => {
      if (!this.running || this.v380Client !== client) return;
      this.scheduleReconnect(reason || 'V380 connection closed', false);
    });

    client.start().catch((err) => {
      if (!this.running || this.v380Client !== client) return;
      this.scheduleReconnect(err.message || 'V380 connection failed', Boolean(err.fatal));
    });
  }

  spawnFfmpegForPipe(inputCodec) {
    const isMjpeg = (this.camera.renderMode || 'mse') === 'mjpeg';
    const inFmt = inputCodec === 'hevc' ? 'hevc' : 'h264';
    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-fflags', '+nobuffer+genpts+discardcorrupt',
      '-flags', 'low_delay',
      '-use_wallclock_as_timestamps', '1',
      '-f', inFmt,
      '-i', 'pipe:0',
      '-an',
    ];

    if (isMjpeg) {
      args.push(
        '-vf', 'fps=12,scale=min(960\\,iw):-2',
        '-q:v', '6',
        '-f', 'mjpeg',
        'pipe:1'
      );
    } else {
      if (inputCodec === 'hevc') {
        args.push(
          '-c:v', 'libx264',
          '-preset', 'ultrafast',
          '-tune', 'zerolatency',
          '-profile:v', 'baseline',
          '-pix_fmt', 'yuv420p',
          '-g', '30'
        );
      } else {
        args.push('-c:v', 'copy');
      }
      args.push(
        '-f', 'mp4',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-flush_packets', '1',
        '-reset_timestamps', '1',
        'pipe:1'
      );
    }

    this.startFfmpegProcess(args, isMjpeg, true);
  }

  launchRtsp() {
    const rtspUrl = buildRtspUrl(this.camera);
    const isMjpeg = (this.camera.renderMode || 'mse') === 'mjpeg';
    this.activeSource = 'rtsp';
    this.activeHost = this.camera.ip || this.camera.rtspUrl;
    this.codec = 'rtsp';
    this.setStatus('connecting', `Connecting RTSP (${this.camera.ip || 'stream'})...`, { lastError: '' });

    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-rtsp_transport', 'tcp',
      '-timeout', '8000000',
      '-fflags', '+nobuffer+genpts+discardcorrupt',
      '-flags', 'low_delay',
      '-i', rtspUrl,
      '-an',
    ];

    if (isMjpeg) {
      args.push(
        '-vf', 'fps=12,scale=min(960\\,iw):-2',
        '-q:v', '6',
        '-f', 'mjpeg',
        'pipe:1'
      );
    } else {
      args.push(
        '-c:v', 'copy',
        '-f', 'mp4',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-flush_packets', '1',
        'pipe:1'
      );
    }

    this.startFfmpegProcess(args, isMjpeg, false);
  }

  startFfmpegProcess(args, isMjpeg, usesStdin) {
    const proc = spawn(this.ffmpegPath, args, {
      stdio: [usesStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.ffmpeg = proc;

    let lastStderr = '';

    if (proc.stdin) {
      proc.stdin.on('error', () => {
        // EPIPE handled via proc close
      });
    }

    proc.stdout.on('data', (chunk) => {
      if (!this.running || this.ffmpeg !== proc) return;
      if (isMjpeg) {
        this.consumeMjpegChunk(chunk);
      } else {
        this.splitter.push(chunk);
      }
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (!text) return;
      // Strip credentials from any RTSP URL that FFmpeg might echo
      const sanitized = text.replace(/rtsp:\/\/[^@\s]+@/gi, 'rtsp://***@');
      lastStderr = sanitized.split(/\r?\n/).slice(-1)[0];

      // Parse resolution if reported in stderr
      const resMatch = sanitized.match(/,\s*(\d{3,4})x(\d{3,4})\b/);
      if (resMatch) {
        this.width = Number(resMatch[1]);
        this.height = Number(resMatch[2]);
      }
    });

    proc.on('error', (err) => {
      if (!this.running || this.ffmpeg !== proc) return;
      const msg =
        err.code === 'ENOENT'
          ? 'FFmpeg not found on PATH. Install FFmpeg and restart.'
          : `FFmpeg error: ${err.message}`;
      this.scheduleReconnect(msg, err.code === 'ENOENT');
    });

    proc.on('close', (code) => {
      if (!this.running || this.ffmpeg !== proc) return;
      const isAuthErr = /401 Unauthorized|403 Forbidden|Invalid data/i.test(lastStderr);
      const reason = lastStderr || `FFmpeg exited with code ${code}`;
      this.scheduleReconnect(reason, isAuthErr);
    });
  }

  consumeMjpegChunk(chunk) {
    this.jpegBuf = this.jpegBuf.length === 0 ? chunk : Buffer.concat([this.jpegBuf, chunk]);

    while (true) {
      const start = this.jpegBuf.indexOf(JPEG_SOI);
      if (start === -1) {
        this.jpegBuf = Buffer.alloc(0);
        return;
      }
      if (start > 0) {
        this.jpegBuf = this.jpegBuf.subarray(start);
      }
      const end = this.jpegBuf.indexOf(JPEG_EOI, 2);
      if (end === -1) {
        // Prevent unbounded buffer growth
        if (this.jpegBuf.length > 4 * 1024 * 1024) {
          this.jpegBuf = Buffer.alloc(0);
        }
        return;
      }

      const frame = Buffer.from(this.jpegBuf.subarray(0, end + 2));
      this.jpegBuf = this.jpegBuf.subarray(end + 2);
      this.latestJpeg = frame;
      this.framesEmitted += 1;
      this.fpsCounter += 1;
      this.bytesReceived += frame.length;
      this.reconnectAttempt = 0;

      if (this.state !== 'streaming') {
        this.setStatus('streaming', this.buildStreamingLabel());
      }
      this.emit('jpeg', { cameraId: this.camera.id, data: frame });
    }
  }

  sendControl(command, options) {
    if (!this.v380Client) return false;
    return this.v380Client.sendControl(command, options);
  }

  setMicEnabled(enabled) {
    this.micEnabled = Boolean(enabled);
    this.camera.micEnabled = this.micEnabled;
    this.emit('status', this.getStatus());
    return this.micEnabled;
  }

  /**
   * Produces a single JPEG snapshot for this camera.
   */
  async getSnapshot() {
    if (this.latestJpeg) {
      return this.latestJpeg;
    }

    if (this.latestKeyframe) {
      return await this.decodeKeyframeToJpeg(this.latestKeyframe, this.codec || 'h264');
    }

    if (this.initSegment && this.recentSegments.length > 0) {
      const sample = Buffer.concat([this.initSegment, ...this.recentSegments]);
      return await this.decodeBufferToJpeg(sample, 'mp4');
    }

    throw new Error('No video frame available yet for snapshot');
  }

  decodeKeyframeToJpeg(frameBuf, codec) {
    return this.decodeBufferToJpeg(frameBuf, codec === 'hevc' ? 'hevc' : 'h264');
  }

  decodeBufferToJpeg(inputBuf, format) {
    return new Promise((resolve, reject) => {
      const proc = spawn(
        this.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel', 'error',
          '-f', format,
          '-i', 'pipe:0',
          '-frames:v', '1',
          '-q:v', '4',
          '-f', 'image2pipe',
          '-vcodec', 'mjpeg',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );

      const chunks = [];
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try { proc.kill('SIGKILL'); } catch {}
          reject(new Error('Snapshot timed out'));
        }
      }, 5000);

      proc.stdout.on('data', (c) => chunks.push(c));
      proc.stdin.on('error', () => {});
      proc.on('error', (err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      proc.on('close', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const out = Buffer.concat(chunks);
        if (out.length > 100) {
          this.latestJpeg = out;
          resolve(out);
        } else {
          reject(new Error('Failed to decode snapshot frame'));
        }
      });

      proc.stdin.end(inputBuf);
    });
  }
}

module.exports = { CameraSession, buildRtspUrl };
