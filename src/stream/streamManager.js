'use strict';

const EventEmitter = require('events');
const { CameraSession } = require('./cameraSession');

/**
 * Coordinates all configured CCTV camera sessions and multiplexes live stream frames.
 */
class StreamManager extends EventEmitter {
  constructor(cameraStore, { ffmpegPath = 'ffmpeg' } = {}) {
    super();
    this.store = cameraStore;
    this.ffmpegPath = ffmpegPath;
    this.sessions = new Map();
  }

  initFromStore() {
    const list = this.store.listInternal();
    for (const cam of list) {
      this.createSession(cam, cam.autoStart !== false);
    }
  }

  createSession(cam, autoStart = false) {
    const existing = this.sessions.get(cam.id);
    if (existing) {
      existing.stop();
      existing.removeAllListeners();
      this.sessions.delete(cam.id);
    }

    // Browser-local webcams stream directly via getUserMedia; no server-side FFmpeg session needed
    if (cam.protocol === 'webcam') {
      return null;
    }

    const session = new CameraSession(cam, { ffmpegPath: this.ffmpegPath });
    session.on('status', (status) => this.emit('status', status));
    session.on('init', (evt) => this.emit('init', evt));
    session.on('segment', (evt) => this.emit('segment', evt));
    session.on('jpeg', (evt) => this.emit('jpeg', evt));
    session.on('audio', (evt) => this.emit('audio', evt));
    session.on('control_progress', (evt) => this.emit('control_progress', evt));

    this.sessions.set(cam.id, session);
    if (autoStart) {
      session.start();
    }
    return session;
  }

  getFallbackStatus(cam) {
    if (cam.protocol === 'webcam') {
      return {
        id: cam.id,
        state: 'webcam',
        source: 'webcam',
        message: 'Local Browser Webcam',
        fps: 0,
        micEnabled: Boolean(cam.micEnabled),
      };
    }
    return { id: cam.id, state: 'stopped', message: 'Idle', fps: 0, micEnabled: Boolean(cam.micEnabled) };
  }

  listWithStatus() {
    return this.store.list().map((cam) => {
      const session = this.sessions.get(cam.id);
      return {
        ...cam,
        status: session ? session.getStatus() : this.getFallbackStatus(cam),
      };
    });
  }

  reorderCameras(ids) {
    this.store.reorder(ids);
    return this.listWithStatus();
  }

  addCamera(input) {
    const { internal, public: pub } = this.store.add(input);
    const session = this.createSession(internal, internal.autoStart !== false);
    return {
      ...pub,
      status: session ? session.getStatus() : this.getFallbackStatus(pub),
    };
  }

  updateCamera(id, patch) {
    const res = this.store.update(id, patch);
    if (!res) return null;
    const prev = this.sessions.get(id);
    const wasRunning = prev ? prev.running : res.internal.autoStart !== false;
    const session = this.createSession(res.internal, wasRunning);
    return {
      ...res.public,
      status: session ? session.getStatus() : this.getFallbackStatus(res.public),
    };
  }

  removeCamera(id) {
    const session = this.sessions.get(id);
    if (session) {
      session.stop();
      session.removeAllListeners();
      this.sessions.delete(id);
    }
    return this.store.remove(id);
  }

  startCamera(id) {
    const cam = this.store.getInternal(id);
    if (!cam) return null;
    if (cam.protocol === 'webcam') return this.getFallbackStatus(cam);
    let session = this.sessions.get(id);
    if (!session) {
      session = this.createSession(cam, false);
    }
    session.start();
    return session.getStatus();
  }

  stopCamera(id) {
    const cam = this.store.getInternal(id);
    if (!cam) return null;
    if (cam.protocol === 'webcam') return this.getFallbackStatus(cam);
    const session = this.sessions.get(id);
    if (!session) return null;
    session.stop();
    return session.getStatus();
  }

  restartCamera(id) {
    const cam = this.store.getInternal(id);
    if (!cam) return null;
    if (cam.protocol === 'webcam') return this.getFallbackStatus(cam);
    const session = this.createSession(cam, true);
    return session.getStatus();
  }

  getSession(id) {
    return this.sessions.get(id) || null;
  }

  sendControl(id, command, options) {
    const session = this.sessions.get(id);
    if (!session) return false;
    return session.sendControl(command, options);
  }

  setMicEnabled(id, enabled) {
    const updated = this.store.update(id, { micEnabled: Boolean(enabled) });
    if (!updated) return null;
    const session = this.sessions.get(id);
    if (session) {
      session.setMicEnabled(Boolean(enabled));
    }
    return {
      ...updated.public,
      status: session ? session.getStatus() : { id, state: 'stopped', micEnabled: Boolean(enabled) },
    };
  }

  stopAll() {
    for (const session of this.sessions.values()) {
      session.stop();
    }
  }
}

module.exports = { StreamManager };
