'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_LIST_HOST = '47.75.159.225:8080';
const DEFAULT_STREAM_HOST = '47.86.94.130';
const DEFAULT_STREAM_PORT = 443;

/**
 * Extracts V380 cloud playback auth (userId, accessToken, listHost, streamHost) from a PCAP buffer.
 */
function extractCloudAuthFromPcap(pcapBuf) {
  if (!Buffer.isBuffer(pcapBuf) || pcapBuf.length < 64) {
    throw new Error('Invalid PCAP file');
  }
  const text = pcapBuf.toString('latin1');
  const match = text.match(/GET \/list\.php\?param=([A-Za-z0-9+/=%_-]+)/);
  if (!match) {
    throw new Error('No V380 /list.php cloud request found in this PCAP. Open Replay -> Cloud while capturing.');
  }

  const rawParam = Buffer.from(decodeURIComponent(match[1]), 'base64').toString('utf8');
  const obj = JSON.parse(rawParam);
  if (!obj.user_id || !obj.access_token) {
    throw new Error('Could not find user_id and access_token inside /list.php request.');
  }

  let listHost = DEFAULT_LIST_HOST;
  const hostMatch = text.slice(match.index, match.index + 500).match(/Host:\s*([0-9a-zA-Z.:-]+)/i);
  if (hostMatch && hostMatch[1]) {
    listHost = hostMatch[1].trim();
  }

  // Also try to detect playback server IP (443 binary cmd=200 packet containing user_id + token)
  let streamHost = DEFAULT_STREAM_HOST;
  let streamPort = DEFAULT_STREAM_PORT;
  const magic = pcapBuf.readUInt32LE(0);
  if (magic === 0xa1b2c3d4 || magic === 0xa1b23c4d) {
    const linkType = pcapBuf.readUInt32LE(20);
    const ipOff = linkType === 1 ? 14 : linkType === 113 ? 16 : 0;
    let off = 24;
    while (off + 16 <= pcapBuf.length) {
      const capLen = pcapBuf.readUInt32LE(off + 8);
      off += 16;
      if (off + capLen > pcapBuf.length) break;
      const d = pcapBuf.subarray(off, off + capLen);
      off += capLen;
      if (d.length < ipOff + 40 || (d[ipOff] >> 4) !== 4 || d[ipOff + 9] !== 6) continue;
      const ihl = (d[ipOff] & 0x0f) * 4;
      const total = d.readUInt16BE(ipOff + 2);
      const l4 = d.subarray(ipOff + ihl, Math.min(d.length, ipOff + total));
      if (l4.length < 20) continue;
      const dp = l4.readUInt16BE(2);
      const pay = l4.subarray((l4[12] >> 4) * 4);
      if (pay.length === 128 && pay.readUInt32LE(0) === 200 && pay.readUInt32LE(4) === Number(obj.user_id)) {
        streamHost = [...d.subarray(ipOff + 16, ipOff + 20)].join('.');
        streamPort = dp;
        break;
      }
    }
  }

  return {
    userId: Number(obj.user_id),
    accessToken: String(obj.access_token).trim(),
    deviceId: obj.device_id ? String(obj.device_id) : '',
    listHost,
    streamHost,
    streamPort,
  };
}

class CloudStore {
  constructor(dataDir) {
    this.dataDir = dataDir || path.join(process.cwd(), 'data');
    this.configFile = path.join(this.dataDir, 'cloud.json');
    this.keyFile = path.join(this.dataDir, '.secret.key');
    this.ensureDir();
    this.key = this.loadOrCreateKey();
    this.config = this.load();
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

  load() {
    const defaults = {
      userId: 0,
      accessToken: '',
      listHost: DEFAULT_LIST_HOST,
      streamHost: DEFAULT_STREAM_HOST,
      streamPort: DEFAULT_STREAM_PORT,
      updatedAt: '',
    };
    if (!fs.existsSync(this.configFile)) return defaults;
    try {
      const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      return {
        userId: Number(raw.userId) || 0,
        accessToken: this.decryptSecret(raw.accessTokenEnc || ''),
        listHost: raw.listHost || DEFAULT_LIST_HOST,
        streamHost: raw.streamHost || DEFAULT_STREAM_HOST,
        streamPort: Number(raw.streamPort) || DEFAULT_STREAM_PORT,
        updatedAt: raw.updatedAt || '',
      };
    } catch {
      return defaults;
    }
  }

  getInternal() {
    return { ...this.config };
  }

  getPublic() {
    return {
      configured: Boolean(this.config.userId && this.config.accessToken),
      userId: this.config.userId || 0,
      hasToken: Boolean(this.config.accessToken),
      listHost: this.config.listHost,
      streamHost: this.config.streamHost,
      streamPort: this.config.streamPort,
      updatedAt: this.config.updatedAt,
    };
  }

  save(patch = {}) {
    const userId = patch.userId !== undefined && patch.userId !== '' ? Number(patch.userId) : this.config.userId;
    const accessToken =
      patch.accessToken !== undefined && patch.accessToken !== null && String(patch.accessToken).trim() !== ''
        ? String(patch.accessToken).trim()
        : this.config.accessToken;
    const listHost = patch.listHost ? String(patch.listHost).trim() : this.config.listHost || DEFAULT_LIST_HOST;
    const streamHost = patch.streamHost ? String(patch.streamHost).trim() : this.config.streamHost || DEFAULT_STREAM_HOST;
    const streamPort = patch.streamPort ? Number(patch.streamPort) : this.config.streamPort || DEFAULT_STREAM_PORT;

    if (!Number.isInteger(userId) || userId <= 0) {
      throw new Error('A valid numeric V380 Account User ID is required.');
    }
    if (!accessToken) {
      throw new Error('V380 Cloud Access Token is required.');
    }

    this.config = {
      userId,
      accessToken,
      listHost,
      streamHost,
      streamPort,
      updatedAt: new Date().toISOString(),
    };

    this.ensureDir();
    const disk = {
      userId: this.config.userId,
      accessTokenEnc: this.encryptSecret(this.config.accessToken),
      listHost: this.config.listHost,
      streamHost: this.config.streamHost,
      streamPort: this.config.streamPort,
      updatedAt: this.config.updatedAt,
    };
    const tmp = `${this.configFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(disk, null, 2), 'utf8');
    fs.renameSync(tmp, this.configFile);
    return this.getPublic();
  }
}

module.exports = {
  CloudStore,
  extractCloudAuthFromPcap,
  DEFAULT_LIST_HOST,
  DEFAULT_STREAM_HOST,
  DEFAULT_STREAM_PORT,
};
