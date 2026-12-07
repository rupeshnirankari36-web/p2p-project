'use strict';

/**
 * peer/storage.js
 * ------------------------------------------------------------------
 * Chunk storage with crash-safe atomic writes.
 *
 *   write:  <hash>.chk.tmp  ->  SHA-256 verify  ->  fs.renameSync() -> <hash>.chk
 *   boot:   sweep orphan *.tmp files left by a power cut / Ctrl+C
 *   read:   chunks are content addressed, so any peer that holds a chunk
 *           can immediately seed it to the rest of the swarm.
 *
 * No database, no native modules - just the filesystem.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const security = require('../shared/security');

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

class ChunkStorage {
  constructor({ sandboxDir }) {
    this.sandboxDir = path.resolve(sandboxDir);
    this.chunksDir = path.join(this.sandboxDir, 'chunks');
    this.downloadsDir = path.join(this.sandboxDir, 'downloads');
    this.libraryDir = path.join(this.sandboxDir, 'library');
    this.manifestFile = path.join(this.sandboxDir, 'manifests.json');
    /** @type {Set<string>} chunk hashes present on disk */
    this.have = new Set();
    /** @type {Map<string, object>} fileId -> manifest */
    this.manifests = new Map();
    this.writeLock = new Map();
  }

  init() {
    fs.mkdirSync(this.chunksDir, { recursive: true });
    fs.mkdirSync(this.downloadsDir, { recursive: true });
    fs.mkdirSync(this.libraryDir, { recursive: true });
    this.sweepTmp();
    this.loadChunkIndex();
    this.loadManifests();
    return this;
  }

  /* ---------------- startup recovery ---------------- */

  /** Deletes orphan `.tmp` files (power failure / Ctrl+C mid-write). */
  sweepTmp() {
    let removed = 0;
    const dirs = [this.sandboxDir, this.chunksDir, this.downloadsDir];
    for (const dir of dirs) {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith('.tmp')) continue;
        try {
          fs.unlinkSync(path.join(dir, entry.name));
          removed += 1;
        } catch (err) {
          /* ignore */
        }
      }
    }
    return removed;
  }

  loadChunkIndex() {
    this.have.clear();
    let entries = [];
    try {
      entries = fs.readdirSync(this.chunksDir);
    } catch (err) {
      return;
    }
    for (const name of entries) {
      if (!name.endsWith('.chk')) continue;
      this.have.add(name.slice(0, -4));
    }
  }

  loadManifests() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.manifestFile, 'utf8'));
      for (const manifest of raw.manifests || []) {
        if (manifest && manifest.fileId) this.manifests.set(manifest.fileId, manifest);
      }
    } catch (err) {
      /* first boot */
    }
  }

  persistManifests() {
    const payload = { version: 1, manifests: Array.from(this.manifests.values()) };
    const tmp = `${this.manifestFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, this.manifestFile);
  }

  addManifest(manifest) {
    this.manifests.set(manifest.fileId, manifest);
    this.persistManifests();
    return manifest;
  }

  getManifest(fileId) {
    return this.manifests.get(fileId) || null;
  }

  listManifests() {
    return Array.from(this.manifests.values());
  }

  /* ---------------- chunk I/O ---------------- */

  chunkPath(hash) {
    if (!/^[0-9a-f]{64}$/.test(String(hash))) {
      throw new security.SecurityError('Illegal chunk hash');
    }
    return path.join(this.chunksDir, `${hash}.chk`);
  }

  has(hash) {
    return this.have.has(hash);
  }

  /** Atomic verify-then-commit chunk write (always asynchronous). */
  async writeChunk(hash, buffer) {
    // Validate the content address before doing any work: a hostile hash
    // must never reach the filesystem.
    this.chunkPath(hash);
    if (this.have.has(hash)) return { hash, written: false };
    const actual = sha256Hex(buffer);
    if (actual !== hash) {
      const err = new Error(`Chunk hash mismatch: expected ${hash.slice(0, 12)} got ${actual.slice(0, 12)}`);
      err.code = 'EHASHMISMATCH';
      throw err;
    }
    const existing = this.writeLock.get(hash);
    if (existing) return existing;

    const promise = (async () => {
      const dest = this.chunkPath(hash);
      const tmp = path.join(this.chunksDir, `${hash}.chk.tmp`);
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, buffer);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, dest);
      this.have.add(hash);
      return { hash, written: true };
    })();
    this.writeLock.set(hash, promise);
    promise
      .catch(() => {})
      .finally(() => this.writeLock.delete(hash));
    return promise;
  }

  readChunk(hash) {
    const file = this.chunkPath(hash);
    const buffer = fs.readFileSync(file);
    return buffer;
  }

  removeChunk(hash) {
    try {
      fs.unlinkSync(this.chunkPath(hash));
    } catch (err) {
      /* already gone */
    }
    this.have.delete(hash);
  }

  /** Indices of `manifest.chunks` already present locally. */
  bitfield(manifest) {
    const present = [];
    for (const chunk of manifest.chunks) {
      if (this.have.has(chunk.hash)) present.push(chunk.i);
    }
    return present;
  }

  /** Drops every chunk belonging to a file (chaos-audit reset). */
  clearFile(manifest, { keepShared = true } = {}) {
    const shared = new Set();
    if (keepShared) {
      for (const other of this.manifests.values()) {
        if (other.fileId === manifest.fileId) continue;
        for (const chunk of other.chunks) {
          if (this.have.has(chunk.hash)) shared.add(chunk.hash);
        }
      }
    }
    let removed = 0;
    for (const chunk of manifest.chunks) {
      if (shared.has(chunk.hash)) continue;
      if (!this.have.has(chunk.hash)) continue;
      this.removeChunk(chunk.hash);
      removed += 1;
    }
    return removed;
  }

  /* ---------------- assembly ---------------- */

  /**
   * Assembles the file from verified chunks and authenticates the whole
   * file against the manifest's SHA-256 before the atomic rename.
   */
  assemble(manifest, { destName } = {}) {
    const fileName = security.sanitizeFileName(destName || manifest.name);
    const dest = path.join(this.downloadsDir, fileName);
    const tmp = `${dest}.${process.pid}.tmp`;
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(tmp, 'w');
    let written = 0;
    try {
      for (const chunk of manifest.chunks) {
        if (!this.have.has(chunk.hash)) {
          throw new Error(`Cannot assemble: missing chunk ${chunk.i} (${chunk.hash.slice(0, 12)})`);
        }
        const buffer = this.readChunk(chunk.hash);
        if (buffer.length !== chunk.len) {
          throw new Error(`Cannot assemble: chunk ${chunk.i} length mismatch`);
        }
        hash.update(buffer);
        fs.writeFileSync(fd, buffer);
        written += buffer.length;
      }
      fs.fsyncSync(fd);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch (e) {
        /* ignore */
      }
      try {
        fs.unlinkSync(tmp);
      } catch (e) {
        /* ignore */
      }
      throw err;
    }
    fs.closeSync(fd);

    const digest = hash.digest('hex');
    if (digest !== manifest.fileHash) {
      try {
        fs.unlinkSync(tmp);
      } catch (err) {
        /* ignore */
      }
      const err = new Error('Assembled file failed SHA-256 verification');
      err.code = 'EINTEGRITY';
      err.expected = manifest.fileHash;
      err.actual = digest;
      throw err;
    }
    fs.renameSync(tmp, dest);
    return { path: dest, name: fileName, bytes: written, sha256: digest, verified: true };
  }

  /* ---------------- library ---------------- */

  listLibrary() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.libraryDir, { withFileTypes: true });
    } catch (err) {
      return [];
    }
    return entries
      .filter((e) => e.isFile() && !e.name.endsWith('.tmp'))
      .map((e) => {
        const stat = fs.statSync(path.join(this.libraryDir, e.name));
        return { name: e.name, size: stat.size, mtime: stat.mtimeMs };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Copies a library file into this peer's sandbox (virtual lab seeding). */
  importLibraryFile(sourcePath, name) {
    const safeName = security.sanitizeFileName(name || path.basename(sourcePath));
    const dest = path.join(this.libraryDir, safeName);
    if (path.resolve(sourcePath) !== path.resolve(dest)) fs.copyFileSync(sourcePath, dest);
    return dest;
  }

  libraryPath(name) {
    return security.safeResolve(this.libraryDir, security.sanitizeFileName(name));
  }
}

module.exports = { ChunkStorage, sha256Hex };
