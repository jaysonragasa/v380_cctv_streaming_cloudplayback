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
