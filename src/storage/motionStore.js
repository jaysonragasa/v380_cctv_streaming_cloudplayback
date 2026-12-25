'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_EVENTS = 60;

class MotionStore {
  constructor(dataDir) {
    this.motionDir = path.join(dataDir || path.join(process.cwd(), 'data'), 'motion');
    this.indexFile = path.join(this.motionDir, 'events.json');
    this.ensureDir();
    this.events = this.load();
  }

  ensureDir() {
    if (!fs.existsSync(this.motionDir)) {
      fs.mkdirSync(this.motionDir, { recursive: true });
    }
  }

  load() {
    if (!fs.existsSync(this.indexFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  save() {
    this.ensureDir();
    const tmp = `${this.indexFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.events, null, 2), 'utf8');
    fs.renameSync(tmp, this.indexFile);
  }

  list(cameraId = null) {
    if (cameraId) {
      return this.events.filter((e) => e.cameraId === cameraId);
    }
    return [...this.events];
  }

  add({ cameraId, cameraName, score = 0, imageBase64 = '' }) {
    this.ensureDir();
    const id = `mot_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    let hasImage = false;

    if (imageBase64 && typeof imageBase64 === 'string') {
      const clean = imageBase64.replace(/^data:image\/\w+;base64,/, '');
      const buf = Buffer.from(clean, 'base64');
      if (buf.length > 200 && buf.length < 3 * 1024 * 1024) {
        fs.writeFileSync(path.join(this.motionDir, `${id}.jpg`), buf);
        hasImage = true;
      }
    }

    const evt = {
      id,
      cameraId,
      cameraName: cameraName || cameraId,
      score: Math.round(Number(score) * 10) / 10,
      hasImage,
      imageUrl: hasImage ? `/api/motion/events/${id}/image.jpg` : '',
      timestamp: new Date().toISOString(),
    };

    this.events.unshift(evt);

    // Prune oldest events & images beyond MAX_EVENTS
    while (this.events.length > MAX_EVENTS) {
      const removed = this.events.pop();
      if (removed && removed.hasImage) {
        const fp = path.join(this.motionDir, `${removed.id}.jpg`);
        try { fs.unlinkSync(fp); } catch {}
      }
    }

    this.save();
    return evt;
  }

  getImagePath(eventId) {
    if (!/^mot_\d+_[0-9a-f]+$/.test(String(eventId || ''))) {
      return null;
    }
    const fp = path.join(this.motionDir, `${eventId}.jpg`);
    return fs.existsSync(fp) ? fp : null;
  }

  clear(cameraId = null) {
    const keep = [];
    for (const evt of this.events) {
      if (cameraId && evt.cameraId !== cameraId) {
        keep.push(evt);
      } else if (evt.hasImage) {
        try { fs.unlinkSync(path.join(this.motionDir, `${evt.id}.jpg`)); } catch {}
      }
    }
    this.events = keep;
    this.save();
  }
}

module.exports = { MotionStore };
