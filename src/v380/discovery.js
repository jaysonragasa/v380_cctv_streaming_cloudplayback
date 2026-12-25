'use strict';

const dgram = require('dgram');
const os = require('os');

const SEARCH_CMD = Buffer.from('NVDEVSEARCH^100', 'ascii');
const DISCOVERY_TARGET_PORT = 10008;
const DISCOVERY_LISTEN_PORT = 10009;

function getBroadcastAddresses() {
  const addrs = new Set(['255.255.255.255']);
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const iface of list) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (!iface.address || !iface.netmask) continue;
      const ipParts = iface.address.split('.').map(Number);
      const maskParts = iface.netmask.split('.').map(Number);
      if (ipParts.length === 4 && maskParts.length === 4) {
        const bcast = ipParts.map((p, idx) => (p | (~maskParts[idx] & 255))).join('.');
        addrs.add(bcast);
      }
    }
  }
  return Array.from(addrs);
}

function parseDiscoveryPacket(text, sourceIp) {
  const parts = text.split('^');
  if (parts.length < 13 || parts[0] !== 'NVDEVRESULT') {
    return null;
  }
  const mac = (parts[2] || '').trim().toLowerCase();
  const ip = (parts[3] || sourceIp || '').trim();
  const subnet = (parts[4] || '').trim();
  const gateway = (parts[5] || '').trim();
  const deviceId = (parts[12] || '').trim();

  if (!deviceId && !ip) return null;

  return {
    deviceId,
    ip: ip || sourceIp,
    mac,
    subnet,
    gateway,
    sourceIp,
    port: 8800,
    raw: parts,
  };
}

/**
 * Broadcasts V380 LAN discovery probes and collects responding cameras.
 * @param {object} [options]
 * @param {number} [options.timeoutMs=2200]
 * @param {number} [options.retries=4]
 * @returns {Promise<Array<{deviceId:string, ip:string, mac:string, subnet:string, gateway:string, port:number}>>}
 */
function discoverV380Cameras({ timeoutMs = 2200, retries = 4 } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let closed = false;
    let retryTimer = null;
    let doneTimer = null;

    const finish = () => {
      if (closed) return;
      closed = true;
      if (retryTimer) clearInterval(retryTimer);
      if (doneTimer) clearTimeout(doneTimer);
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve(Array.from(found.values()));
    };

    socket.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      const parsed = parseDiscoveryPacket(text, rinfo.address);
      if (!parsed) return;
      const key = parsed.deviceId || parsed.mac || parsed.ip;
      if (!found.has(key)) {
        found.set(key, parsed);
      }
    });

    const runFallbackSocket = () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
      const fallback = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      let fbClosed = false;
      const finishFb = () => {
        if (fbClosed || closed) return;
        fbClosed = true;
        closed = true;
        try { fallback.close(); } catch {}
        resolve(Array.from(found.values()));
      };
      fallback.on('message', (msg, rinfo) => {
        const parsed = parseDiscoveryPacket(msg.toString('utf8'), rinfo.address);
        if (parsed) {
          const key = parsed.deviceId || parsed.mac || parsed.ip;
          if (!found.has(key)) found.set(key, parsed);
        }
      });
      fallback.on('error', finishFb);
      fallback.bind(0, () => {
        try { fallback.setBroadcast(true); } catch {}
        const targets = getBroadcastAddresses();
        let sent = 0;
        const sendFb = () => {
          if (fbClosed) return;
          for (const target of targets) {
            fallback.send(SEARCH_CMD, 0, SEARCH_CMD.length, DISCOVERY_TARGET_PORT, target, () => {});
          }
          sent += 1;
          if (sent >= retries && retryTimer) {
            clearInterval(retryTimer);
            retryTimer = null;
          }
        };
        sendFb();
        const interval = Math.max(250, Math.floor(timeoutMs / Math.max(retries, 1)));
        retryTimer = setInterval(sendFb, interval);
        doneTimer = setTimeout(finishFb, timeoutMs);
      });
    };

    socket.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE' && !closed) {
        runFallbackSocket();
        return;
      }
      finish();
    });

    const startProbing = () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // ignore
      }
      const targets = getBroadcastAddresses();
      let sent = 0;

      const sendOnce = () => {
        if (closed) return;
        for (const target of targets) {
          socket.send(SEARCH_CMD, 0, SEARCH_CMD.length, DISCOVERY_TARGET_PORT, target, () => {});
        }
        sent += 1;
        if (sent >= retries && retryTimer) {
          clearInterval(retryTimer);
          retryTimer = null;
        }
      };

      sendOnce();
      const interval = Math.max(250, Math.floor(timeoutMs / Math.max(retries, 1)));
      retryTimer = setInterval(sendOnce, interval);
      doneTimer = setTimeout(finish, timeoutMs);
    };

    // Prefer binding to 10009 (where V380 cameras reply), fallback to any ephemeral port if busy
    socket.bind(DISCOVERY_LISTEN_PORT, () => {
      startProbing();
    });
  });
}

module.exports = {
  discoverV380Cameras,
  parseDiscoveryPacket,
  getBroadcastAddresses,
};
