'use strict';

const crypto = require('crypto');
const net = require('net');
const EventEmitter = require('events');
const { V380_COMMANDS, PTZX_ACTIONS, buildPtzPresetPacket } = require('./commands');
const { discoverV380Cameras } = require('./discovery');
const { resolveCloudRelayServer } = require('./cloudDispatch');

const STATIC_AES_KEY = Buffer.from('macrovideo+*#!^@', 'ascii');
const RANDOM_KEY_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

const LOGIN_ERROR_MAP = {
  1002: 'Camera offline on V380 cloud relay (connect on LAN or check camera internet)',
  1011: 'Invalid username (code 1011 — verify camera username in V380 app)',
  1012: 'Invalid password (code 1012)',
  1018: 'Invalid device ID (code 1018)',
};

function generateRandomKey(length = 16) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += RANDOM_KEY_CHARS[bytes[i] % RANDOM_KEY_CHARS.length];
  }
  return Buffer.from(out, 'ascii');
}

/**
 * Encrypts a V380 camera password using double AES-128-ECB (static key + random 16-byte key).
 * Zero-padded mode returns 64 bytes (16 randomKey + 48 ciphertext); pkcs7 mode matches the
 * official V380 Pro Android app's double-PKCS#7 padding.
 */
function encryptV380Password(password = '', { pkcs7 = false } = {}) {
  const rk = generateRandomKey(16);
  const pb = Buffer.from(String(password), 'utf8');

  if (pkcs7) {
    const c1 = crypto.createCipheriv('aes-128-ecb', STATIC_AES_KEY, null);
    const step1 = Buffer.concat([c1.update(pb), c1.final()]);
    const c2 = crypto.createCipheriv('aes-128-ecb', rk, null);
    const step2 = Buffer.concat([c2.update(step1), c2.final()]);
    return Buffer.concat([rk, step2]);
  }

  const pad = Buffer.alloc(48, 0);
  pb.copy(pad, 0, 0, Math.min(pb.length, 48));

  const c1 = crypto.createCipheriv('aes-128-ecb', STATIC_AES_KEY, null);
  c1.setAutoPadding(false);
  const step1 = Buffer.concat([c1.update(pad), c1.final()]);

  const c2 = crypto.createCipheriv('aes-128-ecb', rk, null);
  c2.setAutoPadding(false);
  const step2 = Buffer.concat([c2.update(step1), c2.final()]);

  return Buffer.concat([rk, step2]);
}

function generateMediaKey(authTicket) {
  const key = Buffer.alloc(16);
  key.writeUInt32LE(authTicket >>> 0, 0);
  key.writeBigUInt64LE(0x618123462c14795cn, 4);
  key.writeUInt32LE(0x82800df0, 12);
  return key;
}

function decryptVideoFrame(buf, aesKey) {
  const out = Buffer.from(buf);
  const decipher = crypto.createDecipheriv('aes-128-ecb', aesKey, null);
  decipher.setAutoPadding(false);
  for (let offset = 0; offset + 64 <= out.length; offset += 80) {
    const dec = decipher.update(out.subarray(offset, offset + 64));
    dec.copy(out, offset);
  }
  return out;
}

function decryptMediaPre2k(buf, aesKey, mode = 1) {
  const out = Buffer.from(buf);
  let decLen = mode === 0 && out.length > 2048 ? 2048 : Math.floor(out.length / 16) * 16;
  if (decLen > 0) {
    const decipher = crypto.createDecipheriv('aes-128-ecb', aesKey, null);
    decipher.setAutoPadding(false);
    const dec = decipher.update(out.subarray(0, decLen));
    dec.copy(out, 0);
  }
  return out;
}

function decryptAudioFrame(buf, aesKey) {
  const out = Buffer.from(buf);
  const aligned = Math.floor(out.length / 16) * 16;
  if (aligned > 0) {
    const decipher = crypto.createDecipheriv('aes-128-ecb', aesKey, null);
    decipher.setAutoPadding(false);
    const dec = decipher.update(out.subarray(0, aligned));
    dec.copy(out, 0);
  }
  return out;
}

function findAnnexBStartCode(buf, maxSearch = 32) {
  const limit = Math.min(maxSearch, buf.length - 3);
  for (let i = 0; i <= limit; i++) {
    if (buf[i] === 0x00 && buf[i + 1] === 0x00 && buf[i + 2] === 0x01) {
      if (i > 0 && buf[i - 1] === 0x00) {
        return { pos: i - 1, scLen: 4 };
      }
      return { pos: i, scLen: 3 };
    }
  }
  return null;
}

/**
 * Inspects NAL units in an Annex-B video frame to detect 'h264' vs 'hevc'.
 */
function detectVideoCodec(buf) {
  let i = 0;
  let foundHevcVps = false;
  let foundHevcSps = false;
  let foundH264Sps = false;
  let foundH264Pps = false;

  while (i + 4 < buf.length) {
    let scLen = 0;
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) scLen = 3;
      else if (buf[i + 2] === 0 && buf[i + 3] === 1) scLen = 4;
    }
    if (scLen > 0 && i + scLen + 1 < buf.length) {
      const b0 = buf[i + scLen];
      const b1 = buf[i + scLen + 1];
      const forbiddenZero = (b0 & 0x80) === 0;
      if (forbiddenZero) {
        const h264Type = b0 & 0x1f;
        const hevcType = (b0 >> 1) & 0x3f;
        if (hevcType === 32 && (b1 & 0x07) >= 1) foundHevcVps = true;
        if (hevcType === 33 && (b1 & 0x07) >= 1) foundHevcSps = true;
        if (h264Type === 7) foundH264Sps = true;
        if (h264Type === 8) foundH264Pps = true;
      }
      i += scLen + 1;
    } else {
      i += 1;
    }
  }

  if (foundHevcVps && foundHevcSps) return 'hevc';
  if (foundH264Sps || foundH264Pps) return 'h264';
  return null;
}

function buildAuthPacket({ deviceId, username, password, source, port, legacy = false, pkcs7 = false }) {
  const encryptedPassword = encryptV380Password(password, { pkcs7 });
  const userBytes = Buffer.from(String(username || 'admin'), 'utf8');

  if (source === 'lan' && legacy) {
    const buf = Buffer.alloc(256, 0);
    buf.writeInt32LE(1167, 0);
    buf.writeUInt32LE(1022, 4);
    buf[8] = 2;
    buf.writeUInt32LE(1, 9);
    buf.writeUInt32LE(deviceId >>> 0, 13);
    userBytes.copy(buf, 49, 0, Math.min(userBytes.length, 32));
    encryptedPassword.copy(buf, 81, 0, Math.min(encryptedPassword.length, 32));
    return buf;
  }

  const buf = Buffer.alloc(520, 0);
  buf.writeInt32LE(1167, 0);
  if (source === 'lan') {
    buf.writeUInt32LE(120, 4);
    buf[8] = 31;
    buf.writeUInt32LE(pkcs7 ? 10 : 1, 9);
    buf.writeUInt32LE(deviceId >>> 0, 13);
    userBytes.copy(buf, 49, 0, Math.min(userBytes.length, 32));
    encryptedPassword.copy(buf, 81, 0, Math.min(encryptedPassword.length, 128));
  } else {
    buf.writeUInt32LE(1022, 4);
    buf[8] = 31;
    buf.writeUInt32LE(1, 9);
    buf.writeUInt32LE(deviceId >>> 0, 13);
    const hostname = Buffer.from(`${deviceId}.nvdvr.net`, 'ascii');
    hostname.copy(buf, 17, 0, Math.min(hostname.length, 50));
    buf.writeUInt32LE(port >>> 0, 67);
    userBytes.copy(buf, 71, 0, Math.min(userBytes.length, 32));
    encryptedPassword.copy(buf, 103, 0, Math.min(encryptedPassword.length, 128));
  }
  return buf;
}

function buildStreamLoginPacket({ deviceId, authTicket, sessionId, source, port, quality = 1, audio = true }) {
  const buf = Buffer.alloc(256, 0);
  buf.writeUInt32LE(301, 0);
  if (source === 'lan') {
    buf.writeUInt32LE(deviceId >>> 0, 4);
    buf.writeUInt32LE(0, 8);
    buf.writeUInt16LE(20, 12);
    buf.writeUInt32LE(authTicket >>> 0, 14);
    buf.writeUInt32LE(audio ? 4097 : 4096, 22);
    buf.writeUInt32LE(quality ? 1 : 0, 26);
    // Required by Anyka KM01 / v31 LAN firmwares (V380 Pro app always sets bytes 30..32 = 1)
    buf[30] = 1;
    buf[31] = 1;
    buf[32] = 1;
  } else {
    buf.writeUInt32LE(1022, 4);
    const hostname = Buffer.from(`${deviceId}.nvdvr.net`, 'ascii');
    hostname.copy(buf, 8, 0, Math.min(hostname.length, 50));
    buf.writeUInt32LE(port >>> 0, 58);
    buf.writeUInt32LE(deviceId >>> 0, 62);
    buf.writeUInt32LE(authTicket >>> 0, 66);
    buf.writeUInt32LE(sessionId >>> 0, 70);
    buf.writeUInt32LE(quality ? 1 : 0, 74);
    buf[78] = 20;
    buf.writeUInt32LE(1, 79);
  }
  return buf;
}

function buildStreamStartPacket({ deviceVersion, source, streamLoginResult }) {
  const buf = Buffer.alloc(256, 0);
  buf.writeUInt32LE(303, 0);
  if (deviceVersion <= 30 && source === 'lan' && streamLoginResult > 0) {
    buf.writeUInt32LE(streamLoginResult >>> 0, 4);
  } else {
    buf.writeUInt16LE(0x3001, 4);
  }
  return buf;
}

function tcpConnect(host, port, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        reject(new Error(`TCP connection timeout to ${host}:${port}`));
      }
    }, timeoutMs);

    sock.once('connect', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        sock.setNoDelay(true);
        resolve(sock);
      }
    });

    sock.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

function readResponseChunk(sock, { expectedBytes, minBytes, timeoutMs = 5000, idleMs = 120 }) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let idleTimer = null;

    const cleanup = () => {
      clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      sock.removeListener('data', onData);
      sock.removeListener('end', onEnd);
      sock.removeListener('close', onEnd);
      sock.removeListener('error', onError);
    };

    const done = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) return reject(err);
      resolve(Buffer.concat(chunks, total));
    };

    const onData = (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= expectedBytes) {
        done();
      } else if (total >= minBytes) {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => done(), idleMs);
      }
    };

    const onEnd = () => {
      if (total >= minBytes) {
        done();
      } else {
        done(new Error(`Connection closed early (received ${total}/${minBytes} bytes)`));
      }
    };

    const onError = (err) => done(err);

    const hardTimer = setTimeout(() => {
      if (total >= minBytes) {
        done();
      } else {
        done(new Error(`Response timeout (received ${total}/${minBytes} bytes)`));
      }
    }, timeoutMs);

    sock.on('data', onData);
    sock.once('end', onEnd);
    sock.once('close', onEnd);
    sock.once('error', onError);
  });
}

/**
 * Native V380 / V380 Pro TCP streaming client (supports LAN, Cloud Relay, v<=30 and v31/v32 encrypted streams).
 *
 * Events:
 *  - 'status'  ({ state, message, source, host, width, height, deviceVersion, codec })
 *  - 'codec'   (codec: 'h264' | 'hevc')
 *  - 'video'   ({ data: Buffer, isKeyframe: boolean, frameRate: number, codec: string })
 *  - 'audio'   ({ data: Buffer, rawType: number })
 *  - 'error'   (Error)
 *  - 'close'   ({ reason: string })
 */
class V380Client extends EventEmitter {
  constructor(options) {
    super();
    this.deviceId = Number(options.deviceId);
    this.ip = (options.ip || '').trim();
    this.port = Number(options.port) || 8800;
    this.username = options.username || 'admin';
    this.password = options.password || '';
    this.mode = options.mode || 'auto'; // 'auto' | 'lan' | 'cloud'
    this.quality = options.quality === 0 || options.quality === 'sd' ? 0 : 1;

    this.activeSource = null;
    this.activeHost = null;
    this.deviceVersion = 0;
    this.communicationVersion = 0;
    this.authTicket = 0;
    this.sessionId = 0;
    this.aesKey = null;
    this.width = 0;
    this.height = 0;
    this.detectedCodec = null;
    this.capabilities = { ptz: true, reverse: true, presets: 0, audio: true, speaker: false };

    this.streamSocket = null;
    this.stopped = false;
    this.recvBuf = Buffer.alloc(0);
    this.videoFrags = [];
    this.videoTotal = 0;
    this.audioFrags = [];
    this.audioTotal = 0;
    this.fragCount = 0;
    this.lastAckTime = Date.now();
    this.stallTimer = null;
    this.ptzStopTimer = null;
    this.sirenTimer = null;
  }

  async start() {
    this.stopped = false;
    if (!Number.isInteger(this.deviceId) || this.deviceId <= 0) {
      throw new Error('A valid numeric V380 Device ID is required');
    }

    const { host, source } = await this.resolveEndpoint();
    if (this.stopped) return;

    this.activeHost = host;
    this.activeSource = source;

    this.emitStatus('authenticating', `Authenticating (${source.toUpperCase()} ${host}:${this.port})...`);
    const authInfo = await this.authenticate(host, source);
    if (this.stopped) return;

    this.deviceVersion = authInfo.deviceVersion;
    this.authTicket = authInfo.authTicket;
    this.sessionId = authInfo.sessionId;
    if (authInfo.capabilities) {
      this.capabilities = authInfo.capabilities;
    }
    if (this.deviceVersion > 30) {
      this.aesKey = generateMediaKey(this.authTicket);
    }

    this.emitStatus('connecting', `Opening stream (fw v${this.deviceVersion})...`);
    await this.openStream(host, source);
  }

  async resolveEndpoint() {
    if (this.mode === 'lan') {
      if (this.ip) {
        return { host: this.ip, source: 'lan' };
      }
      this.emitStatus('discovering', `Scanning LAN for V380 ID ${this.deviceId}...`);
      const devices = await discoverV380Cameras({ timeoutMs: 2200, retries: 4 });
      const match = devices.find((d) => String(d.deviceId) === String(this.deviceId));
      if (!match || !match.ip) {
        throw new Error(`Camera ${this.deviceId} not found on LAN. Enter its IP address or use Cloud / Auto mode.`);
      }
      return { host: match.ip, source: 'lan' };
    }

    if (this.mode === 'cloud') {
      this.emitStatus('discovering', `Resolving V380 cloud relay for ${this.deviceId}...`);
      const relay = await resolveCloudRelayServer(this.deviceId, { port: this.port });
      return { host: relay.ip, source: 'cloud' };
    }

    // Auto mode: prefer explicit IP -> LAN discovery -> Cloud relay
    if (this.ip) {
      return { host: this.ip, source: 'lan' };
    }

    this.emitStatus('discovering', `Scanning LAN for ${this.deviceId}...`);
    try {
      const devices = await discoverV380Cameras({ timeoutMs: 1800, retries: 3 });
      const match = devices.find((d) => String(d.deviceId) === String(this.deviceId));
      if (match && match.ip) {
        return { host: match.ip, source: 'lan' };
      }
    } catch {
      // fall through to cloud
    }

    this.emitStatus('discovering', `Not found on LAN; resolving cloud relay for ${this.deviceId}...`);
    const relay = await resolveCloudRelayServer(this.deviceId, { port: this.port });
    return { host: relay.ip, source: 'cloud' };
  }

  async authenticate(host, source) {
    const attemptAuth = async ({ legacy = false, pkcs7 = false, username = this.username }) => {
      const sock = await tcpConnect(host, this.port, 5000);
      try {
        const packet = buildAuthPacket({
          deviceId: this.deviceId,
          username,
          password: this.password,
          source,
          port: this.port,
          legacy,
          pkcs7,
        });
        sock.write(packet);
        const resp = await readResponseChunk(sock, {
          expectedBytes: 256,
          minBytes: 25,
          timeoutMs: 5000,
          idleMs: 120,
        });

        const cmd = resp.readUInt32LE(0);
        if (cmd !== 1168) {
          throw new Error(`Unexpected auth response cmd=${cmd} (expected 1168)`);
        }

        const loginResult = resp.readInt32LE(4);
        if (loginResult !== 1001) {
          const msg = LOGIN_ERROR_MAP[loginResult] || `Auth rejected (code ${loginResult})`;
          const err = new Error(msg);
          err.fatal = loginResult === 1011 || loginResult === 1012 || loginResult === 1018;
          err.loginResult = loginResult;
          throw err;
        }

        return {
          deviceVersion: resp[12],
          authTicket: resp.readUInt32LE(13),
          sessionId: resp.readUInt32LE(17),
          capabilities:
            resp.length >= 71
              ? {
                  audio: resp[64] > 0,
                  speaker: resp[66] > 0,
                  ptz: resp[67] > 0,
                  reverse: resp[68] > 0,
                  presets: resp[70] || 0,
                }
              : null,
        };
      } finally {
        sock.destroy();
      }
    };

    const tryWithPaddingFallback = async (username) => {
      try {
        return await attemptAuth({ legacy: false, pkcs7: false, username });
      } catch (err) {
        if (!this.stopped && err.loginResult === 1012) {
          return await attemptAuth({ legacy: false, pkcs7: true, username });
        }
        throw err;
      }
    };

    try {
      return await tryWithPaddingFallback(this.username);
    } catch (err) {
      // Many V380 v31 cameras require the numeric Device ID as username instead of 'admin'
      if (!this.stopped && err.loginResult === 1011 && this.username === 'admin' && String(this.deviceId) !== 'admin') {
        try {
          return await tryWithPaddingFallback(String(this.deviceId));
        } catch (err2) {
          throw err2;
        }
      }
      if (source === 'lan' && !err.fatal && !this.stopped) {
        // Fallback for older V380 firmware using the 256-byte LAN login format
        return await attemptAuth({ legacy: true, pkcs7: false, username: this.username });
      }
      throw err;
    }
  }

  async openStream(host, source) {
    const sock = await tcpConnect(host, this.port, 6000);
    this.streamSocket = sock;

    const cmd301 = buildStreamLoginPacket({
      deviceId: this.deviceId,
      authTicket: this.authTicket,
      sessionId: this.sessionId,
      source,
      port: this.port,
      quality: this.quality,
      audio: true,
    });
    sock.write(cmd301);

    const resp401 = await readResponseChunk(sock, {
      expectedBytes: 412,
      minBytes: 8,
      timeoutMs: 6000,
      idleMs: 120,
    });

    const respCmd = resp401.readUInt32LE(0);
    if (respCmd !== 401) {
      sock.destroy();
      throw new Error(`Stream login failed: expected cmd 401, got ${respCmd}`);
    }

    const result = resp401.readInt32LE(4);
    if (result === -11 || result === -12) {
      sock.destroy();
      throw new Error(`Camera refused stream login (code ${result} - check concurrent viewer limit or password)`);
    }

    if (source === 'lan' && resp401.length >= 18) {
      this.communicationVersion = resp401.readUInt16LE(8);
      this.width = resp401.readUInt32LE(10);
      this.height = resp401.readUInt32LE(14);
    }

    const cmd303 = buildStreamStartPacket({
      deviceVersion: this.deviceVersion,
      source,
      streamLoginResult: result,
    });
    sock.write(cmd303);

    // Follow-up 16-byte stream activation request required by v31 / comm v20 firmwares
    if (this.deviceVersion > 30) {
      const cmd2101 = Buffer.alloc(16, 0);
      cmd2101.writeUInt32LE(0x2101, 0);
      cmd2101.writeUInt32LE(0x1000, 8);
      sock.write(cmd2101);
    }

    this.recvBuf = Buffer.alloc(0);
    this.videoFrags = [];
    this.audioFrags = [];
    this.fragCount = 0;
    this.lastAckTime = Date.now();
    this.resetStallWatchdog();

    this.emitStatus('streaming', `Streaming (${source.toUpperCase()})`);

    sock.on('data', (chunk) => {
      if (this.stopped) return;
      this.resetStallWatchdog();
      this.recvBuf = this.recvBuf.length === 0 ? chunk : Buffer.concat([this.recvBuf, chunk]);
      this.drainBuffer();
    });

    sock.once('error', (err) => {
      if (this.stopped) return;
      this.clearStallWatchdog();
      this.emit('error', err);
    });

    sock.once('close', () => {
      this.clearStallWatchdog();
      if (!this.stopped) {
        this.emit('close', { reason: 'Stream socket closed by camera' });
      }
    });
  }

  resetStallWatchdog() {
    this.clearStallWatchdog();
    this.stallTimer = setTimeout(() => {
      if (!this.stopped && this.streamSocket) {
        const err = new Error('Camera stream timed out (no frames received for 15s)');
        this.streamSocket.destroy(err);
      }
    }, 15000);
  }

  clearStallWatchdog() {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  drainBuffer() {
    while (this.recvBuf.length >= 12) {
      const marker = this.recvBuf[0];

      // Keepalive or non-media 12-byte control header
      if (marker === 0x6f || marker === 0x1f) {
        this.recvBuf = this.recvBuf.subarray(12);
        continue;
      }

      if (marker !== 0x7f) {
        // Resync to next 0x7f marker if stream framing shifted
        const nextIdx = this.recvBuf.indexOf(0x7f, 1);
        if (nextIdx === -1) {
          this.recvBuf = Buffer.alloc(0);
          return;
        }
        this.recvBuf = this.recvBuf.subarray(nextIdx);
        continue;
      }

      const type = this.recvBuf[1];
      const totalFrame = this.recvBuf.readUInt16LE(3);
      const curFrame = this.recvBuf.readUInt16LE(5);
      const payLen = this.recvBuf.readUInt16LE(7);

      if (payLen === 0 || payLen > 20000 || totalFrame === 0 || curFrame >= totalFrame) {
        // Invalid header, skip past this byte and resync
        this.recvBuf = this.recvBuf.subarray(1);
        continue;
      }

      if (this.recvBuf.length < 12 + payLen) {
        return; // wait for more TCP bytes
      }

      const payload = Buffer.from(this.recvBuf.subarray(12, 12 + payLen));
      this.recvBuf = this.recvBuf.subarray(12 + payLen);

      // Flow-control ACK (cmd 0x138D) every 30 fragments for v31+ firmwares
      this.fragCount += 1;
      if (this.deviceVersion > 30 && this.fragCount % 30 === 0 && this.streamSocket && !this.streamSocket.destroyed) {
        const now = Date.now();
        const elapsed = Math.min(65535, Math.max(0, now - this.lastAckTime));
        this.lastAckTime = now;
        const ack = Buffer.alloc(16, 0);
        ack.writeUInt32LE(0x138d, 0);
        ack.writeUInt16LE(this.fragCount & 0xffff, 4);
        ack.writeUInt16LE(elapsed, 6);
        this.streamSocket.write(ack);
      }

      this.handleFragment(type, totalFrame, curFrame, payload);
    }
  }

  handleFragment(type, totalFrame, curFrame, payload) {
    // Video fragments: 0x00=I-frame, 0x01=P-frame, 0x28/0x29=v32+ alt video
    if (type === 0x00 || type === 0x01 || type === 0x28 || type === 0x29) {
      if (curFrame === 0 || totalFrame !== this.videoTotal) {
        this.videoFrags = [];
        this.videoTotal = totalFrame;
      }
      this.videoFrags.push(payload);
      if (curFrame !== totalFrame - 1) return;

      const full = Buffer.concat(this.videoFrags);
      this.videoFrags = [];
      if (full.length < 8) return;

      const isKeyframe = type === 0x00 || type === 0x28;
      let frameRate = 20;
      let mediaPayload;

      if (this.deviceVersion > 30 && this.aesKey) {
        if (full.length <= 16) return;
        frameRate = full.readUInt16LE(6) || 20;
        const rawMedia = full.subarray(16);
        mediaPayload =
          this.communicationVersion === 21
            ? decryptMediaPre2k(rawMedia, this.aesKey, 1)
            : decryptVideoFrame(rawMedia, this.aesKey);
      } else {
        // Legacy v<=30: unencrypted; may or may not have a 16-byte inner frame header
        const scFull = findAnnexBStartCode(full, 32);
        if (scFull) {
          if (scFull.pos >= 16) {
            frameRate = full.readUInt16LE(6) || 20;
          }
          mediaPayload = full.subarray(scFull.pos);
        } else {
          return;
        }
      }

      const sc = findAnnexBStartCode(mediaPayload, 24);
      if (!sc) return;
      if (sc.pos > 0) {
        mediaPayload = mediaPayload.subarray(sc.pos);
      }

      if (!this.detectedCodec) {
        const codec = detectVideoCodec(mediaPayload);
        if (codec) {
          this.detectedCodec = codec;
          this.emit('codec', codec);
          this.emitStatus('streaming', `Streaming ${codec.toUpperCase()} (${(this.activeSource || 'lan').toUpperCase()})`);
        }
      }

      this.emit('video', {
        data: mediaPayload,
        isKeyframe,
        frameRate,
        codec: this.detectedCodec || 'h264',
      });
      return;
    }

    // Audio fragments: 0x1A (modern G.711 A-law) or 0x16 (legacy IMA ADPCM)
    if (type === 0x1a || type === 0x16) {
      if (curFrame === 0 || totalFrame !== this.audioTotal) {
        this.audioFrags = [];
        this.audioTotal = totalFrame;
      }
      this.audioFrags.push(payload);
      if (curFrame !== totalFrame - 1) return;

      const full = Buffer.concat(this.audioFrags);
      this.audioFrags = [];

      const headerLen = type === 0x16 ? 20 : 16;
      if (full.length <= headerLen) return;
      let audioData = full.subarray(headerLen);

      if (type === 0x1a && this.deviceVersion > 30 && this.aesKey) {
        audioData =
          this.communicationVersion === 21
            ? decryptMediaPre2k(audioData, this.aesKey, 1)
            : decryptAudioFrame(audioData, this.aesKey);
      }

      this.emit('audio', { data: audioData, rawType: type });
    }
  }

  sendControl(commandName, { durationMs = 0, presetId = 1 } = {}) {
    if (!this.streamSocket || this.streamSocket.destroyed) {
      return false;
    }

    if (commandName === 'ptz_recalibrate') {
      this.clearPtzTimer();
      this.streamSocket.write(V380_COMMANDS.ptz_recalibrate);
      return true;
    }

    if (commandName === 'ptz_home' || commandName === 'ptz_preset_goto') {
      const slotNum = commandName === 'ptz_home' ? 1 : Math.max(1, Math.min(6, Number(presetId) || 1));
      this.clearPtzTimer();
      const pkt = buildPtzPresetPacket(PTZX_ACTIONS.goto, slotNum - 1);
      this.streamSocket.write(pkt);
      return true;
    }

    if (commandName === 'ptz_set_home' || commandName === 'ptz_preset_save') {
      const slotNum = commandName === 'ptz_set_home' ? 1 : Math.max(1, Math.min(6, Number(presetId) || 1));
      this.clearPtzTimer();
      // Send ADD (100) then RESET/OVERWRITE (102) so both empty and existing hardware slots save cleanly
      this.streamSocket.write(buildPtzPresetPacket(PTZX_ACTIONS.add, slotNum - 1));
      setTimeout(() => {
        if (this.streamSocket && !this.streamSocket.destroyed) {
          this.streamSocket.write(buildPtzPresetPacket(PTZX_ACTIONS.reset, slotNum - 1));
        }
      }, 80);
      return true;
    }

    if (commandName === 'ptz_preset_del') {
      const slotNum = Math.max(1, Math.min(6, Number(presetId) || 1));
      this.streamSocket.write(buildPtzPresetPacket(PTZX_ACTIONS.delete, slotNum - 1));
      return true;
    }

    const payload = V380_COMMANDS[commandName];
    if (!payload) {
      return false;
    }

    const isPtzMove =
      commandName === 'ptz_up' ||
      commandName === 'ptz_down' ||
      commandName === 'ptz_left' ||
      commandName === 'ptz_right';

    if (isPtzMove) {
      this.clearPtzTimer();
      this.streamSocket.write(payload);
      // Auto-stop after requested nudge duration or 5s safety ceiling so motors never run away
      const autoStopMs = durationMs > 0 ? Math.min(5000, Math.max(120, Number(durationMs))) : 5000;
      this.ptzStopTimer = setTimeout(() => {
        this.ptzStopTimer = null;
        if (this.streamSocket && !this.streamSocket.destroyed) {
          this.streamSocket.write(V380_COMMANDS.ptz_stop);
        }
      }, autoStopMs);
      return true;
    }

    if (commandName === 'ptz_stop') {
      this.clearPtzTimer();
      return this.streamSocket.write(payload);
    }

    if (commandName === 'ptz_auto_h' || commandName === 'ptz_auto_v') {
      this.clearPtzTimer();
      return this.streamSocket.write(payload);
    }

    if (commandName === 'siren_on') {
      this.stopSiren();
      this.streamSocket.write(payload);
      let count = 0;
      this.sirenTimer = setInterval(() => {
        count += 1;
        if (count >= 10 || !this.streamSocket || this.streamSocket.destroyed) {
          this.stopSiren();
          return;
        }
        this.streamSocket.write(V380_COMMANDS.siren_on);
      }, 500);
      return true;
    }

    if (commandName === 'siren_off') {
      this.stopSiren();
      return this.streamSocket.write(payload);
    }

    return this.streamSocket.write(payload);
  }

  clearPtzTimer() {
    if (this.ptzStopTimer) {
      clearTimeout(this.ptzStopTimer);
      this.ptzStopTimer = null;
    }
  }

  stopSiren() {
    if (this.sirenTimer) {
      clearInterval(this.sirenTimer);
      this.sirenTimer = null;
    }
  }

  emitStatus(state, message) {
    this.emit('status', {
      state,
      message,
      source: this.activeSource,
      host: this.activeHost,
      width: this.width,
      height: this.height,
      deviceVersion: this.deviceVersion,
      codec: this.detectedCodec,
      capabilities: this.capabilities,
    });
  }

  stop() {
    this.stopped = true;
    this.clearStallWatchdog();
    this.clearPtzTimer();
    this.stopSiren();
    if (this.streamSocket) {
      try {
        this.streamSocket.destroy();
      } catch {
        // ignore
      }
      this.streamSocket = null;
    }
  }
}

module.exports = {
  V380Client,
  encryptV380Password,
  generateMediaKey,
  decryptVideoFrame,
  decryptAudioFrame,
  decryptMediaPre2k,
  findAnnexBStartCode,
  detectVideoCodec,
  buildAuthPacket,
  buildStreamLoginPacket,
  buildStreamStartPacket,
};
