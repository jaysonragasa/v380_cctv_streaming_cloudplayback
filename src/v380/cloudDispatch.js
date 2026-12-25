'use strict';

const crypto = require('crypto');
const net = require('net');

const DISPATCH_URL = 'http://dispa1.av380.net:8001/api/v1/get_stream_server';
const DEFAULT_PLATFORM = 10001; // 20001 for pano devices

function computeDispatchSign(deviceId, platform, timestamp) {
  const base = `dev_id=${deviceId}&platform=${platform}&timestamp=${timestamp}hsdata2022`;
  return crypto.createHash('sha1').update(base, 'utf8').digest('hex').toLowerCase();
}

function isTcpReachable(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Resolves a reachable V380 Cloud Relay server IP for the given numeric device ID.
 */
async function resolveCloudRelayServer(deviceId, { port = 8800, platform = DEFAULT_PLATFORM, timeoutMs = 6000 } = {}) {
  const numericId = Number(deviceId);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw new Error(`Invalid numeric V380 Device ID: ${deviceId}`);
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const sign = computeDispatchSign(numericId, platform, timestamp);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let json;
  try {
    const res = await fetch(DISPATCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dev_id: numericId,
        platform,
        timestamp,
        sign,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Cloud dispatch HTTP ${res.status}`);
    }
    json = await res.json();
  } finally {
    clearTimeout(timer);
  }

  if (!json || json.code !== 2000 || !Array.isArray(json.data) || json.data.length === 0) {
    throw new Error(`Cloud dispatch failed (code=${json ? json.code : 'unknown'})`);
  }

  for (const item of json.data) {
    const host = item && (item.ip || item.domain);
    if (!host) continue;
    const ok = await isTcpReachable(host, port, 3000);
    if (ok) {
      return { ip: host, domain: item.domain || '' };
    }
  }

  throw new Error('No reachable V380 cloud relay server found');
}

module.exports = {
  resolveCloudRelayServer,
  computeDispatchSign,
  isTcpReachable,
};
