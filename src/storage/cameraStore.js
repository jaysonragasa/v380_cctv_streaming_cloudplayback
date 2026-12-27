'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseV380Qr } = require('../v380/qrParser');

const ALLOWED_PROTOCOLS = new Set(['v380-auto', 'v380-lan', 'v380-cloud', 'rtsp', 'webcam']);
const ALLOWED_QUALITIES = new Set(['hd', 'sd']);
const ALLOWED_MODES = new Set(['mse', 'mjpeg']);
const ALLOWED_WEBCAM_RES = new Set(['480p', '720p', '1080p']);

class CameraStore {
  constructor(dataDir) {
    this.dataDir = dataDir || path.join(process.cwd(), 'data');
    this.camerasFile = path.join(this.dataDir, 'cameras.json');
    this.keyFile = path.join(this.dataDir, '.secret.key');
    this.ensureDir();
    this.key = this.loadOrCreateKey();
    this.cameras = this.loadCameras();
  }

  ensureDir() {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
  }

  loadOrCreateKey() {
    if (fs.existsSync(this.keyFile)) {
      const hex = fs.readFileSync(this.keyFile, 'utf8').trim();
      const buf = Buffer.from(hex, 'hex');
      if (buf.length === 32) return buf;
    }
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFile, key.toString('hex'), { mode: 0o600 });
    return key;
  }

  encryptSecret(plaintext) {
    if (!plaintext) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
  }

  decryptSecret(value) {
    if (!value) return '';
    if (!String(value).startsWith('enc:v1:')) return String(value);
    const parts = String(value).split(':');
    if (parts.length !== 5) return '';
    try {
      const iv = Buffer.from(parts[2], 'hex');
      const tag = Buffer.from(parts[3], 'hex');
      const data = Buffer.from(parts[4], 'hex');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      return '';
    }
  }

  loadCameras() {
    if (!fs.existsSync(this.camerasFile)) {
      return [];
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.camerasFile, 'utf8'));
      if (!Array.isArray(raw)) return [];
      return raw.map((item) => ({
        ...item,
        password: this.decryptSecret(item.passwordEnc || item.password || ''),
      }));
    } catch {
      return [];
    }
  }

  save() {
    this.ensureDir();
    const serialized = this.cameras.map((cam) => {
      const { password, ...rest } = cam;
      return {
        ...rest,
        passwordEnc: this.encryptSecret(password || ''),
      };
    });
    const tmp = `${this.camerasFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serialized, null, 2), 'utf8');
    fs.renameSync(tmp, this.camerasFile);
  }

  sanitize(cam) {
    return {
      id: cam.id,
      name: cam.name,
      protocol: cam.protocol,
      deviceId: cam.deviceId || '',
      model: cam.model || '',
      qrCode: cam.qrCode || '',
      ip: cam.ip || '',
      port: cam.port,
      rtspUrl: cam.rtspUrl || '',
      webcamDeviceId: cam.webcamDeviceId || '',
      webcamLabel: cam.webcamLabel || '',
      webcamResolution: cam.webcamResolution || '720p',
      username: cam.username || 'admin',
      hasPassword: Boolean(cam.password),
      quality: cam.quality || 'hd',
      renderMode: cam.renderMode || 'mse',
      micEnabled: Boolean(cam.micEnabled),
      autoStart: cam.autoStart !== false,
      createdAt: cam.createdAt,
      updatedAt: cam.updatedAt,
    };
  }

  list() {
    return this.cameras.map((c) => this.sanitize(c));
  }

  listInternal() {
    return this.cameras.map((c) => ({ ...c }));
  }

  getInternal(id) {
    const cam = this.cameras.find((c) => c.id === id);
    return cam ? { ...cam } : null;
  }

  get(id) {
    const cam = this.cameras.find((c) => c.id === id);
    return cam ? this.sanitize(cam) : null;
  }

  normalizeInput(input, existing = null) {
    const protocol = ALLOWED_PROTOCOLS.has(input.protocol)
      ? input.protocol
      : existing
        ? existing.protocol
        : 'v380-auto';

    let qrCode = input.qrCode !== undefined ? String(input.qrCode || '').trim() : existing?.qrCode || '';
    let deviceId = input.deviceId !== undefined ? String(input.deviceId || '').trim() : existing?.deviceId || '';
    let model = input.model !== undefined ? String(input.model || '').trim() : existing?.model || '';

    // Allow pasting full QR string into either qrCode or deviceId field
    const qrParsed = parseV380Qr(qrCode) || parseV380Qr(deviceId);
    if (qrParsed) {
      if (!deviceId || deviceId.includes('^')) {
        deviceId = qrParsed.deviceId;
      }
      if (!model && qrParsed.model) {
        model = qrParsed.model;
      }
      if (!qrCode && input.deviceId && String(input.deviceId).includes('^')) {
        qrCode = String(input.deviceId).trim();
      }
    }

    const ip = input.ip !== undefined ? String(input.ip || '').trim() : existing?.ip || '';
    const rtspUrl = input.rtspUrl !== undefined ? String(input.rtspUrl || '').trim() : existing?.rtspUrl || '';
    const webcamDeviceId =
      input.webcamDeviceId !== undefined ? String(input.webcamDeviceId || '').trim() : existing?.webcamDeviceId || '';
    const webcamLabel =
      input.webcamLabel !== undefined ? String(input.webcamLabel || '').trim() : existing?.webcamLabel || '';
    const webcamResolution = ALLOWED_WEBCAM_RES.has(input.webcamResolution)
      ? input.webcamResolution
      : existing?.webcamResolution || '720p';
    const defaultPort = protocol === 'rtsp' ? 554 : 8800;
    const rawPort = input.port !== undefined && input.port !== '' ? Number(input.port) : existing?.port || defaultPort;
    const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : defaultPort;

    const username =
      input.username !== undefined
        ? String(input.username || '').trim() || 'admin'
        : existing?.username || 'admin';

    // When editing, keep existing password if password field is omitted or null
    const password =
      input.password !== undefined && input.password !== null
        ? String(input.password)
        : existing?.password || '';

    const quality = ALLOWED_QUALITIES.has(input.quality) ? input.quality : existing?.quality || 'hd';
    const renderMode = ALLOWED_MODES.has(input.renderMode) ? input.renderMode : existing?.renderMode || 'mse';
    const micEnabled = input.micEnabled !== undefined ? Boolean(input.micEnabled) : Boolean(existing?.micEnabled);
    const autoStart = input.autoStart !== undefined ? Boolean(input.autoStart) : existing ? existing.autoStart : true;

    let name = input.name !== undefined ? String(input.name || '').trim() : existing?.name || '';
    if (!name) {
      if (protocol === 'webcam') {
        name = webcamLabel || `Local Webcam ${this.cameras.length + 1}`;
      } else if (deviceId) {
        name = model ? `V380 ${deviceId} (${model})` : `V380 ${deviceId}`;
      } else if (ip) {
        name = `CCTV ${ip}`;
      } else {
        name = `Camera ${this.cameras.length + 1}`;
      }
    }

    // Validation
    if (protocol.startsWith('v380')) {
      if (!/^\d{5,10}$/.test(deviceId)) {
        throw new Error('V380 cameras require a numeric Device ID (or paste the V380^... QR code).');
      }
    } else if (protocol === 'rtsp') {
      if (!rtspUrl && !ip) {
        throw new Error('RTSP cameras require an IP address or full rtsp:// URL.');
      }
    }

    return {
      name,
      protocol,
      deviceId,
      model,
      qrCode,
      ip,
      port,
      rtspUrl,
      webcamDeviceId,
      webcamLabel,
      webcamResolution,
      username,
      password,
      quality,
      renderMode,
      micEnabled,
      autoStart,
    };
  }

  add(input) {
    const normalized = this.normalizeInput(input, null);
    const now = new Date().toISOString();
    const cam = {
      id: `cam_${crypto.randomBytes(6).toString('hex')}`,
      ...normalized,
      createdAt: now,
      updatedAt: now,
    };
    this.cameras.push(cam);
    this.save();
    return { internal: { ...cam }, public: this.sanitize(cam) };
  }

  update(id, patch) {
    const idx = this.cameras.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    const existing = this.cameras[idx];
    const normalized = this.normalizeInput(patch, existing);
    const updated = {
      ...existing,
      ...normalized,
      updatedAt: new Date().toISOString(),
    };
    this.cameras[idx] = updated;
    this.save();
    return { internal: { ...updated }, public: this.sanitize(updated) };
  }

  remove(id) {
    const idx = this.cameras.findIndex((c) => c.id === id);
    if (idx === -1) return false;
    this.cameras.splice(idx, 1);
    this.save();
    return true;
  }

  reorder(ids) {
    if (!Array.isArray(ids)) {
      throw new Error('ids must be an array of camera IDs');
    }
    const byId = new Map(this.cameras.map((c) => [c.id, c]));
    const next = [];
    const seen = new Set();
    for (const id of ids) {
      const cam = byId.get(id);
      if (cam && !seen.has(id)) {
        next.push(cam);
        seen.add(id);
      }
    }
    for (const cam of this.cameras) {
      if (!seen.has(cam.id)) {
        next.push(cam);
      }
    }
    this.cameras = next;
    this.save();
    return this.list();
  }
}

module.exports = { CameraStore };
