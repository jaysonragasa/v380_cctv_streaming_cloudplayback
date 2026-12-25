'use strict';

const crypto = require('crypto');

/**
 * Decodes a V380 Pro Share QR payload ("HSS^<base64-json>").
 */
function parseHssShareQr(trimmed) {
  if (!trimmed.startsWith('HSS^')) return null;
  try {
    const jsonStr = Buffer.from(trimmed.slice(4), 'base64').toString('utf8');
    const obj = JSON.parse(jsonStr);
    const deviceId = obj && obj.did ? String(obj.did) : '';
    if (!/^\d{5,10}$/.test(deviceId)) return null;

    let username = '';
    let password = '';
    if (obj.akey && obj.msg) {
      const key = Buffer.from(obj.akey, 'base64');
      const cipherBuf = Buffer.from(obj.msg, 'hex');
      if (key.length === 16 && cipherBuf.length >= 16 && cipherBuf.length % 16 === 0) {
        const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
        const decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]).toString('utf8');
        const parts = decrypted.split('#');
        if (parts[0]) username = Buffer.from(parts[0], 'base64').toString('utf8');
        if (parts[1]) password = Buffer.from(parts[1], 'base64').toString('utf8');
      }
    }

    return {
      prefix: 'HSS',
      deviceId,
      model: '',
      accountId: obj.accout ? String(obj.accout) : '',
      username,
      password,
      expiresAt: obj.exp ? new Date(Number(obj.exp)).toISOString() : '',
      raw: trimmed,
    };
  } catch {
    return null;
  }
}

/**
 * Parses a V380 / V380 Pro camera QR payload, HSS^ Share QR payload, or bare Device ID.
 * Example sticker QR: V380^12345678^AlT3710D^3^2^1909170001^20240101000000
 * Example share QR:   HSS^eyJhY2NvdXQiOi...
 */
function parseV380Qr(input) {
  if (!input || typeof input !== 'string') {
    return null;
  }
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('HSS^')) {
    return parseHssShareQr(trimmed);
  }

  // Bare numeric Device ID
  if (/^\d{5,10}$/.test(trimmed)) {
    return {
      prefix: 'V380',
      deviceId: trimmed,
      model: '',
      deviceType: '',
      subType: '',
      batchSerial: '',
      timestamp: '',
      raw: trimmed,
    };
  }

  // Caret-delimited V380 QR string
  const parts = trimmed.split('^');
  if (parts.length >= 2 && /^\d{5,10}$/.test(parts[1].trim())) {
    return {
      prefix: parts[0].trim() || 'V380',
      deviceId: parts[1].trim(),
      model: (parts[2] || '').trim(),
      deviceType: (parts[3] || '').trim(),
      subType: (parts[4] || '').trim(),
      batchSerial: (parts[5] || '').trim(),
      timestamp: (parts[6] || '').trim(),
      raw: trimmed,
    };
  }

  // Fallback: extract MV<digits> hotspot name or embedded 7-10 digit ID
  const mvMatch = trimmed.match(/MV(\d{6,10})/i);
  if (mvMatch) {
    return {
      prefix: 'V380',
      deviceId: mvMatch[1],
      model: '',
      deviceType: '',
      subType: '',
      batchSerial: '',
      timestamp: '',
      raw: trimmed,
    };
  }

  return null;
}

module.exports = { parseV380Qr };
