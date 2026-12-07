'use strict';

/**
 * tracker/stateStore.js
 * ------------------------------------------------------------------
 * Atomic, serialized Write-Ahead JSON persistence with a write-queue
 * mutex. No native sqlite3 / node-gyp: everything is plain JSON written
 * to `<file>.tmp` and atomically renamed, so a power cut mid-write can
 * never leave a half-written swarm database behind.
 */

const fs = require('fs');
const path = require('path');

class StateStore {
  /**
   * @param {string} filePath absolute or relative path to the JSON file
   * @param {{pick?: (state:any)=>any}} options `pick` selects the subset
   *        of in-memory state that should hit the disk (runtime-only
   *        fields like packets/logs stay in RAM).
   */
  constructor(filePath, options = {}) {
    this.filePath = path.resolve(filePath);
    this.pick = options.pick || ((s) => s);
    this.state = null;
    this.queue = Promise.resolve();
    this.writes = 0;
    this.lastError = null;
  }

  /** Loads existing state or seeds it with `factory()`. */
  load(factory) {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = parsed;
      return this.state;
    } catch (err) {
      this.state = typeof factory === 'function' ? factory() : {};
      return this.state;
    }
  }

  /** Queues an atomic write; writes never interleave. */
  save() {
    this.queue = this.queue
      .then(() => this.writeAtomic())
      .catch((err) => {
        this.lastError = err;
        // Swallow so a single failed write does not poison the queue.
      });
    return this.queue;
  }

  writeAtomic() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    const data = JSON.stringify(this.pick(this.state), null, 2);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.filePath);
    this.writes += 1;
  }

  /** Awaits every queued write (used by tests and graceful shutdown). */
  async flush() {
    await this.queue;
    return this.writes;
  }
}

module.exports = { StateStore };
