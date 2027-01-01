'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const WebSocket = require('ws');

const { parseV380Qr } = require('../src/v380/qrParser');
const { parseDiscoveryPacket } = require('../src/v380/discovery');
const { computeDispatchSign } = require('../src/v380/cloudDispatch');
const {
  encryptV380Password,
  generateMediaKey,
  decryptVideoFrame,
  decryptAudioFrame,
  detectVideoCodec,
  findAnnexBStartCode,
  buildAuthPacket,
} = require('../src/v380/client');
const { analyzeVideoFile } = require('../src/v380/videoAnalyzer');
const { CloudAnalysisStore } = require('../src/storage/cloudAnalysisStore');
const { CloudDownloadStore } = require('../src/storage/cloudDownloadStore');
const { V380_COMMANDS, buildPtzPresetPacket, PTZX_ACTIONS } = require('../src/v380/commands');
const { CameraStore } = require('../src/storage/cameraStore');
const { CloudStore, extractCloudAuthFromPcap } = require('../src/storage/cloudStore');
const { buildRtspUrl } = require('../src/stream/cameraSession');
const { createAppServer } = require('../src/server');

test('parseV380Qr parses user V380 QR string, bare IDs, and MV hotspot names', () => {
  const parsed = parseV380Qr('V380^12345678^AlT3710D^3^2^1909170001^20240101000000');
  assert.ok(parsed);
  assert.equal(parsed.prefix, 'V380');
  assert.equal(parsed.deviceId, '12345678');
  assert.equal(parsed.model, 'AlT3710D');
  assert.equal(parsed.deviceType, '3');
  assert.equal(parsed.subType, '2');
  assert.equal(parsed.batchSerial, '1909170001');
  assert.equal(parsed.timestamp, '20240101000000');

  const bare = parseV380Qr('12345678');
  assert.equal(bare.deviceId, '12345678');

  const mv = parseV380Qr('MV12345678');
  assert.equal(mv.deviceId, '12345678');

  assert.equal(parseV380Qr('not-a-camera'), null);
});

test('encryptV380Password double-AES-128-ECB decrypts back to original password', () => {
  const pw = 'MySecret#2026';
  const enc = encryptV380Password(pw);
  assert.equal(enc.length, 64);

  const randomKey = enc.subarray(0, 16);
  const cipherText = enc.subarray(16);

  const d2 = crypto.createDecipheriv('aes-128-ecb', randomKey, null);
  d2.setAutoPadding(false);
  const step1 = Buffer.concat([d2.update(cipherText), d2.final()]);

  const d1 = crypto.createDecipheriv('aes-128-ecb', Buffer.from('macrovideo+*#!^@', 'ascii'), null);
  d1.setAutoPadding(false);
  const plain = Buffer.concat([d1.update(step1), d1.final()]);

  const recovered = plain.toString('utf8').replace(/\0+$/, '');
  assert.equal(recovered, pw);
});

test('generateMediaKey and decryptVideoFrame / decryptAudioFrame match V380 v31+ encryption', () => {
  const ticket = 0x12345678;
  const key = generateMediaKey(ticket);
  assert.equal(key.length, 16);
  assert.equal(key.readUInt32LE(0), ticket);

  // Build 180-byte synthetic frame and encrypt in V380 80-byte-stride (64 enc + 16 plain) pattern
  const original = crypto.randomBytes(180);
  const encrypted = Buffer.from(original);
  const enc = crypto.createCipheriv('aes-128-ecb', key, null);
  enc.setAutoPadding(false);
  for (let offset = 0; offset + 64 <= encrypted.length; offset += 80) {
    enc.update(encrypted.subarray(offset, offset + 64)).copy(encrypted, offset);
  }

  assert.notDeepEqual(encrypted, original);
  const decrypted = decryptVideoFrame(encrypted, key);
  assert.deepEqual(decrypted, original);

  // Audio full-block AES-ECB roundtrip
  const audioOrig = crypto.randomBytes(50);
  const audioEnc = Buffer.from(audioOrig);
  const encA = crypto.createCipheriv('aes-128-ecb', key, null);
  encA.setAutoPadding(false);
  encA.update(audioEnc.subarray(0, 48)).copy(audioEnc, 0);
  assert.deepEqual(decryptAudioFrame(audioEnc, key), audioOrig);
});

test('detectVideoCodec and findAnnexBStartCode distinguish H.264 vs HEVC', () => {
  const h264Sample = Buffer.from([
    0xaa, 0xbb,
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e,
    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80,
  ]);
  const sc = findAnnexBStartCode(h264Sample);
  assert.deepEqual(sc, { pos: 2, scLen: 4 });
  assert.equal(detectVideoCodec(h264Sample.subarray(sc.pos)), 'h264');

  const hevcSample = Buffer.from([
    0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01,
    0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x01,
  ]);
  assert.equal(detectVideoCodec(hevcSample), 'hevc');
});

test('parseDiscoveryPacket and computeDispatchSign work cleanly', () => {
  const pkt = 'NVDEVRESULT^1^AA:BB:CC:11:22:33^192.168.1.44^255.255.255.0^192.168.1.1^0^0^0^0^0^0^12345678^1^2^3';
  const dev = parseDiscoveryPacket(pkt, '192.168.1.44');
  assert.equal(dev.deviceId, '12345678');
  assert.equal(dev.ip, '192.168.1.44');
  assert.equal(dev.mac, 'aa:bb:cc:11:22:33');

  const sign = computeDispatchSign(12345678, 10001, 1700000000);
  assert.match(sign, /^[0-9a-f]{40}$/);
});

test('CameraStore encrypts passwords at rest, hides them in public list, and supports multiple CCTVs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-store-'));
  try {
    const store = new CameraStore(tmpDir);
    const cam1 = store.add({
      qrCode: 'V380^12345678^AlT3710D^3^2^1909170001^20240101000000',
      username: 'admin',
      password: 'SuperSecretPassword1!',
      protocol: 'v380-auto',
    });
    const cam2 = store.add({
      name: 'Backyard RTSP',
      protocol: 'rtsp',
      rtspUrl: '192.168.1.88/live/ch00_1',
      username: 'viewer',
      password: 'BackyardPassword2!',
    });

    assert.equal(cam1.public.deviceId, '12345678');
    assert.equal(cam1.public.hasPassword, true);
    assert.equal(cam1.public.password, undefined);
    assert.equal(cam2.public.hasPassword, true);

    // Raw file on disk must NOT contain plaintext passwords
    const rawFile = fs.readFileSync(path.join(tmpDir, 'cameras.json'), 'utf8');
    assert.equal(rawFile.includes('SuperSecretPassword1!'), false);
    assert.equal(rawFile.includes('BackyardPassword2!'), false);
    assert.equal(rawFile.includes('enc:v1:'), true);

    // Reload from disk and verify decryption + password preservation on partial edit
    const reloaded = new CameraStore(tmpDir);
    assert.equal(reloaded.list().length, 2);
    assert.equal(reloaded.getInternal(cam1.public.id).password, 'SuperSecretPassword1!');

    reloaded.update(cam1.public.id, { name: 'Front Porch V380' });
    assert.equal(reloaded.getInternal(cam1.public.id).password, 'SuperSecretPassword1!');
    assert.equal(reloaded.get(cam1.public.id).name, 'Front Porch V380');

    // Verify RTSP URL builder handles bare host/path with credentials
    const url = buildRtspUrl(reloaded.getInternal(cam2.public.id));
    assert.equal(url, 'rtsp://viewer:BackyardPassword2!@192.168.1.88:554/live/ch00_1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/**
 * Generates a small real Annex-B H.264 keyframe clip using FFmpeg so we can test the full
 * V380 encrypted protocol -> Node.js -> FFmpeg -> WebSocket fMP4/MJPEG pipeline end-to-end!
 */
function generateSampleH264Frames() {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', 'testsrc2=size=320x180:rate=10',
      '-t', '1.5',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-profile:v', 'baseline',
      '-pix_fmt', 'yuv420p',
      '-g', '5',
      '-keyint_min', '5',
      '-bf', '0',
      '-f', 'h264',
      'pipe:1',
    ],
    { maxBuffer: 10 * 1024 * 1024, windowsHide: true }
  );

  // Split into Annex-B access units starting on SPS (00 00 00 01 67)
  const units = [];
  let start = 0;
  for (let i = 4; i < raw.length - 4; i++) {
    if (raw[i] === 0 && raw[i + 1] === 0 && raw[i + 2] === 0 && raw[i + 3] === 1) {
      const nalType = raw[i + 4] & 0x1f;
      if (nalType === 7 && i > start) {
        units.push(raw.subarray(start, i));
        start = i;
      }
    }
  }
  if (start < raw.length) units.push(raw.subarray(start));
  return units;
}

function startMockV380Camera({ deviceId, username, password, sampleFrames }) {
  const receivedControls = [];
  const authTicket = 0x0a0b0c0d;
  const mediaKey = generateMediaKey(authTicket);

  const server = net.createServer((socket) => {
    let stage = 'init';
    let streamTimer = null;
    socket.on('error', () => {
      if (streamTimer) clearInterval(streamTimer);
    });

    const decryptIncomingPassword = (buf, offset) => {
      const rk = buf.subarray(offset, offset + 16);
      const ct = buf.subarray(offset + 16, offset + 64);
      const d2 = crypto.createDecipheriv('aes-128-ecb', rk, null);
      d2.setAutoPadding(false);
      const s1 = Buffer.concat([d2.update(ct), d2.final()]);
      const d1 = crypto.createDecipheriv('aes-128-ecb', Buffer.from('macrovideo+*#!^@', 'ascii'), null);
      d1.setAutoPadding(false);
      const pt = Buffer.concat([d1.update(s1), d1.final()]);
      return pt.toString('utf8').replace(/\0+$/, '');
    };

    const sendEncryptedFrame = (annexB) => {
      if (socket.destroyed) return;
      const encPayload = Buffer.from(annexB);
      const enc = crypto.createCipheriv('aes-128-ecb', mediaKey, null);
      enc.setAutoPadding(false);
      for (let off = 0; off + 64 <= encPayload.length; off += 80) {
        enc.update(encPayload.subarray(off, off + 64)).copy(encPayload, off);
      }

      const innerHdr = Buffer.alloc(16, 0);
      innerHdr.writeUInt16LE(10, 6);
      const fullFrame = Buffer.concat([innerHdr, encPayload]);

      const fragSize = 1000;
      const totalFrags = Math.ceil(fullFrame.length / fragSize);
      for (let idx = 0; idx < totalFrags; idx++) {
        const chunk = fullFrame.subarray(idx * fragSize, Math.min((idx + 1) * fragSize, fullFrame.length));
        const hdr = Buffer.alloc(12, 0);
        hdr[0] = 0x7f;
        hdr[1] = 0x00; // keyframe
        hdr.writeUInt16LE(totalFrags, 3);
        hdr.writeUInt16LE(idx, 5);
        hdr.writeUInt16LE(chunk.length, 7);
        socket.write(Buffer.concat([hdr, chunk]));
      }

      // Also send one encrypted 0x1a G.711 A-law audio packet (480 bytes)
      const audioPlain = Buffer.alloc(480, 0xd5);
      const audioEnc = Buffer.from(audioPlain);
      const aEnc = crypto.createCipheriv('aes-128-ecb', mediaKey, null);
      aEnc.setAutoPadding(false);
      aEnc.update(audioEnc).copy(audioEnc, 0);
      const aFull = Buffer.concat([Buffer.alloc(16, 0), audioEnc]);
      const aHdr = Buffer.alloc(12, 0);
      aHdr[0] = 0x7f;
      aHdr[1] = 0x1a;
      aHdr.writeUInt16LE(1, 3);
      aHdr.writeUInt16LE(0, 5);
      aHdr.writeUInt16LE(aFull.length, 7);
      socket.write(Buffer.concat([aHdr, aFull]));
    };

    socket.on('data', (data) => {
      if (stage === 'streaming') {
        receivedControls.push(Buffer.from(data));
        return;
      }

      if (data.length >= 4) {
        const cmd = data.readInt32LE(0);
        if (cmd === 1167) {
          const reqId = data.readUInt32LE(13);
          const reqUser = data.subarray(49, 81).toString('utf8').replace(/\0+$/, '');
          const reqPass = decryptIncomingPassword(data, 81);

          const resp = Buffer.alloc(256, 0);
          resp.writeUInt32LE(1168, 0);
          if (reqId !== deviceId) {
            resp.writeInt32LE(1018, 4);
          } else if (reqUser !== username) {
            resp.writeInt32LE(1011, 4);
          } else if (reqPass !== password) {
            resp.writeInt32LE(1012, 4);
          } else {
            resp.writeInt32LE(1001, 4);
            resp[12] = 32; // modern encrypted firmware v32
            resp.writeUInt32LE(authTicket, 13);
            resp.writeUInt32LE(9999, 17);
          }
          socket.end(resp);
          return;
        }

        if (cmd === 301) {
          const resp = Buffer.alloc(412, 0);
          resp.writeUInt32LE(401, 0);
          resp.writeInt32LE(1001, 4);
          resp.writeUInt16LE(22, 8);
          resp.writeUInt32LE(320, 10);
          resp.writeUInt32LE(180, 14);
          socket.write(resp);
          return;
        }

        if (cmd === 303) {
          stage = 'streaming';
          let frameIdx = 0;
          sendEncryptedFrame(sampleFrames[frameIdx % sampleFrames.length]);
          streamTimer = setInterval(() => {
            frameIdx += 1;
            sendEncryptedFrame(sampleFrames[frameIdx % sampleFrames.length]);
          }, 150);
        }
      }
    });

    socket.on('close', () => {
      if (streamTimer) clearInterval(streamTimer);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        receivedControls,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('End-to-end multi-camera V380 streaming (fMP4 + MJPEG + PTZ + snapshot + bad password)', async () => {
  const sampleFrames = generateSampleH264Frames();
  assert.ok(sampleFrames.length >= 1, 'FFmpeg generated sample H.264 frames');

  const mockCam = await startMockV380Camera({
    deviceId: 12345678,
    username: 'admin',
    password: 'cam-password-123',
    sampleFrames,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-e2e-'));
  const appServer = createAppServer({ dataDir: tmpDir, autoInitStreams: false });

  await new Promise((r) => appServer.server.listen(0, '127.0.0.1', r));
  const basePort = appServer.server.address().port;
  const baseUrl = `http://127.0.0.1:${basePort}`;

  try {
    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/api/health`);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.ffmpeg.available, true);

    // 2. Add Camera 1 (MSE fMP4 mode via QR string)
    const add1 = await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        qrCode: 'V380^12345678^AlT3710D^3^2^1909170001^20240101000000',
        protocol: 'v380-lan',
        ip: '127.0.0.1',
        port: mockCam.port,
        username: 'admin',
        password: 'cam-password-123',
        renderMode: 'mse',
      }),
    });
    assert.equal(add1.status, 201);
    const { camera: cam1 } = await add1.json();
    assert.equal(cam1.deviceId, '12345678');

    // 3. Add Camera 2 (MJPEG mode)
    const add2 = await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Cam 2 MJPEG',
        deviceId: '12345678',
        protocol: 'v380-lan',
        ip: '127.0.0.1',
        port: mockCam.port,
        username: 'admin',
        password: 'cam-password-123',
        renderMode: 'mjpeg',
      }),
    });
    assert.equal(add2.status, 201);
    const { camera: cam2 } = await add2.json();

    // 4. Add Camera 3 (Wrong password -> must report Invalid password error)
    const add3 = await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Auth Cam',
        deviceId: '12345678',
        protocol: 'v380-lan',
        ip: '127.0.0.1',
        port: mockCam.port,
        username: 'admin',
        password: 'WRONG-PASSWORD',
      }),
    });
    const { camera: cam3 } = await add3.json();

    // 5. Connect WebSocket, subscribe to all 3 cameras, verify binary fMP4 + JPEG frames + auth error
    const ws = new WebSocket(`ws://127.0.0.1:${basePort}/ws`);
    const results = {
      cam1Init: false,
      cam1Segment: false,
      cam1Codec: '',
      cam2Jpeg: false,
      cam3AuthError: '',
    };

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Timed out waiting for streams: ${JSON.stringify(results)}`));
      }, 10000);

      const maybeDone = () => {
        if (results.cam1Init && results.cam1Segment && results.cam2Jpeg && results.cam3AuthError) {
          clearTimeout(timeout);
          resolve();
        }
      };

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'subscribe', cameraIds: [cam1.id, cam2.id, cam3.id] }));
      });

      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          const msg = JSON.parse(data.toString('utf8'));
          if (msg.type === 'codec' && msg.cameraId === cam1.id) {
            results.cam1Codec = msg.mimeType;
          }
          if (msg.type === 'status' && msg.status.id === cam3.id && msg.status.state === 'error') {
            results.cam3AuthError = msg.status.lastError;
            maybeDone();
          }
          return;
        }

        const buf = Buffer.from(data);
        const frameType = buf[0];
        const idLen = buf[1];
        const id = buf.subarray(2, 2 + idLen).toString('utf8');
        const payload = buf.subarray(2 + idLen);

        if (id === cam1.id && frameType === 1) {
          assert.equal(payload.includes(Buffer.from('ftyp')), true);
          assert.equal(payload.includes(Buffer.from('moov')), true);
          results.cam1Init = true;
        } else if (id === cam1.id && frameType === 2) {
          assert.equal(payload.includes(Buffer.from('moof')), true);
          assert.equal(payload.includes(Buffer.from('mdat')), true);
          results.cam1Segment = true;
        } else if (id === cam2.id && frameType === 3) {
          assert.equal(payload[0], 0xff);
          assert.equal(payload[1], 0xd8);
          results.cam2Jpeg = true;
        }
        maybeDone();
      });

      ws.on('error', reject);
    });

    assert.match(results.cam1Codec, /^video\/mp4; codecs="avc1\.[0-9a-f]{6}"$/);
    assert.match(results.cam3AuthError, /Invalid password/);

    // 6. Test PTZ control command over both REST and WebSocket (with auto-stop) reaches mock camera
    const ptzRes = await fetch(`${baseUrl}/api/cameras/${cam1.id}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'ptz_up', durationMs: 150 }),
    });
    assert.equal(ptzRes.status, 200);
    await new Promise((r) => setTimeout(r, 260));
    assert.ok(
      mockCam.receivedControls.some((b) => b.includes(V380_COMMANDS.ptz_up)),
      'PTZ_UP bytes received by camera'
    );
    assert.ok(
      mockCam.receivedControls.some((b) => b.includes(V380_COMMANDS.ptz_stop)),
      'PTZ_STOP auto-stop bytes received by camera'
    );

    ws.send(JSON.stringify({ type: 'control', cameraId: cam1.id, command: 'ptz_left' }));
    ws.send(JSON.stringify({ type: 'control', cameraId: cam1.id, command: 'ptz_home' }));
    ws.send(JSON.stringify({ type: 'control', cameraId: cam1.id, command: 'ptz_recalibrate' }));
    ws.send(JSON.stringify({ type: 'control', cameraId: cam1.id, command: 'light_on' }));
    ws.send(JSON.stringify({ type: 'control', cameraId: cam1.id, command: 'image_bw' }));
    await new Promise((r) => setTimeout(r, 140));
    assert.ok(
      mockCam.receivedControls.some((b) => b.includes(V380_COMMANDS.ptz_left)),
      'WebSocket PTZ_LEFT bytes received by camera'
    );
    assert.ok(
      mockCam.receivedControls.some((b) => b.includes(buildPtzPresetPacket(PTZX_ACTIONS.goto, 0))),
      'WebSocket PTZ_HOME (0xAB goto preset 0) bytes received by camera'
    );
    assert.ok(
      mockCam.receivedControls.some((b) => b.includes(V380_COMMANDS.ptz_recalibrate)),
      'WebSocket PTZ_RECALIBRATE (0xAB action 104 / 0x68) bytes received by camera'
    );
    assert.ok(
      mockCam.receivedControls.some((b) => b.includes(V380_COMMANDS.light_on)),
      'LIGHT_ON (0xC4) bytes received by camera'
    );
    assert.ok(
      mockCam.receivedControls.some((b) => b.includes(V380_COMMANDS.image_bw)),
      'IMAGE_BW / IR ON (0xC5) bytes received by camera'
    );

    // 7. Test live Mic audio toggle (WS_FRAME_AUDIO = 4)
    let audioFramesReceived = 0;
    let firstAudioByte = 0;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const buf = Buffer.from(data);
      if (buf[0] === 4) {
        const idLen = buf[1];
        const id = buf.subarray(2, 2 + idLen).toString('utf8');
        if (id === cam1.id) {
          audioFramesReceived += 1;
          firstAudioByte = buf[2 + idLen + 1]; // byte after codecId
        }
      }
    });

    const micOnRes = await fetch(`${baseUrl}/api/cameras/${cam1.id}/mic`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(micOnRes.status, 200);
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(audioFramesReceived >= 1, 'WS_FRAME_AUDIO received when mic enabled');
    assert.equal(firstAudioByte, 0xd5, 'Decrypted G.711 A-law audio byte matches 0xD5');

    // 8. Test JPEG snapshot endpoint + Motion Event persistence API
    const snapRes = await fetch(`${baseUrl}/api/cameras/${cam1.id}/snapshot.jpg`);
    assert.equal(snapRes.status, 200);
    const snapBuf = Buffer.from(await snapRes.arrayBuffer());
    assert.equal(snapBuf[0], 0xff);
    assert.equal(snapBuf[1], 0xd8);

    const motRes = await fetch(`${baseUrl}/api/cameras/${cam1.id}/motion-event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        score: 8.4,
        imageBase64: `data:image/jpeg;base64,${snapBuf.toString('base64')}`,
      }),
    });
    assert.equal(motRes.status, 201);
    const { event: motEvt } = await motRes.json();
    assert.equal(motEvt.hasImage, true);
    assert.equal(motEvt.score, 8.4);

    const motListRes = await fetch(`${baseUrl}/api/motion/events`);
    const { events } = await motListRes.json();
    assert.equal(events.length, 1);

    const motImgRes = await fetch(`${baseUrl}${motEvt.imageUrl}`);
    assert.equal(motImgRes.status, 200);
    const motImgBuf = Buffer.from(await motImgRes.arrayBuffer());
    assert.equal(motImgBuf[0], 0xff);
    assert.equal(motImgBuf[1], 0xd8);

    const clearRes = await fetch(`${baseUrl}/api/motion/events`, { method: 'DELETE' });
    assert.equal(clearRes.status, 200);
    const { events: afterClear } = await (await fetch(`${baseUrl}/api/motion/events`)).json();
    assert.equal(afterClear.length, 0);

    ws.close();
  } finally {
    appServer.shutdown();
    await mockCam.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/**
 * Builds a minimal valid libpcap buffer containing one HTTP /list.php packet and one raw TCP cmd=200 packet.
 */
function buildSyntheticCloudPcap({ userId, accessToken, deviceId, listHost, streamIpBytes, streamPort }) {
  const globalHdr = Buffer.alloc(24, 0);
  globalHdr.writeUInt32LE(0xa1b2c3d4, 0); // pcap magic
  globalHdr.writeUInt16LE(2, 4);
  globalHdr.writeUInt16LE(4, 6);
  globalHdr.writeUInt32LE(65535, 16);
  globalHdr.writeUInt32LE(1, 20); // Ethernet link type

  const makeEthIpv4TcpPacket = (dstIpBytes, dstPort, payload) => {
    const eth = Buffer.alloc(14, 0);
    eth.writeUInt16BE(0x0800, 12);
    const ip = Buffer.alloc(20, 0);
    ip[0] = 0x45;
    ip.writeUInt16BE(20 + 20 + payload.length, 2);
    ip[9] = 6; // TCP
    Buffer.from([10, 0, 0, 2]).copy(ip, 12);
    Buffer.from(dstIpBytes).copy(ip, 16);
    const tcp = Buffer.alloc(20, 0);
    tcp.writeUInt16BE(51234, 0);
    tcp.writeUInt16BE(dstPort, 2);
    tcp[12] = 0x50; // 20-byte header
    const frame = Buffer.concat([eth, ip, tcp, payload]);
    const recHdr = Buffer.alloc(16, 0);
    recHdr.writeUInt32LE(frame.length, 8);
    recHdr.writeUInt32LE(frame.length, 12);
    return Buffer.concat([recHdr, frame]);
  };

  const paramB64 = Buffer.from(
    JSON.stringify({ access_token: accessToken, user_id: userId, type: 2, device_id: deviceId, channel: 0 }),
    'utf8'
  ).toString('base64');
  const httpPayload = Buffer.from(
    `GET /list.php?param=${encodeURIComponent(paramB64)} HTTP/1.1\r\nHost: ${listHost}\r\n\r\n`,
    'ascii'
  );
  const pkt1 = makeEthIpv4TcpPacket([47, 75, 159, 225], 8080, httpPayload);

  const cmd200 = Buffer.alloc(128, 0);
  cmd200.writeUInt32LE(200, 0);
  cmd200.writeUInt32LE(userId >>> 0, 4);
  Buffer.from(accessToken, 'ascii').copy(cmd200, 8, 0, 64);
  cmd200.writeUInt32LE(deviceId >>> 0, 72);
  const pkt2 = makeEthIpv4TcpPacket(streamIpBytes, streamPort, cmd200);

  return Buffer.concat([globalHdr, pkt1, pkt2]);
}

test('CloudStore encrypts access token at rest and extractCloudAuthFromPcap parses PCAP captures', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-cloud-store-'));
  const secretToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  try {
    const pcapBuf = buildSyntheticCloudPcap({
      userId: 1000001,
      accessToken: secretToken,
      deviceId: 12345678,
      listHost: '47.75.159.225:8080',
      streamIpBytes: [47, 86, 94, 130],
      streamPort: 443,
    });
    const extracted = extractCloudAuthFromPcap(pcapBuf);
    assert.equal(extracted.userId, 1000001);
    assert.equal(extracted.accessToken, secretToken);
    assert.equal(extracted.deviceId, '12345678');
    assert.equal(extracted.listHost, '47.75.159.225:8080');
    assert.equal(extracted.streamHost, '47.86.94.130');
    assert.equal(extracted.streamPort, 443);

    const store = new CloudStore(tmpDir);
    assert.equal(store.getPublic().configured, false);

    const pub = store.save(extracted);
    assert.equal(pub.configured, true);
    assert.equal(pub.hasToken, true);
    assert.equal(pub.accessToken, undefined);

    const rawDisk = fs.readFileSync(path.join(tmpDir, 'cloud.json'), 'utf8');
    assert.equal(rawDisk.includes(secretToken), false);
    assert.equal(rawDisk.includes('enc:v1:'), true);

    const reloaded = new CloudStore(tmpDir);
    assert.equal(reloaded.getInternal().accessToken, secretToken);
    // Updating listHost without providing accessToken preserves encrypted token
    reloaded.save({ listHost: '127.0.0.1:9999' });
    assert.equal(reloaded.getInternal().accessToken, secretToken);
    assert.equal(reloaded.getPublic().listHost, '127.0.0.1:9999');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('End-to-end V380 Cloud Playback API (PCAP import, dates, clips, MP4 remux + disk cache)', async () => {
  const sampleFrames = generateSampleH264Frames();
  const secretToken = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const mockUserId = 1000001;
  const mockDeviceId = 12345678;
  const mockClipId = 31089313;
  const mockRecTime = 1798112345;

  // 1. Mock V380 Cloud HTTP List API (/list.php)
  const listServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const paramStr = Buffer.from(u.searchParams.get('param') || '', 'base64').toString('utf8');
    const param = JSON.parse(paramStr);
    if (param.access_token !== secretToken || param.user_id !== mockUserId) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ result: 401 }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (param.type === 2) {
      return res.end(
        JSON.stringify({
          result: 200,
          data: [{ id: 1, date: '2026-12-24', device_id: mockDeviceId, channel: 0 }],
        })
      );
    }
    if (param.type === 4) {
      return res.end(
        JSON.stringify({
          result: 200,
          count: 2,
          data: [
            {
              id: mockClipId,
              device_id: mockDeviceId,
              channel: 0,
              date: 20261224,
              time: 193905,
              rec_time: mockRecTime,
              rec_time_length: 12,
              rec_type: 3,
              rec_size: '1.20M',
              file_name: 'evt.mp4',
            },
            {
              id: mockClipId - 1,
              device_id: mockDeviceId,
              channel: 0,
              date: 20261224,
              time: 181500,
              rec_time: mockRecTime - 5000,
              rec_time_length: 60,
              rec_type: 1,
              rec_size: '4.10M',
              file_name: 'cont.mp4',
            },
          ],
        })
      );
    }
    res.end(JSON.stringify({ result: 200, data: [] }));
  });
  await new Promise((r) => listServer.listen(0, '127.0.0.1', r));
  const listPort = listServer.address().port;

  // 2. Mock V380 Cloud Binary TCP Playback Server (cmd 200 -> 300 -> 201 -> 0x7f/0xef chunks)
  let streamHits = 0;
  const streamServer = net.createServer((socket) => {
    let stage = 0;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      if (stage === 0 && chunk.length >= 128 && chunk.readUInt32LE(0) === 200) {
        const uid = chunk.readUInt32LE(4);
        const tok = chunk.subarray(8, 72).toString('ascii').replace(/\0+$/, '');
        const cid = chunk.readUInt32LE(78);
        const reply = Buffer.alloc(128, 0);
        reply.writeUInt32LE(300, 0);
        reply.writeUInt32LE(uid === mockUserId && tok === secretToken ? 1000 : 1002, 4);
        reply.writeUInt32LE(cid, 8);
        reply.writeUInt16LE(320, 14);
        reply.writeUInt16LE(180, 16);
        reply.writeUInt32LE(2, 32);
        socket.write(reply);
        stage = 1;
      } else if (stage === 1 && chunk.length >= 32 && chunk.readUInt32LE(0) === 201 && chunk.readUInt16LE(4) === 1) {
        stage = 2;
        streamHits += 1;

        const sendCloudFrame = (seq, frameType, tsMs, body, isLast = false) => {
          const inner = Buffer.alloc(22, 0);
          inner.writeUInt32LE(seq, 0);
          inner[4] = frameType;
          inner.writeUInt16LE(320, 6);
          inner.writeUInt16LE(180, 8);
          inner.writeBigUInt64LE(BigInt(tsMs), 10);
          inner.writeUInt32LE(body.length, 18);
          const full = Buffer.concat([inner, body]);

          const chunkSize = 504;
          const total = Math.ceil(full.length / chunkSize);
          for (let i = 0; i < total; i++) {
            const slice = full.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, full.length));
            const hdr = Buffer.alloc(8, 0);
            hdr[0] = isLast && i === total - 1 ? 0xef : 0x7f;
            hdr.writeUInt16LE(i, 2);
            hdr.writeUInt16LE(slice.length, 4);
            socket.write(Buffer.concat([hdr, slice]));
          }
        };

        let seq = 0;
        const baseTs = 1798112345000;
        for (let i = 0; i < sampleFrames.length; i++) {
          sendCloudFrame(seq++, i === 0 ? 0 : 1, baseTs + i * 200, sampleFrames[i], false);
          sendCloudFrame(seq++, 26, baseTs + i * 200, Buffer.alloc(480, 0xd5), i === sampleFrames.length - 1);
        }
        socket.end();
      }
    });
  });
  await new Promise((r) => streamServer.listen(0, '127.0.0.1', r));
  const streamPort = streamServer.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-cloud-e2e-'));
  const appServer = createAppServer({ dataDir: tmpDir, autoInitStreams: false });
  await new Promise((r) => appServer.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${appServer.server.address().port}`;

  try {
    // Upload synthetic PCAP as raw application/octet-stream (same as browser file upload)
    const pcapBuf = buildSyntheticCloudPcap({
      userId: mockUserId,
      accessToken: secretToken,
      deviceId: mockDeviceId,
      listHost: `127.0.0.1:${listPort}`,
      streamIpBytes: [127, 0, 0, 1],
      streamPort,
    });
    const impRes = await fetch(`${baseUrl}/api/cloud/import-pcap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: pcapBuf,
    });
    assert.equal(impRes.status, 200);
    const impJson = await impRes.json();
    assert.equal(impJson.ok, true);
    assert.equal(impJson.config.configured, true);
    assert.equal(impJson.config.accessToken, undefined);
    assert.equal(impJson.detectedDeviceId, String(mockDeviceId));

    // Fetch available dates
    const datesRes = await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/dates`);
    assert.equal(datesRes.status, 200);
    const datesJson = await datesRes.json();
    assert.equal(datesJson.dates.length, 1);
    assert.equal(datesJson.dates[0].date, '2026-12-24');

    // Fetch clips for date & verify hourly buckets
    const clipsRes = await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/clips?date=2026-12-24`);
    assert.equal(clipsRes.status, 200);
    const clipsJson = await clipsRes.json();
    assert.equal(clipsJson.clips.length, 2);
    assert.equal(clipsJson.hourly[19].events, 1);
    assert.equal(clipsJson.hourly[18].continuous, 1);

    // Fetch MP4 video clip -> triggers TCP download + FFmpeg remux -> returns valid MP4
    const mp4Res1 = await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/clips/${mockClipId}/video.mp4?recTime=${mockRecTime}`);
    assert.equal(mp4Res1.status, 200);
    assert.match(mp4Res1.headers.get('content-type') || '', /video\/mp4/);
    const mp4Buf = Buffer.from(await mp4Res1.arrayBuffer());
    assert.ok(mp4Buf.length > 1000, 'Remuxed MP4 has non-trivial size');
    assert.equal(mp4Buf.includes(Buffer.from('ftyp')), true, 'Valid MP4 ftyp box');
    assert.equal(mp4Buf.includes(Buffer.from('moov')), true, 'Valid MP4 moov box');
    assert.equal(streamHits, 1);

    // Second fetch with download=1 must hit local cache (streamHits stays 1) and set Content-Disposition
    const mp4Res2 = await fetch(
      `${baseUrl}/api/cloud/${mockDeviceId}/clips/${mockClipId}/video.mp4?recTime=${mockRecTime}&download=1&label=2026-12-24_193905`
    );
    assert.equal(mp4Res2.status, 200);
    assert.match(mp4Res2.headers.get('content-disposition') || '', /attachment; filename="V380_12345678_2026-12-24_193905\.mp4"/);
    assert.equal(streamHits, 1, 'Second request served from local MP4 disk cache');
  } finally {
    appServer.shutdown();
    await new Promise((r) => listServer.close(r));
    await new Promise((r) => streamServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Local Webcam camera source and persistent camera drag-reorder API', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-reorder-'));
  const appServer = createAppServer({ dataDir: tmpDir, autoInitStreams: false });
  await new Promise((r) => appServer.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${appServer.server.address().port}`;

  try {
    // 1. Add a Local Webcam camera (no deviceId, IP, or password required)
    const wRes = await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Desk USB Webcam',
        protocol: 'webcam',
        webcamDeviceId: 'usb-cam-01',
        webcamLabel: 'Logitech C920',
        webcamResolution: '1080p',
      }),
    });
    assert.equal(wRes.status, 201);
    const { camera: wCam } = await wRes.json();
    assert.equal(wCam.protocol, 'webcam');
    assert.equal(wCam.webcamResolution, '1080p');
    assert.equal(wCam.status.state, 'webcam');

    // 2. Add two additional cameras so we can verify persistent reordering
    const c2 = (await (await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cam B', protocol: 'rtsp', rtspUrl: 'rtsp://127.0.0.1:554/b', autoStart: false }),
    })).json()).camera;

    const c3 = (await (await fetch(`${baseUrl}/api/cameras`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cam C', protocol: 'rtsp', rtspUrl: 'rtsp://127.0.0.1:554/c', autoStart: false }),
    })).json()).camera;

    // 3. Reorder to [c3, wCam, c2] via POST /api/cameras/reorder
    const rRes = await fetch(`${baseUrl}/api/cameras/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [c3.id, wCam.id, c2.id] }),
    });
    assert.equal(rRes.status, 200);
    const { cameras: reordered } = await rRes.json();
    assert.deepEqual(
      reordered.map((c) => c.id),
      [c3.id, wCam.id, c2.id]
    );

    // 4. Reload CameraStore from disk and verify order & webcam fields persisted
    const reloaded = new CameraStore(tmpDir);
    assert.deepEqual(
      reloaded.list().map((c) => c.id),
      [c3.id, wCam.id, c2.id]
    );
    assert.equal(reloaded.get(wCam.id).webcamLabel, 'Logitech C920');
  } finally {
    appServer.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('End-to-end Cloud Bulk Download (Selected Day + All Dates) and Downloaded/Viewed indicators', async () => {
  const sampleFrames = generateSampleH264Frames();
  const secretToken = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  const mockUserId = 1000002;
  const mockDeviceId = 23456789;
  const mockRecTime = 1798112345;

  const clipsByDate = {
    '2026-12-24': [
      { id: 41001, device_id: mockDeviceId, channel: 0, date: 20261224, time: 193905, rec_time: mockRecTime, rec_time_length: 12, rec_type: 3, rec_size: '1.20M', file_name: 'a.mp4' },
      { id: 41002, device_id: mockDeviceId, channel: 0, date: 20261224, time: 181500, rec_time: mockRecTime - 4000, rec_time_length: 60, rec_type: 1, rec_size: '4.10M', file_name: 'b.mp4' },
    ],
    '2026-12-23': [
      { id: 40901, device_id: mockDeviceId, channel: 0, date: 20261223, time: 112233, rec_time: mockRecTime - 86400, rec_time_length: 20, rec_type: 3, rec_size: '1.80M', file_name: 'c.mp4' },
    ],
  };

  const listServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const param = JSON.parse(Buffer.from(u.searchParams.get('param') || '', 'base64').toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (param.type === 2) {
      return res.end(JSON.stringify({
        result: 200,
        data: [
          { id: 1, date: '2026-12-24', device_id: mockDeviceId, channel: 0 },
          { id: 2, date: '2026-12-23', device_id: mockDeviceId, channel: 0 },
        ],
      }));
    }
    if (param.type === 4) {
      const d = String(param.date || '');
      const fmt = d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d;
      const arr = clipsByDate[fmt] || [];
      return res.end(JSON.stringify({ result: 200, count: arr.length, data: arr }));
    }
    res.end(JSON.stringify({ result: 200, data: [] }));
  });
  await new Promise((r) => listServer.listen(0, '127.0.0.1', r));
  const listPort = listServer.address().port;

  let streamHits = 0;
  const streamServer = net.createServer((socket) => {
    let stage = 0;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      if (stage === 0 && chunk.length >= 128 && chunk.readUInt32LE(0) === 200) {
        const uid = chunk.readUInt32LE(4);
        const tok = chunk.subarray(8, 72).toString('ascii').replace(/\0+$/, '');
        const cid = chunk.readUInt32LE(78);
        const reply = Buffer.alloc(128, 0);
        reply.writeUInt32LE(300, 0);
        reply.writeUInt32LE(uid === mockUserId && tok === secretToken ? 1000 : 1002, 4);
        reply.writeUInt32LE(cid, 8);
        reply.writeUInt16LE(320, 14);
        reply.writeUInt16LE(180, 16);
        reply.writeUInt32LE(2, 32);
        socket.write(reply);
        stage = 1;
      } else if (stage === 1 && chunk.length >= 32 && chunk.readUInt32LE(0) === 201 && chunk.readUInt16LE(4) === 1) {
        stage = 2;
        streamHits += 1;
        const sendCloudFrame = (seq, frameType, tsMs, body, isLast = false) => {
          const inner = Buffer.alloc(22, 0);
          inner.writeUInt32LE(seq, 0);
          inner[4] = frameType;
          inner.writeUInt16LE(320, 6);
          inner.writeUInt16LE(180, 8);
          inner.writeBigUInt64LE(BigInt(tsMs), 10);
          inner.writeUInt32LE(body.length, 18);
          const full = Buffer.concat([inner, body]);
          const chunkSize = 504;
          const total = Math.ceil(full.length / chunkSize);
          for (let i = 0; i < total; i++) {
            const slice = full.subarray(i * chunkSize, Math.min((i + 1) * chunkSize, full.length));
            const hdr = Buffer.alloc(8, 0);
            hdr[0] = isLast && i === total - 1 ? 0xef : 0x7f;
            hdr.writeUInt16LE(i, 2);
            hdr.writeUInt16LE(slice.length, 4);
            socket.write(Buffer.concat([hdr, slice]));
          }
        };
        let seq = 0;
        const baseTs = 1798112345000;
        for (let i = 0; i < sampleFrames.length; i++) {
          sendCloudFrame(seq++, i === 0 ? 0 : 1, baseTs + i * 200, sampleFrames[i], i === sampleFrames.length - 1);
        }
        socket.end();
      }
    });
  });
  await new Promise((r) => streamServer.listen(0, '127.0.0.1', r));
  const streamPort = streamServer.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-cloud-dl-test-'));
  const appServer = createAppServer({ dataDir: tmpDir, autoInitStreams: false });
  await new Promise((r) => appServer.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${appServer.server.address().port}`;

  const waitForJobDone = async () => {
    for (let i = 0; i < 80; i++) {
      const { job } = await (await fetch(`${baseUrl}/api/cloud/downloads/status`)).json();
      if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'error') return job;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error('Timed out waiting for bulk download job');
  };

  try {
    await fetch(`${baseUrl}/api/cloud/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: mockUserId,
        accessToken: secretToken,
        listHost: `127.0.0.1:${listPort}`,
        streamHost: '127.0.0.1',
        streamPort,
      }),
    });

    // 1. Mark clip 41001 as viewed and verify /clips reflects viewed=true, downloaded=false
    const vRes = await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/clips/41001/viewed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ viewed: true }),
    });
    assert.equal(vRes.status, 200);

    const beforeClips = await (await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/clips?date=2026-12-24`)).json();
    const c1Before = beforeClips.clips.find((c) => c.id === 41001);
    const c2Before = beforeClips.clips.find((c) => c.id === 41002);
    assert.equal(c1Before.viewed, true);
    assert.equal(c1Before.downloaded, false);
    assert.equal(c2Before.viewed, false);
    assert.equal(c2Before.downloaded, false);

    // 2. Bulk Download Day (2026-12-24) -> downloads 2 clips to data/cloud_downloads/<deviceId>/2026-12-24/
    const dlDayRes = await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/download-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'day', date: '2026-12-24' }),
    });
    assert.equal(dlDayRes.status, 202);
    const dayJob = await waitForJobDone();
    assert.equal(dayJob.status, 'completed');
    assert.equal(dayJob.completedClips, 2);
    assert.equal(dayJob.skippedClips, 0);
    assert.equal(dayJob.failedClips, 0);
    assert.equal(streamHits, 2);

    // Verify /clips marks both downloaded=true and preserves viewed=true on 41001
    const afterDayClips = await (await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/clips?date=2026-12-24`)).json();
    assert.equal(afterDayClips.clips.every((c) => c.downloaded === true), true);
    assert.equal(afterDayClips.clips.find((c) => c.id === 41001).viewed, true);
    assert.equal(afterDayClips.clips.find((c) => c.id === 41002).viewed, false);

    // Verify playback of downloaded clip serves straight from permanent local disk (0 new cloud TCP hits!)
    const playRes = await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/clips/41001/video.mp4?recTime=${mockRecTime}`);
    assert.equal(playRes.status, 200);
    assert.equal(streamHits, 2, 'Playback of downloaded clip should not hit cloud server');

    // 3. Bulk Download All Dates -> skips 2 already-downloaded clips from 12-24 and downloads 1 new clip from 12-23!
    const dlAllRes = await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/download-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(dlAllRes.status, 202);
    const allJob = await waitForJobDone();
    assert.equal(allJob.status, 'completed');
    assert.equal(allJob.totalDates, 2);
    assert.equal(allJob.totalClips, 3);
    assert.equal(allJob.skippedClips, 2);
    assert.equal(allJob.completedClips, 1);
    assert.equal(allJob.failedClips, 0);
    assert.equal(streamHits, 3);

    // Verify /dates reports downloadedCount for both dates
    const datesRes = await (await fetch(`${baseUrl}/api/cloud/${mockDeviceId}/dates`)).json();
    const d24 = datesRes.dates.find((d) => d.date === '2026-12-24');
    const d23 = datesRes.dates.find((d) => d.date === '2026-12-23');
    assert.equal(d24.downloadedCount, 2);
    assert.equal(d23.downloadedCount, 1);
  } finally {
    appServer.shutdown();
    await new Promise((r) => listServer.close(r));
    await new Promise((r) => streamServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Video Analyzer detects ultra-slow drifting orb, rejects static scene, and wires Cloud Analysis API', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-an-test-'));
  const stillMp4 = path.join(tmpDir, 'still.mp4');
  const orbMp4 = path.join(tmpDir, 'slow_orb.mp4');

  // 1. Static noisy night-like clip (4s, mild sensor grain, zero moving objects)
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#1b2028:s=640x360:r=10:d=4,noise=alls=3:allf=t',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', stillMp4,
  ], { windowsHide: true });

  // 2. Ultra-slow faint drifting orb clip (6s: small faint 20x20 orb drifting slowly across center over 4.5s!)
  //    Speed is only ~22 px/sec (~2 px/frame at 10fps, subtle +38 luma brightness)
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#1a2028:s=640x360:r=10:d=6',
    '-f', 'lavfi', '-i', 'color=c=#424c58:s=22x22:r=10:d=6',
    '-filter_complex', "[0:v][1:v]overlay=x='if(between(t,1.0,5.2),240+(t-1.0)*24,-100)':y='if(between(t,1.0,5.2),170+(t-1.0)*8,-100)':shortest=1,gblur=sigma=2",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', orbMp4,
  ], { windowsHide: true });

  try {
    const stillRes = await analyzeVideoFile(stillMp4, { sensitivity: 'ultra' });
    assert.equal(stillRes.hasMovement, false, 'Static noisy scene must not false-trigger');
    assert.equal(stillRes.segments.length, 0);

    const orbRes = await analyzeVideoFile(orbMp4, { sensitivity: 'ultra' });
    assert.equal(orbRes.hasMovement, true, 'Slow drifting faint orb must be detected in ultra mode');
    assert.ok(orbRes.segments.length >= 1, 'At least one movement segment recorded');
    assert.ok(orbRes.frames.length >= 4, 'Per-frame coordinates recorded for on-video target box');
    const midFrame = orbRes.frames[Math.floor(orbRes.frames.length / 2)];
    assert.ok(midFrame.cx > 0.3 && midFrame.cx < 0.7, `Expected orb cx near middle, got ${midFrame.cx}`);
    assert.ok(midFrame.cy > 0.35 && midFrame.cy < 0.65, `Expected orb cy near middle, got ${midFrame.cy}`);

    // Test persistent CloudAnalysisStore + API endpoints
    const appServer = createAppServer({ dataDir: tmpDir, autoInitStreams: false });
    await new Promise((r) => appServer.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${appServer.server.address().port}`;
    const devId = '34567890';

    try {
      // Seed permanent downloaded files so analyze uses them directly from disk
      const p1 = appServer.cloudDownloads.buildTargetMp4Path({ deviceId: devId, clipId: 61001, date: '2026-12-28', timeLabel: '03:15:00', recType: 1 });
      const p2 = appServer.cloudDownloads.buildTargetMp4Path({ deviceId: devId, clipId: 61002, date: '2026-12-28', timeLabel: '03:16:00', recType: 1 });
      fs.copyFileSync(orbMp4, p1);
      fs.copyFileSync(stillMp4, p2);
      appServer.cloudDownloads.markDownloaded({ deviceId: devId, clipId: 61001, date: '2026-12-28', timeLabel: '03:15:00', recType: 1, filePath: p1 });
      appServer.cloudDownloads.markDownloaded({ deviceId: devId, clipId: 61002, date: '2026-12-28', timeLabel: '03:16:00', recType: 1, filePath: p2 });

      await fetch(`${baseUrl}/api/cloud/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 1000003, accessToken: 'tok_demo_0000000000000000', listHost: '127.0.0.1:80', streamHost: '127.0.0.1', streamPort: 443 }),
      });

      const startRes = await fetch(`${baseUrl}/api/cloud/${devId}/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'selected',
          sensitivity: 'ultra',
          clips: [
            { id: 61001, recTime: 1798112345, date: '2026-12-28', timeLabel: '03:15:00' },
            { id: 61002, recTime: 1798112405, date: '2026-12-28', timeLabel: '03:16:00' },
          ],
        }),
      });
      assert.equal(startRes.status, 202);

      let finalJob = null;
      for (let i = 0; i < 60; i++) {
        const { job } = await (await fetch(`${baseUrl}/api/cloud/analysis/status`)).json();
        if (job.status === 'completed' || job.status === 'error') {
          finalJob = job;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(finalJob.status, 'completed');
      assert.equal(finalJob.analyzedClips, 2);
      assert.equal(finalJob.localClips, 2);
      assert.equal(finalJob.cloudClips, 0);
      assert.equal(finalJob.movementFoundClips, 1);

      // Verify localOnly=true skips un-downloaded clips without making any cloud network request
      const localOnlyRes = await fetch(`${baseUrl}/api/cloud/${devId}/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'selected',
          sensitivity: 'ultra',
          localOnly: true,
          clips: [
            { id: 61001, recTime: 1798112345, date: '2026-12-28', timeLabel: '03:15:00' },
            { id: 61099, recTime: 1798112999, date: '2026-12-28', timeLabel: '03:20:00' },
          ],
        }),
      });
      assert.equal(localOnlyRes.status, 202);
      let loJob = null;
      for (let i = 0; i < 60; i++) {
        const { job } = await (await fetch(`${baseUrl}/api/cloud/analysis/status`)).json();
        if (job.status === 'completed' || job.status === 'error') {
          loJob = job;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(loJob.status, 'completed');
      assert.equal(loJob.skippedNotDownloaded, 1);
      assert.equal(loJob.cloudClips, 0);
      assert.equal(loJob.failedClips, 0);

      const detail1 = await (await fetch(`${baseUrl}/api/cloud/${devId}/clips/61001/analysis`)).json();
      assert.equal(detail1.analyzed, true);
      assert.equal(detail1.analysis.hasMovement, true);

      const detail2 = await (await fetch(`${baseUrl}/api/cloud/${devId}/clips/61002/analysis`)).json();
      assert.equal(detail2.analyzed, true);
      assert.equal(detail2.analysis.hasMovement, false);

      // Verify persistence across CloudAnalysisStore reload
      const reloaded = new CloudAnalysisStore(tmpDir);
      assert.equal(reloaded.getSummary(devId, 61001).hasMovement, true);
      assert.equal(reloaded.getSummary(devId, 61002).hasMovement, false);
    } finally {
      appServer.shutdown();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Video Analyzer ROI Hit Boxes (Include & Exclude) ignore blinking V380 digital clock cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-roi-test-'));
  const clockOnlyMp4 = path.join(tmpDir, 'clock_only.mp4');
  const clockPlusOrbMp4 = path.join(tmpDir, 'clock_plus_orb.mp4');

  // 1. Dark scene with a strong blinking white block in the top-right corner simulating V380 digital clock ticks (no room movement!)
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#181e26:s=640x360:r=8:d=5',
    '-f', 'lavfi', '-i', 'color=c=#f0f4f8:s=180x28:r=8:d=5',
    '-filter_complex', "[0:v][1:v]overlay=x='if(lt(mod(t,1.0),0.5),440,-300)':y=8:shortest=1",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clockOnlyMp4,
  ], { windowsHide: true });

  // 2. Same blinking top-right clock PLUS a slow drifting orb in the lower-left room
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#181e26:s=640x360:r=8:d=5',
    '-f', 'lavfi', '-i', 'color=c=#f0f4f8:s=180x28:r=8:d=5',
    '-f', 'lavfi', '-i', 'color=c=#586c82:s=24x24:r=8:d=5',
    '-filter_complex',
    "[0:v][1:v]overlay=x='if(lt(mod(t,1.0),0.5),440,-300)':y=8:shortest=1[c];[c][2:v]overlay=x='if(between(t,0.8,4.4),120+(t-0.8)*28,-100)':y='if(between(t,0.8,4.4),220+(t-0.8)*10,-100)':shortest=1",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clockPlusOrbMp4,
  ], { windowsHide: true });

  try {
    // A. Include Hit Box covering only the room (below y=0.18) -> ignores top-right clock completely!
    const incRes = await analyzeVideoFile(clockOnlyMp4, {
      sensitivity: 'ultra',
      zoneMode: 'include',
      zones: [{ x: 0.05, y: 0.2, w: 0.9, h: 0.75 }],
    });
    assert.equal(incRes.hasMovement, false, 'Include hit box below clock must report zero movement on clock-only clip');

    // B. Exclude Mask over top-right V380 clock -> ignores clock completely!
    const excOnlyRes = await analyzeVideoFile(clockOnlyMp4, {
      sensitivity: 'ultra',
      zoneMode: 'exclude',
      zones: [{ x: 0.58, y: 0.0, w: 0.42, h: 0.14 }],
    });
    assert.equal(excOnlyRes.hasMovement, false, 'Exclude mask over V380 clock must ignore clock ticks');

    // C. Exclude Mask over V380 clock on clock+orb clip -> detects ONLY the slow orb in the lower-left room!
    const excOrbRes = await analyzeVideoFile(clockPlusOrbMp4, {
      sensitivity: 'ultra',
      zoneMode: 'exclude',
      zones: [{ x: 0.58, y: 0.0, w: 0.42, h: 0.14 }],
    });
    assert.equal(excOrbRes.hasMovement, true, 'Exclude mask over clock must still detect slow orb in room');
    assert.ok(excOrbRes.frames.length >= 3);
    assert.ok(excOrbRes.frames.every((f) => f.cy > 0.35), 'All detected frames must be on the room orb, never on the top-right clock');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Video Analyzer ignores uneven wall brightness flicker/shimmer and stays locked on flying insect', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-wall-insect-'));
  const wallOnlyMp4 = path.join(tmpDir, 'wall_flicker_only.mp4');
  const wallAndInsectMp4 = path.join(tmpDir, 'wall_and_insect.mp4');

  // 1. Blank room with uneven brightness/IR gradient pulsing on the right wall (x=360..620)
  //    PLUS a subtle stationary wall glare shimmer spot at (500, 175) — ZERO real moving objects!
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#2a3038:s=640x360:r=12:d=6',
    '-vf',
    "geq=lum='clip(lum(X,Y)+if(gt(X,340),18*(0.5+0.5*sin(2*PI*T/3.2)),0)+if(lt(hypot(X-500,Y-175),18),9*(0.5+0.5*sin(2*PI*T/2.4)),0),0,255)':cb=128:cr=128,gblur=sigma=2.5",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', wallOnlyMp4,
  ], { windowsHide: true });

  // 2. Same flickering right wall + stationary wall glare spot, PLUS a small 12x12 bright flying insect
  //    darting continuously around the left/center room (x=70..300, y=90..260) for 5 seconds!
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', wallOnlyMp4,
    '-f', 'lavfi', '-i', 'color=c=#c8d8e8:s=12x12:r=12:d=6',
    '-filter_complex',
    "[0:v][1:v]overlay=x='if(between(t,0.6,5.5),180+95*sin(t*2.6),-100)':y='if(between(t,0.6,5.5),175+70*cos(t*3.3),-100)':shortest=1",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', wallAndInsectMp4,
  ], { windowsHide: true });

  try {
    // At high numeric sensitivity (85%), wall-only flicker + stationary shimmer must NOT false-lock
    const wallRes = await analyzeVideoFile(wallOnlyMp4, { sensitivity: 85 });
    assert.equal(wallRes.sensitivity, 85);
    assert.equal(wallRes.hasMovement, false, 'Uneven wall lighting shift & stationary wall shimmer must not trigger');

    // With the flying insect present, analyzer must lock continuously onto the insect (cx < 0.56) and NEVER snap to the right wall!
    const insectRes = await analyzeVideoFile(wallAndInsectMp4, { sensitivity: 85 });
    assert.equal(insectRes.sensitivity, 85);
    assert.equal(insectRes.hasMovement, true, 'Flying insect must be detected at 85% sensitivity');
    assert.ok(insectRes.frames.length >= 10, `Expected continuous insect tracking (>=10 frames), got ${insectRes.frames.length}`);
    assert.ok(
      insectRes.frames.every((f) => f.cx < 0.56),
      `Target lock snapped to flickering right wall! Max cx=${Math.max(...insectRes.frames.map((f) => f.cx))}`
    );

    // Lower numeric sensitivity (35%) must still detect the clear flying insect cleanly
    const strictRes = await analyzeVideoFile(wallAndInsectMp4, { sensitivity: 35 });
    assert.equal(strictRes.sensitivity, 35);
    assert.equal(strictRes.hasMovement, true, 'Flying insect must also be detected at 35% sensitivity');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Video Analyzer Min Size slider filters out tiny specks while keeping larger moving objects', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-minsize-'));
  const tinySpeckMp4 = path.join(tmpDir, 'tiny_speck.mp4');
  const mediumObjMp4 = path.join(tmpDir, 'medium_obj.mp4');

  // 1. Tiny 6x6 px bright speck darting across dark room (640x360)
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#1c222a:s=640x360:r=10:d=5',
    '-f', 'lavfi', '-i', 'color=c=#e0ecff:s=6x6:r=10:d=5',
    '-filter_complex',
    "[0:v][1:v]overlay=x='if(between(t,0.6,4.2),140+(t-0.6)*75,-100)':y='if(between(t,0.6,4.2),180+(t-0.6)*18,-100)':shortest=1",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', tinySpeckMp4,
  ], { windowsHide: true });

  // 2. Medium 28x28 px object moving across dark room (640x360)
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#1c222a:s=640x360:r=10:d=5',
    '-f', 'lavfi', '-i', 'color=c=#d0e0f4:s=28x28:r=10:d=5',
    '-filter_complex',
    "[0:v][1:v]overlay=x='if(between(t,0.6,4.2),140+(t-0.6)*75,-100)':y='if(between(t,0.6,4.2),170+(t-0.6)*18,-100)':shortest=1",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', mediumObjMp4,
  ], { windowsHide: true });

  try {
    // Tiny 6x6 speck detected at 4x4 minSize, ignored at 10x10 default minSize!
    const tinyAt4 = await analyzeVideoFile(tinySpeckMp4, { sensitivity: 80, minSize: 4 });
    assert.equal(tinyAt4.minSize, 4);
    assert.equal(tinyAt4.hasMovement, true, 'Tiny 6x6 speck should be detected at minSize=4');

    const tinyAt10 = await analyzeVideoFile(tinySpeckMp4, { sensitivity: 80, minSize: 10 });
    assert.equal(tinyAt10.minSize, 10);
    assert.equal(tinyAt10.hasMovement, false, 'Tiny 6x6 speck must be filtered out at default minSize=10');

    // Medium 28x28 object detected at 10x10 & 20x20, filtered out when minSize is raised to 48x48!
    const medAt10 = await analyzeVideoFile(mediumObjMp4, { sensitivity: 80, minSize: 10 });
    assert.equal(medAt10.hasMovement, true, '28x28 object must be detected at minSize=10');

    const medAt20 = await analyzeVideoFile(mediumObjMp4, { sensitivity: 80, minSize: 20 });
    assert.equal(medAt20.hasMovement, true, '28x28 object must be detected at minSize=20');

    const medAt48 = await analyzeVideoFile(mediumObjMp4, { sensitivity: 80, minSize: 48 });
    assert.equal(medAt48.hasMovement, false, '28x28 object must be filtered out at minSize=48');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Video Analyzer detects two brief flying orbs while ignoring high-texture I-frame shimmer & OSD clock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-two-orbs-'));
  const clipMp4 = path.join(tmpDir, 'two_brief_orbs.mp4');

  // Reproduces real V380 indoor clip:
  //  - High-frequency patterned curtain on right (x=380..500) with periodic alternating +/-18 H.264 I-frame shimmer every 1.5s
  //  - Blinking top-right digital timestamp strip (x=450..625, y=10..34) ticking every 1s
  //  - Brief Orb #1 (0.25s) crossing bottom-left (t=2.50..2.75s)
  //  - Brief Orb #2 (0.25s) crossing far-right wall (t=3.40..3.65s) — 0.65s later on opposite side!
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#384048:s=640x360:r=16:d=8',
    '-f', 'lavfi', '-i', 'color=c=#b8c8d8:s=22x22:r=16:d=8',
    '-f', 'lavfi', '-i', 'color=c=#c8d8e8:s=22x22:r=16:d=8',
    '-filter_complex',
    [
      // High-freq patterned curtain + periodic I-frame alternating quantization shift + top-right ticking timestamp strip
      "[0:v]geq=lum='clip(lum(X,Y)+if(between(X,380,500),if(eq(mod(floor(X/3)+floor(Y/3),2),0),36,-36)+if(eq(mod(floor(T/1.5),2),0),1,-1)*if(eq(mod(X+Y,2),0),16,-16),0)+if(between(X,450,625)*between(Y,10,34),if(eq(mod(floor(T),2),0)*eq(mod(floor(X/4),2),0),140,0),0),0,255)':cb=128:cr=128[bg]",
      "[bg][1:v]overlay=x='if(between(t,2.50,2.78),45+(t-2.50)*220,-100)':y='if(between(t,2.50,2.78),220+(t-2.50)*240,-100)':shortest=1[o1]",
      "[o1][2:v]overlay=x='if(between(t,3.40,3.68),535+(t-3.40)*220,-100)':y='if(between(t,3.40,3.68),185+(t-3.40)*180,-100)':shortest=1",
    ].join(';'),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clipMp4,
  ], { windowsHide: true });

  try {
    // Run FULL-FRAME (zones: [], NO manual exclude mask!) at default 75% and high 90% sensitivity
    const r75 = await analyzeVideoFile(clipMp4, { sensitivity: 75, minSize: 10 });
    assert.equal(r75.hasMovement, true);
    assert.equal(r75.movementCount, 2, `Expected exactly 2 distinct movement segments at 75%, got ${r75.movementCount}: ${JSON.stringify(r75.segments)}`);
    assert.ok(r75.segments[0].startSec >= 2.3 && r75.segments[0].startSec <= 2.9, `Seg 1 time mismatch: ${r75.segments[0].startSec}`);
    assert.ok(r75.segments[0].box.x < 0.35 && r75.segments[0].box.y > 0.45, 'Seg 1 must be on bottom-left orb');
    assert.ok(r75.segments[1].startSec >= 3.2 && r75.segments[1].startSec <= 3.8, `Seg 2 time mismatch: ${r75.segments[1].startSec}`);
    assert.ok(r75.segments[1].box.x > 0.72 && r75.segments[1].box.y > 0.35, 'Seg 2 must be on far-right orb');

    // No ghost echoes at t+1s, t+2s, t+3s after t=4.2s, and zero OSD clock / curtain false positives!
    assert.ok(r75.frames.every((f) => f.t >= 2.4 && f.t <= 3.85 && f.cy > 0.25), 'Must have zero ghost echoes, zero clock hits, and zero curtain hits');

    const r90 = await analyzeVideoFile(clipMp4, { sensitivity: 90, minSize: 10 });
    assert.equal(r90.movementCount, 2, `Expected exactly 2 distinct movement segments at 90%, got ${r90.movementCount}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Video Analyzer 3-frame symmetric channel catches fast translucent orb crossing patterned curtain right after I-frame shift', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-curtain-orb-'));
  const clipMp4 = path.join(tmpDir, 'curtain_orb.mp4');

  // Reproduces 055652.mp4: patterned curtain + global I-frame quantization step at t=3.0s,
  // followed immediately at t=3.10..3.45s by a translucent (+28 luma) orb shooting diagonally up-left
  // from the right wall right across the patterned curtain!
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#424a52:s=640x360:r=16:d=7',
    '-f', 'lavfi', '-i', 'color=c=#ffffff:s=26x26:r=16:d=7',
    '-filter_complex',
    [
      "[0:v]geq=lum='clip(lum(X,Y)+if(between(X,340,510),if(eq(mod(floor(X/4)+floor(Y/4),2),0),38,-38)+if(gte(T,3.0),1,-1)*if(eq(mod(X+Y,2),0),14,-14),0),0,255)':cb=128:cr=128[bg]",
      "[1:v]format=rgba,geq=r='255':g='255':b='255':a='if(lte((X-13)*(X-13)+(Y-13)*(Y-13),144),52*(1-hypot(X-13,Y-13)/13),0)'[orb]",
      "[bg][orb]overlay=x='if(between(t,3.10,3.45),600-(t-3.10)*720,-100)':y='if(between(t,3.10,3.45),300-(t-3.10)*560,-100)':shortest=1",
    ].join(';'),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clipMp4,
  ], { windowsHide: true });

  try {
    const r75 = await analyzeVideoFile(clipMp4, { sensitivity: 75, minSize: 10 });
    assert.equal(r75.hasMovement, true, 'Default 75%/10x10 must catch translucent orb crossing curtain right after I-frame');
    assert.equal(r75.movementCount, 1, `Expected 1 clean movement segment, got ${r75.movementCount}: ${JSON.stringify(r75.segments)}`);
    assert.ok(r75.segments[0].startSec >= 3.0 && r75.segments[0].startSec <= 3.5, `Unexpected timestamp: ${r75.segments[0].startSec}`);
    assert.ok(r75.frames.every((f) => f.t >= 3.0 && f.t <= 3.6), 'Zero false positives before/after the orb');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Video Analyzer r=2 gap-bridging & fast-track linking catches fragmented fast orb crossing shelves', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-frag-orb-'));
  const clipMp4 = path.join(tmpDir, 'fragmented_fast_orb.mp4');

  // Reproduces 053032.mp4: translucent orb sliced by a 2px dark center stripe (would split into 2 small pieces at r=1!)
  // shooting fast diagonally down-right across the room in 0.35s
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#282e36:s=640x360:r=16:d=6',
    '-f', 'lavfi', '-i', 'color=c=#ffffff:s=22x22:r=16:d=6',
    '-filter_complex',
    [
      "[1:v]format=rgba,geq=r='255':g='255':b='255':a='if(lte((X-11)*(X-11)+(Y-11)*(Y-11),100)*gt(abs(X-11),1),55,0)'[orb]",
      "[0:v][orb]overlay=x='if(between(t,2.50,2.85),120+(t-2.50)*1050,-100)':y='if(between(t,2.50,2.85),130+(t-2.50)*520,-100)':shortest=1",
    ].join(';'),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clipMp4,
  ], { windowsHide: true });

  try {
    const r75 = await analyzeVideoFile(clipMp4, { sensitivity: 75, minSize: 10 });
    assert.equal(r75.hasMovement, true, 'Fragmented translucent fast orb must be detected at default 75%/10x10');
    assert.equal(r75.movementCount, 1, `Expected 1 linked flight track, got ${r75.movementCount}`);
    assert.ok(r75.frames.length >= 3, `Expected >=3 linked frames across room, got ${r75.frames.length}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cloud Playback always lists, plays, and analyzes locally downloaded clips (offline, rolled-off 24h cloud, & disk self-heal)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-local-archive-'));
  const sampleMp4 = path.join(tmpDir, 'sample.mp4');
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#202630:s=320x180:r=8:d=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', sampleMp4,
  ], { windowsHide: true });

  const devId = '45678901';
  let cloudMode = 'healthy'; // 'healthy' | 'error'
  const listServer = http.createServer((req, res) => {
    if (cloudMode === 'error') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ result: 500, message: 'token expired' }));
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    const param = JSON.parse(Buffer.from(u.searchParams.get('param') || '', 'base64').toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (param.type === 2) {
      // V380 24h cloud only has 2026-12-31 (2026-12-29 rolled off!)
      return res.end(JSON.stringify({
        result: 200,
        data: [{ id: 1, date: '2026-12-31', device_id: Number(devId), channel: 0 }],
      }));
    }
    if (param.type === 4) {
      const d = String(param.date || '').replace(/-/g, '');
      if (d === '20261231') {
        return res.end(JSON.stringify({
          result: 200,
          count: 1,
          data: [
            { id: 90003, device_id: Number(devId), channel: 0, date: 20261231, time: 141500, rec_time: 1798700000, rec_time_length: 18, rec_type: 3, rec_size: '1.50M', file_name: 'c3.mp4' },
          ],
        }));
      }
      return res.end(JSON.stringify({ result: 200, count: 0, data: [] }));
    }
    res.end(JSON.stringify({ result: 200, data: [] }));
  });
  await new Promise((r) => listServer.listen(0, '127.0.0.1', r));
  const listPort = listServer.address().port;

  const appServer = createAppServer({ dataDir: tmpDir, autoInitStreams: false });
  await new Promise((r) => appServer.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${appServer.server.address().port}`;

  try {
    // Seed 2 clips via markDownloaded (one on 2026-12-29, one on 2026-12-31)
    const p1 = appServer.cloudDownloads.buildTargetMp4Path({ deviceId: devId, clipId: 90001, date: '2026-12-29', timeLabel: '08:15:30', recType: 3 });
    const p2 = appServer.cloudDownloads.buildTargetMp4Path({ deviceId: devId, clipId: 90002, date: '2026-12-31', timeLabel: '09:05:00', recType: 1 });
    fs.copyFileSync(sampleMp4, p1);
    fs.copyFileSync(sampleMp4, p2);
    appServer.cloudDownloads.markDownloaded({ deviceId: devId, clipId: 90001, date: '2026-12-29', timeLabel: '08:15:30', recType: 3, filePath: p1 });
    appServer.cloudDownloads.markDownloaded({ deviceId: devId, clipId: 90002, date: '2026-12-31', timeLabel: '09:05:00', recType: 1, filePath: p2 });

    // Also drop a 3rd MP4 directly onto disk WITHOUT calling markDownloaded (tests self-healing disk scan!)
    const pUntracked = appServer.cloudDownloads.buildTargetMp4Path({ deviceId: devId, clipId: 90004, date: '2026-12-29', timeLabel: '08:45:10', recType: 3 });
    fs.copyFileSync(sampleMp4, pUntracked);

    // --- Scenario A: Cloud Auth NOT configured at all ---
    const cfgRes = await (await fetch(`${baseUrl}/api/cloud/config`)).json();
    assert.equal(cfgRes.configured, false);
    assert.equal(cfgRes.downloadedDevices.length, 1);
    assert.equal(cfgRes.downloadedDevices[0].deviceId, devId);
    assert.equal(cfgRes.downloadedDevices[0].clipCount, 3);

    const datesOffRes = await fetch(`${baseUrl}/api/cloud/${devId}/dates`);
    assert.equal(datesOffRes.status, 200);
    const datesOff = await datesOffRes.json();
    assert.deepEqual(datesOff.dates.map((d) => d.date), ['2026-12-31', '2026-12-29']);
    assert.equal(datesOff.dates[0].localOnly, true);
    assert.equal(datesOff.dates[0].downloadedCount, 1);
    assert.equal(datesOff.dates[1].localOnly, true);
    assert.equal(datesOff.dates[1].downloadedCount, 2);

    const clipsOffRes = await fetch(`${baseUrl}/api/cloud/${devId}/clips?date=2026-12-29`);
    assert.equal(clipsOffRes.status, 200);
    const clipsOff = await clipsOffRes.json();
    assert.equal(clipsOff.clips.length, 2);
    assert.deepEqual(clipsOff.clips.map((c) => c.id), [90004, 90001]); // newest-first
    assert.equal(clipsOff.clips.every((c) => c.downloaded === true && c.localOnly === true), true);
    assert.equal(clipsOff.hourly.length, 24);
    assert.equal(clipsOff.hourly[8].events, 2);

    // Playback serves straight from disk with no cloud config!
    const mp4OffRes = await fetch(`${baseUrl}/api/cloud/${devId}/clips/90004/video.mp4`);
    assert.equal(mp4OffRes.status, 200);
    assert.match(mp4OffRes.headers.get('content-type') || '', /video\/mp4/);
    const mp4OffBuf = Buffer.from(await mp4OffRes.arrayBuffer());
    assert.ok(mp4OffBuf.includes(Buffer.from('ftyp')));

    // Offline analysis works automatically even without cloud config!
    const anOffRes = await fetch(`${baseUrl}/api/cloud/${devId}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'day', date: '2026-12-29', sensitivity: 75 }),
    });
    assert.equal(anOffRes.status, 202);
    let anJob = null;
    for (let i = 0; i < 60; i++) {
      const { job } = await (await fetch(`${baseUrl}/api/cloud/analysis/status`)).json();
      if (job.status === 'completed' || job.status === 'error') {
        anJob = job;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(anJob.status, 'completed');
    assert.equal(anJob.localOnly, true);
    assert.equal(anJob.localClips, 2);
    assert.equal(anJob.cloudClips, 0);

    // --- Scenario B: Cloud configured, 2026-12-29 aged off 24h cloud, 2026-12-31 merges cloud + local ---
    await fetch(`${baseUrl}/api/cloud/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 1000009,
        accessToken: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        listHost: `127.0.0.1:${listPort}`,
        streamHost: '127.0.0.1',
        streamPort: 443,
      }),
    });

    const datesMerged = await (await fetch(`${baseUrl}/api/cloud/${devId}/dates`)).json();
    assert.deepEqual(datesMerged.dates.map((d) => d.date), ['2026-12-31', '2026-12-29']);
    assert.equal(datesMerged.dates[0].localOnly, false);
    assert.equal(datesMerged.dates[0].downloadedCount, 1);
    assert.equal(datesMerged.dates[1].localOnly, true);
    assert.equal(datesMerged.dates[1].downloadedCount, 2);

    const clips31 = await (await fetch(`${baseUrl}/api/cloud/${devId}/clips?date=2026-12-31`)).json();
    assert.deepEqual(clips31.clips.map((c) => c.id), [90003, 90002]);
    assert.equal(clips31.clips[0].downloaded, false);
    assert.equal(clips31.clips[1].downloaded, true);
    assert.equal(clips31.clips[1].localOnly, true);
    assert.equal(clips31.hourly[14].events, 1);
    assert.equal(clips31.hourly[9].continuous, 1);

    // --- Scenario C: Cloud server returns error (expired token) -> graceful fallback to local archive + warning ---
    cloudMode = 'error';
    const datesFallbackRes = await fetch(`${baseUrl}/api/cloud/${devId}/dates`);
    assert.equal(datesFallbackRes.status, 200);
    const datesFallback = await datesFallbackRes.json();
    assert.equal(datesFallback.dates.length, 2);
    assert.ok(datesFallback.cloudWarning.length > 0);

    const clipsFallbackRes = await fetch(`${baseUrl}/api/cloud/${devId}/clips?date=2026-12-29&refresh=1`);
    assert.equal(clipsFallbackRes.status, 200);
    const clipsFallback = await clipsFallbackRes.json();
    assert.equal(clipsFallback.clips.length, 2);
    assert.ok(clipsFallback.cloudWarning.length > 0);
  } finally {
    appServer.shutdown();
    await new Promise((r) => listServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cloud Playback Bookmarks / Favorites API persists across dates & cameras and supports playback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v380-favorites-'));
  const sampleMp4 = path.join(tmpDir, 'sample.mp4');
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#1e242c:s=320x180:r=8:d=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', sampleMp4,
  ], { windowsHide: true });

  const devA = '45678901';
  const devB = '56789012';
  const appServer = createAppServer({ dataDir: tmpDir, autoInitStreams: false });
  await new Promise((r) => appServer.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${appServer.server.address().port}`;

  try {
    // Seed locally downloaded clips across two dates on devA and one date on devB
    const pA1 = appServer.cloudDownloads.buildTargetMp4Path({ deviceId: devA, clipId: 71001, date: '2026-12-29', timeLabel: '05:28:54', recType: 3 });
    const pA2 = appServer.cloudDownloads.buildTargetMp4Path({ deviceId: devA, clipId: 71002, date: '2026-12-31', timeLabel: '01:13:08', recType: 1 });
    const pB1 = appServer.cloudDownloads.buildTargetMp4Path({ deviceId: devB, clipId: 72001, date: '2026-12-29', timeLabel: '00:53:47', recType: 3 });
    fs.copyFileSync(sampleMp4, pA1);
    fs.copyFileSync(sampleMp4, pA2);
    fs.copyFileSync(sampleMp4, pB1);
    appServer.cloudDownloads.markDownloaded({ deviceId: devA, clipId: 71001, date: '2026-12-29', timeLabel: '05:28:54', recType: 3, filePath: pA1 });
    appServer.cloudDownloads.markDownloaded({ deviceId: devA, clipId: 71002, date: '2026-12-31', timeLabel: '01:13:08', recType: 1, filePath: pA2 });
    appServer.cloudDownloads.markDownloaded({ deviceId: devB, clipId: 72001, date: '2026-12-29', timeLabel: '00:53:47', recType: 3, filePath: pB1 });

    // Bookmark 2 clips on devA (across two dates) and 1 clip on devB
    const f1 = await fetch(`${baseUrl}/api/cloud/${devA}/clips/71001/favorite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: true, clip: { date: '2026-12-29', timeLabel: '05:28:54', durationSec: 16, recType: 3 } }),
    });
    assert.equal(f1.status, 200);
    assert.equal((await f1.json()).state.favorite, true);

    await new Promise((r) => setTimeout(r, 15));
    const f2 = await fetch(`${baseUrl}/api/cloud/${devA}/clips/71002/favorite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: true, clip: { date: '2026-12-31', timeLabel: '01:13:08', durationSec: 22, recType: 1 } }),
    });
    assert.equal(f2.status, 200);

    await new Promise((r) => setTimeout(r, 15));
    const f3 = await fetch(`${baseUrl}/api/cloud/${devB}/clips/72001/favorite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: true, clip: { date: '2026-12-29', timeLabel: '00:53:47', durationSec: 12, recType: 3 } }),
    });
    assert.equal(f3.status, 200);

    // 1. Per-camera favorites list (devA spans both dates) + totalAllCameras = 3
    const devAFavs = await (await fetch(`${baseUrl}/api/cloud/favorites?deviceId=${devA}`)).json();
    assert.equal(devAFavs.count, 2);
    assert.equal(devAFavs.totalAllCameras, 3);
    assert.deepEqual(devAFavs.clips.map((c) => c.id), [71002, 71001]);
    assert.equal(devAFavs.clips.every((c) => c.favorite === true && c.downloaded === true), true);

    // 2. All-cameras favorites list returns all 3 clips across devA & devB
    const allFavs = await (await fetch(`${baseUrl}/api/cloud/favorites`)).json();
    assert.equal(allFavs.count, 3);
    assert.deepEqual(allFavs.clips.map((c) => c.id), [72001, 71002, 71001]);

    // 3. Regular date clip listing reflects favorite=true
    const dayClips = await (await fetch(`${baseUrl}/api/cloud/${devA}/clips?date=2026-12-29`)).json();
    assert.equal(dayClips.clips.find((c) => c.id === 71001).favorite, true);

    // 4. Playback of a favorited clip serves valid MP4 straight from disk
    const playRes = await fetch(`${baseUrl}/api/cloud/${devB}/clips/72001/video.mp4`);
    assert.equal(playRes.status, 200);
    assert.ok(Buffer.from(await playRes.arrayBuffer()).includes(Buffer.from('ftyp')));

    // 5. Unbookmarking removes it cleanly and persists across restart
    const unfRes = await fetch(`${baseUrl}/api/cloud/${devA}/clips/71001/favorite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: false }),
    });
    assert.equal(unfRes.status, 200);
    assert.equal((await unfRes.json()).state.favorite, false);

    const reloaded = new CloudDownloadStore(tmpDir);
    assert.equal(reloaded.isFavorite(devA, 71001), false);
    assert.equal(reloaded.isFavorite(devA, 71002), true);
    assert.equal(reloaded.isFavorite(devB, 72001), true);
    assert.equal(reloaded.listFavorites('').length, 2);
  } finally {
    appServer.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
