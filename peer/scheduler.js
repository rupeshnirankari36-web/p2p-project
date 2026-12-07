'use strict';

/**
 * peer/scheduler.js
 * ------------------------------------------------------------------
 * The heart of the swarm:
 *
 *   - S-Score hardware/fairness/load aware seeder ranking
 *       S = 0.40*Power - 0.25*min(RTT,100) + 0.20*Reciprocity - 0.15*Load
 *   - Rarest-Chunk-First ordering with live holder histograms
 *   - 4-worker parallel pool with in-flight request coalescing
 *   - 1500 ms direct HTTP attempt -> automatic Tracker WS binary relay
 *   - 2000 ms stall watchdog: abort, penalise the peer, reroute the chunk
 *
 * Transport functions are injected (see createDirectFetcher /
 * createRelayFetcher) so the scheduler is unit-testable without sockets.
 */

const crypto = require('crypto');
const http = require('http');

const { SCORE, HEALTH, SCHEDULER, TIMING } = require('../shared/constants');
const security = require('../shared/security');

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/* ------------------------------------------------------------------ *
 * S-Score
 * ------------------------------------------------------------------ */

/**
 * Composite seeder score in [-100, 100].
 * @param {{vitals?: object, rttMs?: number}} peer
 * @returns {number}
 */
function computeSScore(peer) {
  const vitals = (peer && peer.vitals) || {};
  const power = clamp(num(vitals.powerScore, 100), 0, 100);
  const latency = Math.min(num(peer && peer.rttMs, 0), 100);
  const reciprocity = clamp(num(vitals.reciprocityScore, 50), 0, 100);
  const load = clamp(num(vitals.loadPenalty, 0), 0, 100);

  const score =
    SCORE.W_POWER * power -
    SCORE.W_LATENCY * latency +
    SCORE.W_RECIPROCITY * reciprocity -
    SCORE.W_LOAD * load;

  return Math.round(clamp(score, SCORE.MIN, SCORE.MAX) * 100) / 100;
}

/** Health ring state used by the topology graph. */
function assessHealth(score, peer) {
  const sim = (peer && peer.sim) || {};
  if (sim.killed) return { state: 'red', reason: 'KILLED' };
  if (peer && peer.status === 'offline') return { state: 'red', reason: 'OFFLINE' };
  if (peer && peer.vitals && peer.vitals.powerRestricted) {
    return { state: 'red', reason: 'POWER_RESTRICTED' };
  }
  if (score >= HEALTH.GREEN) return { state: 'green', reason: 'HEALTHY' };
  if (score >= HEALTH.AMBER) return { state: 'amber', reason: 'DEGRADED' };
  return { state: 'red', reason: 'LOW_SCORE' };
}

/** Power health from battery state (physical + virtual share this rule). */
function computePowerScore({ hasBattery, batteryPercent, isCharging }) {
  if (!hasBattery || isCharging) return { powerScore: 100, powerRestricted: false };
  const pct = clamp(num(batteryPercent, 100), 0, 100);
  return { powerScore: pct, powerRestricted: pct < SCORE.POWER_RESTRICTED };
}

/** Tit-for-tat reciprocity R = min(100, 50*(up+1MB)/(down+1MB)). */
function computeReciprocity(uploadedBytes, downloadedBytes) {
  const mb = 1024 * 1024;
  const ratio = (num(uploadedBytes, 0) + mb) / (num(downloadedBytes, 0) + mb);
  return Math.round(clamp(50 * ratio, 0, 100) * 100) / 100;
}

/* ------------------------------------------------------------------ *
 * Rarest-chunk-first ordering
 * ------------------------------------------------------------------ */

/**
 * @param {Array<{i:number,hash:string,len:number}>} missing
 * @param {Map<number, string[]>} holdersByIndex index -> peerIds holding it
 */
function orderMissingChunks(missing, holdersByIndex) {
  return missing
    .map((chunk) => ({
      chunk,
      rarity: (holdersByIndex.get(chunk.i) || []).length,
    }))
    .sort((a, b) => {
      if (a.rarity !== b.rarity) return a.rarity - b.rarity;
      return a.chunk.hash < b.chunk.hash ? -1 : 1;
    })
    .map((entry) => entry.chunk);
}

/* ------------------------------------------------------------------ *
 * Transport: direct TCP/HTTP chunk streams
 * ------------------------------------------------------------------ */

/**
 * Direct peer-to-peer chunk fetch. A 1500 ms header timeout catches
 * firewall-blocked ports, and the 2000 ms watchdog fires when a peer
 * stops sending mid-stream (cable unplug / killed node).
 */
function createDirectFetcher({ peerId, keys, timeoutMs, stallMs, onStall } = {}) {
  const headerTimeout = timeoutMs || TIMING.DIRECT_TIMEOUT_MS;
  const inactivity = stallMs || TIMING.STALL_MS;

  return function fetchDirect(peer, hash) {
    return new Promise((resolve, reject) => {
      const token = security.deriveToken(keys.macKey, 'chunk', peerId);
      const startedAt = process.hrtime.bigint();
      let settled = false;
      let watchdog = null;
      let req = null;

      const cleanup = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = null;
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (onStall) onStall(peer, err);
        try {
          if (req) req.destroy();
        } catch (e) {
          /* ignore */
        }
        reject(err);
      };
      const bump = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          const err = new Error(`stall watchdog: no data for ${inactivity}ms`);
          err.code = 'ESTALL';
          fail(err);
        }, inactivity);
      };

      req = http.request(
        {
          host: peer.address,
          port: peer.port,
          path: `/chunk/${hash}`,
          method: 'GET',
          headers: { 'x-peer-id': peerId, 'x-peer-token': token },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            const err = new Error(`chunk HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            fail(err);
            return;
          }
          const iv = res.headers['x-iv'];
          const tag = res.headers['x-tag'];
          const parts = [];
          bump();
          res.on('data', (part) => {
            parts.push(part);
            bump();
          });
          res.on('error', (err) => fail(err));
          res.on('aborted', () => fail(new Error('response aborted')));
          res.on('end', () => {
            if (settled) return;
            cleanup();
            settled = true;
            const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
            try {
              const buffer = security.decryptChunk(keys.encKey, {
                iv,
                tag,
                data: Buffer.concat(parts),
              });
              resolve({ buffer, via: 'direct', ms: Math.round(ms * 10) / 10 });
            } catch (err) {
              reject(err);
            }
          });
        }
      );

      req.setTimeout(headerTimeout, () => {
        const err = new Error(`direct connect timeout ${headerTimeout}ms`);
        err.code = 'ETIMEOUT';
        fail(err);
      });
      req.on('error', (err) => fail(err));
      req.end();
    });
  };
}

/* ------------------------------------------------------------------ *
 * Transport: tracker WebSocket binary relay fallback
 * ------------------------------------------------------------------ */

/**
 * Chunk fetch through the tracker's Socket.io relay. Used automatically
 * when the direct TCP port is blocked by college Windows Firewall - the
 * outbound WebSocket means zero firewall prompts / admin rights.
 */
function createRelayFetcher({ peerId, keys, socket, timeoutMs } = {}) {
  const waitMs = timeoutMs || TIMING.STALL_MS * 2;
  const pending = new Map();
  let counter = 0;

  socket.on('relay:result', (msg) => {
    if (!msg || !msg.requestId) return;
    const handler = pending.get(msg.requestId);
    if (handler) {
      pending.delete(msg.requestId);
      handler(msg);
    }
  });

  return function fetchRelay(peer, hash) {
    return new Promise((resolve, reject) => {
      if (!socket || !socket.connected) {
        reject(new Error('relay socket not connected'));
        return;
      }
      const startedAt = process.hrtime.bigint();
      const requestId = `${peerId}-${Date.now().toString(36)}-${counter++}`;
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('relay timeout'));
      }, waitMs);

      pending.set(requestId, (msg) => {
        clearTimeout(timer);
        if (!msg.ok) {
          reject(new Error(msg.error || 'relay failed'));
          return;
        }
        const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
        try {
          const buffer = security.decryptChunk(keys.encKey, msg);
          resolve({ buffer, via: 'relay', ms: Math.round(ms * 10) / 10 });
        } catch (err) {
          reject(err);
        }
      });

      socket.emit('relay:request', { requestId, ownerId: peer.id, hash });
    });
  };
}

/* ------------------------------------------------------------------ *
 * SwarmScheduler
 * ------------------------------------------------------------------ */

class SwarmScheduler {
  constructor(options = {}) {
    this.peerId = options.peerId;
    this.storage = options.storage;
    this.workers = options.workers || SCHEDULER.WORKERS;
    this.stallMs = options.stallMs || SCHEDULER.STALL_MS;
    this.fetchDirect = options.fetchDirect || (() => Promise.reject(new Error('no direct transport')));
    this.fetchRelay = options.fetchRelay || (() => Promise.reject(new Error('no relay transport')));
    this.report = options.report || (() => {});
    this.log = options.log || (() => {});
    this.maxRounds = options.maxRounds || 4;
    // Tunnel/NAT peers cannot accept inbound sockets: never waste the direct
    // budget, go straight to the tracker relay.
    this.relayOnly = Boolean(options.relayOnly);

    /** @type {Map<string, object>} peerId -> peer snapshot */
    this.peers = new Map();
    /** @type {Map<string, number>} peerId -> score penalty (decays) */
    this.penalties = new Map();
    /** @type {Map<string, Promise>} hash -> in-flight request (coalescing) */
    this.inFlight = new Map();
    /** @type {Set<string>} jobIds the dashboard asked to cancel */
    this.cancelled = new Set();
    /** @type {Map<string, number>} peerId -> chunks currently in flight */
    this.activeByPeer = new Map();
    /** @type {Map<string, number>} jobId -> corrupt payloads rejected */
    this.corruptByJob = new Map();
    this.stats = { chunksServedDirect: 0, chunksServedRelay: 0, corruptRetries: 0, stalls: 0 };
  }

  cancel(jobId) {
    if (jobId) this.cancelled.add(jobId);
  }

  setPeers(list) {
    if (!Array.isArray(list)) return;
    this.peers.clear();
    for (const peer of list) {
      if (!peer || !peer.id) continue;
      this.peers.set(peer.id, peer);
    }
  }

  scoreFor(peer) {
    return computeSScore(peer) - (this.penalties.get(peer.id) || 0);
  }

  penalise(peerId, amount = 8) {
    const current = this.penalties.get(peerId) || 0;
    this.penalties.set(peerId, Math.min(80, current + amount));
  }

  /** index -> [peerId] holder map for a file. */
  holdersByIndex(fileId) {
    const map = new Map();
    for (const peer of this.peers.values()) {
      if (peer.id === this.peerId) continue;
      if (peer.status && peer.status !== 'online') continue;
      const bitfield = peer.files ? peer.files[fileId] : null;
      if (!bitfield) continue;
      for (const index of bitfield) {
        const list = map.get(index);
        if (list) list.push(peer.id);
        else map.set(index, [peer.id]);
      }
    }
    return map;
  }

  /**
   * Candidate seeders for one chunk, best S-Score first. The live in-flight
   * count is subtracted from the score so four workers spread their chunks
   * across several seeders instead of hammering the single best peer.
   */
  candidatesFor(holders, holdersByIndex) {
    const out = [];
    for (const peerId of holders || []) {
      const peer = this.peers.get(peerId);
      if (!peer) continue;
      if (peer.id === this.peerId) continue;
      if (peer.status && peer.status !== 'online') continue;
      if (peer.sim && peer.sim.killed) continue;
      const active = this.activeByPeer.get(peer.id) || 0;
      out.push({ peer, score: this.scoreFor(peer) - active * 10, baseScore: this.scoreFor(peer) });
    }
    out.sort((a, b) => b.score - a.score);
    // POWER_RESTRICTED peers go last (only used when nothing else holds it).
    const healthy = out.filter((c) => !(c.peer.vitals && c.peer.vitals.powerRestricted));
    const restricted = out.filter((c) => c.peer.vitals && c.peer.vitals.powerRestricted);
    return [...healthy, ...restricted];
  }

  enterPeer(peerId) {
    this.activeByPeer.set(peerId, (this.activeByPeer.get(peerId) || 0) + 1);
  }

  leavePeer(peerId) {
    this.activeByPeer.set(peerId, Math.max(0, (this.activeByPeer.get(peerId) || 1) - 1));
  }

  /** Single source of truth for corrupt-payload accounting. */
  noteCorrupt(jobId, info) {
    this.corruptByJob.set(jobId, (this.corruptByJob.get(jobId) || 0) + 1);
    this.stats.corruptRetries += 1;
    this.report('job:event', { jobId, type: 'corrupt', ...info });
  }

  /** Records an AES-GCM authentication failure as a corrupt-payload event. */
  noteTransportError(jobId, chunk, peer, err) {
    if (err && err.code === 'ESTALL') this.stats.stalls += 1;
    const authenticationFailed =
      err && (err.code === 'ESECURITY' || /authentication failed/i.test(err.message || ''));
    if (!authenticationFailed) return;
    this.noteCorrupt(jobId, {
      hash: chunk.hash,
      index: chunk.i,
      peerId: peer.id,
      message: `AES-256-GCM authentication failed for chunk ${chunk.i} from ${peer.name || peer.id} - retrying elsewhere`,
    });
  }

  /**
   * One chunk: try the best holder directly, fall back to the tracker
   * relay, and finally move to the next holder.
   */
  async fetchChunkWithFallback(chunk, candidates, jobId) {
    const errors = [];
    for (const { peer } of candidates) {
      this.enterPeer(peer.id);
      try {
        if (!this.relayOnly) {
          try {
            const direct = await this.fetchDirect(peer, chunk.hash);
            this.stats.chunksServedDirect += 1;
            return { ...direct, peer };
          } catch (err) {
            errors.push(`${peer.name || peer.id} direct: ${err.message}`);
            this.noteTransportError(jobId, chunk, peer, err);
          }
        }
        try {
          const relay = await this.fetchRelay(peer, chunk.hash);
          this.stats.chunksServedRelay += 1;
          return { ...relay, peer };
        } catch (err) {
          errors.push(`${peer.name || peer.id} relay: ${err.message}`);
          this.noteTransportError(jobId, chunk, peer, err);
        }
        this.penalise(peer.id, 6);
      } finally {
        this.leavePeer(peer.id);
      }
    }
    const error = new Error(`No seeder served chunk ${chunk.i}: ${errors.slice(0, 3).join(' | ')}`);
    error.code = 'ENOSEEDER';
    throw error;
  }

  /**
   * Downloads every missing chunk of `manifest` to this peer.
   * @returns {Promise<object>} job summary
   */
  async download({ jobId, manifest }) {
    this.cancelled.delete(jobId);
    const startedAt = Date.now();
    const totalChunks = manifest.chunks.length;
    const totalBytes = manifest.size;
    const present = manifest.chunks.filter((chunk) => this.storage.has(chunk.hash));
    const presentBytes = present.reduce((sum, chunk) => sum + chunk.len, 0);

    let downloadedChunks = 0;
    let downloadedBytes = 0;
    const via = { direct: 0, relay: 0 };
    const corruptCount = () => this.corruptByJob.get(jobId) || 0;

    const emitProgress = (phase, extra = {}) => {
      this.report('job:progress', {
        jobId,
        phase,
        chunksDone: present.length + downloadedChunks,
        chunksTotal: totalChunks,
        bytesDone: presentBytes + downloadedBytes,
        bytesTotal: totalBytes,
        dedupBytes: presentBytes,
        via,
        corruptRetries: corruptCount(),
        ...extra,
      });
    };

    emitProgress('starting');

    const holdersByIndex = this.holdersByIndex(manifest.fileId);
    const missing = manifest.chunks.filter((chunk) => !this.storage.has(chunk.hash));
    let queue = orderMissingChunks(missing, holdersByIndex);

    let lastEmit = 0;
    const maybeEmit = () => {
      const now = Date.now();
      if (now - lastEmit > 250) {
        lastEmit = now;
        emitProgress('downloading');
      }
    };

    const fetchOne = async (chunk) => {
      const candidates = this.candidatesFor(holdersByIndex.get(chunk.i), holdersByIndex);
      if (!candidates.length) {
        const err = new Error(`No online seeder holds chunk ${chunk.i}`);
        err.code = 'ENOSEEDER';
        throw err;
      }
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const result = await this.fetchChunkWithFallback(chunk, candidates, jobId);
          // Integrity check before it ever touches the disk.
          const digest = crypto.createHash('sha256').update(result.buffer).digest('hex');
          if (digest !== chunk.hash) {
            this.penalise(result.peer.id, 10);
            this.noteCorrupt(jobId, {
              hash: chunk.hash,
              index: chunk.i,
              peerId: result.peer.id,
              message: `Payload from ${result.peer.name || result.peer.id} failed SHA-256 verification - discarding chunk ${chunk.i}`,
            });
            lastError = new Error('corrupt chunk payload');
            continue; // retry, next attempt prefers another peer
          }
          await this.storage.writeChunk(chunk.hash, result.buffer);
          downloadViaCount(via, result.via);
          downloadedChunks += 1;
          downloadedBytes += chunk.len;
          this.report('chunk:served', {
            jobId,
            fileId: manifest.fileId,
            from: result.peer.id,
            fromName: result.peer.name || result.peer.id,
            to: this.peerId,
            hash: chunk.hash,
            index: chunk.i,
            size: chunk.len,
            via: result.via,
            ms: result.ms,
          });
          maybeEmit();
          return;
        } catch (err) {
          lastError = err;
          if (err.code === 'ENOSEEDER') break;
        }
      }
      const err = lastError || new Error('chunk download failed');
      err.chunkIndex = chunk.i;
      throw err;
    };

    const takeNext = () => (queue.length ? queue.shift() : null);

    const workerLoop = async (failures) => {
      for (;;) {
        if (this.cancelled.has(jobId)) return;
        const chunk = takeNext();
        if (!chunk) return;
        const existing = this.inFlight.get(chunk.hash);
        if (existing) {
          // Request coalescing: 4 workers must never pull the same chunk twice.
          try {
            await existing;
          } catch (err) {
            failures.push(chunk);
          }
          continue;
        }
        const promise = fetchOne(chunk);
        this.inFlight.set(chunk.hash, promise);
        try {
          await promise;
        } catch (err) {
          failures.push(chunk);
          this.log('warn', `chunk ${chunk.i} failed: ${err.message}`);
        } finally {
          this.inFlight.delete(chunk.hash);
        }
      }
    };

    let round = 0;
    while (queue.length && round < this.maxRounds && !this.cancelled.has(jobId)) {
      const failures = [];
      await Promise.all(Array.from({ length: this.workers }, () => workerLoop(failures)));
      if (!failures.length) break;
      queue = failures;
      round += 1;
      if (queue.length) {
        this.log('warn', `retry round ${round}: ${queue.length} chunk(s) still missing`);
        await new Promise((resolve) => setTimeout(resolve, 250 * round));
      }
    }

    if (this.cancelled.has(jobId)) {
      this.cancelled.delete(jobId);
      const err = new Error('job cancelled');
      err.code = 'ECANCELLED';
      emitProgress('cancelled');
      throw err;
    }

    if (queue.length) {
      emitProgress('failed');
      const err = new Error(`${queue.length} chunk(s) could not be retrieved after ${round} rounds`);
      err.code = 'EINCOMPLETE';
      throw err;
    }

    const assembled = this.storage.assemble(manifest);
    const durationMs = Date.now() - startedAt;
    const summary = {
      jobId,
      ok: true,
      fileId: manifest.fileId,
      name: manifest.name,
      chunksTotal: totalChunks,
      chunksDownloaded: downloadedChunks,
      bytesTotal: totalBytes,
      bytesDownloaded: downloadedBytes,
      dedupBytes: presentBytes,
      savingsPercent: totalBytes > 0 ? Math.round((presentBytes / totalBytes) * 10000) / 100 : 100,
      durationMs,
      throughputBps:
        durationMs > 0 ? Math.round((downloadedBytes / (durationMs / 1000)) * 100) / 100 : 0,
      via,
      corruptRetries: corruptCount(),
      workers: this.workers,
      sha256Ok: assembled.verified,
      assembledPath: assembled.path,
    };
    emitProgress('complete');
    this.report('job:done', summary);
    this.corruptByJob.delete(jobId);
    return summary;
  }
}

function downloadViaCount(via, kind) {
  if (kind === 'relay') via.relay += 1;
  else via.direct += 1;
}

module.exports = {
  SwarmScheduler,
  computeSScore,
  assessHealth,
  computePowerScore,
  computeReciprocity,
  orderMissingChunks,
  createDirectFetcher,
  createRelayFetcher,
  clamp,
};
