'use strict';

/**
 * tracker/server.js
 * ------------------------------------------------------------------
 * Central Tracker (Express + Socket.io).
 *
 *   - Generates the 6-digit Room PIN and the swarm salt at startup
 *   - Authenticates every peer with PIN + HMAC-SHA256 token
 *   - Stores signed manifests (HMAC-SHA256) in an atomic JSON store
 *   - Dispatches download jobs to leechers over Socket.io
 *   - Relays encrypted chunk binaries when direct peer ports are blocked
 *   - Serves the prebuilt React dashboard (dashboard/dist)
 *   - Hosts the automated benchmark / chaos-audit endpoints
 *
 * Zero registry writes, zero admin rights, unprivileged port 4000 only.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { Server: SocketServer } = require('socket.io');

const {
  PROTO_VERSION,
  PORTS,
  TIMING,
  PACKET_BUFFER,
  DISCOVERY,
  ROOT_DIR,
  STATE_VERSION,
  SCHEDULER,
} = require('../shared/constants');
const security = require('../shared/security');
const { validateManifest } = require('../shared/fastcdc');
const { requestJson, pingRtt } = require('../shared/httpUtils');
const { loadConfig, resolvePath } = require('../shared/config');
const { computeSScore, assessHealth } = require('../peer/scheduler');
const { StateStore } = require('./stateStore');
const { AsyncLocalStorage } = require('node:async_hooks');
const benchmark = require('../scripts/benchmark-runner');
const versions = require('../shared/versions');
const { VirtualNodeManager } = require('./virtualNodes');

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

function normalizeIp(ip) {
  if (!ip) return null;
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  if (ip === '::1') return '127.0.0.1';
  return ip;
}

function createDefaultState(mode) {
  return {
    version: STATE_VERSION,
    proto: PROTO_VERSION,
    mode,
    createdAt: Date.now(),
    swarmSalt: null,
    peers: {},
    files: {},
    jobs: {},
    packets: [],
    logs: [],
    benchmarks: {},
    counters: { registered: 0, rejected: 0, relayBytes: 0, jobsStarted: 0 },
  };
}

function persistPick(root) {
  const rooms = {};
  for (const [pin, room] of Object.entries(root.rooms || {})) {
    const jobIds = Object.keys(room.jobs || {}).sort((a, b) => (room.jobs[a].startedAt || 0) - (room.jobs[b].startedAt || 0));
    const keep = jobIds.slice(-30);
    const jobs = {};
    for (const id of keep) jobs[id] = room.jobs[id];
    rooms[pin] = {
      createdAt: room.createdAt,
      swarmSalt: room.swarmSalt,
      files: room.files || {},
      jobs,
      benchmarks: room.benchmarks || {},
      counters: room.counters || {},
    };
  }
  return {
    version: root.version,
    proto: root.proto,
    mode: root.mode,
    createdAt: root.createdAt,
    rooms,
  };
}

/* ------------------------------------------------------------------ *
 * startTracker
 * ------------------------------------------------------------------ */

async function startTracker(options = {}) {
  const config = loadConfig();
  const mode = options.mode || config.mode || 'physical';
  const port = Number(options.port || config.tracker.port || PORTS.TRACKER);
  const host = options.host || config.tracker.host || '0.0.0.0';
  const roomPin = security.normalizePin(
    options.pin || process.env.P2P_ROOM_PIN || config.tracker.pin || security.generateRoomPin()
  );
  if (!security.isValidPin(roomPin)) {
    throw new Error('Room PIN must be exactly 6 digits (e.g. 849210)');
  }
  const stateFile = resolvePath(options.stateFile || config.tracker.stateFile);
  const dashboardDir = resolvePath(options.dashboardDir || config.dashboard.dist);
  const supervisorUrl = options.supervisorUrl || process.env.P2P_SUPERVISOR_URL || null;
  // Virtual PCs are hosted by the tracker itself, so every mode (Ethernet,
  // Wi-Fi, tunnel) can add simulated peers without the Virtual Lab.
  const virtualSandboxRoot = resolvePath(
    options.virtualSandbox || path.join(config.virtualLab.root || './virtual-lab', 'auto')
  );
  const maxVirtualNodes = Math.max(
    1,
    Math.min(12, Number(options.maxVirtual || process.env.P2P_MAX_VIRTUAL || 8))
  );

  const store = new StateStore(stateFile, { pick: persistPick });
  store.load(() => createDefaultState(mode));
  const root = store.state;
  root.mode = mode;
  root.proto = PROTO_VERSION;
  root.rooms = root.rooms && typeof root.rooms === 'object' ? root.rooms : {};

  const startedAt = Date.now();

  /**
   * Rooms are the unit of sharing: a 6-digit code IS the room. Every room
   * owns its peers, files, jobs, packet feed, logs, counters and — critically
   * — its own swarm salt, so a peer in room 123456 cannot decrypt, address or
   * even see a chunk belonging to room 654321.
   */
  const rooms = new Map();
  const als = new AsyncLocalStorage();

  const lanAddresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const addr of list || []) {
      if ((addr.family === 'IPv4' || addr.family === 4) && !addr.internal) lanAddresses.push(addr.address);
    }
  }

  const ROOM_LIMIT = 32;
  const ROOM_IDLE_PRUNE_MS = 6 * 60 * 60 * 1000;

  function newRoom(pin, seed = {}) {
    const room = {
      pin,
      createdAt: seed.createdAt || Date.now(),
      swarmSalt: seed.swarmSalt || security.generateSalt(),
      peers: seed.peers || {},
      files: seed.files || {},
      jobs: seed.jobs || {},
      packets: [],
      logs: [],
      benchmarks: seed.benchmarks || {},
      counters: { registered: 0, rejected: 0, relayBytes: 0, jobsStarted: 0, ...(seed.counters || {}) },
      // Pending receiver approvals (never persisted: a request that outlives a
      // tracker restart is stale by definition) and the security audit trail.
      requests: {},
      audit: [],
    };
    room.keys = security.deriveSessionKeys(pin, room.swarmSalt);
    rooms.set(pin, room);
    // Persistable view — shares the same mutable objects, so mutations stick.
    root.rooms[pin] = {
      createdAt: room.createdAt,
      swarmSalt: room.swarmSalt,
      files: room.files,
      jobs: room.jobs,
      benchmarks: room.benchmarks,
      counters: room.counters,
    };
    return room;
  }

  function dropRoom(pin) {
    if (pin === roomPin) return false;
    rooms.delete(pin);
    delete root.rooms[pin];
    return true;
  }

  for (const [pin, seed] of Object.entries(root.rooms)) {
    if (!security.isValidPin(pin) || !seed || typeof seed !== 'object') continue;
    newRoom(pin, seed);
  }

  // Migrate a pre-rooms state file (flat peers/files/salt) into one room.
  if (root.swarmSalt || root.files || root.peers) {
    const migrated = newRoom(roomPin, {
      createdAt: root.createdAt,
      swarmSalt: root.swarmSalt,
      files: root.files,
      jobs: root.jobs,
      benchmarks: root.benchmarks,
      counters: root.counters,
    });
    migrated.peers = root.peers || migrated.peers;
    delete root.peers;
    delete root.files;
    delete root.jobs;
    delete root.benchmarks;
    delete root.counters;
    delete root.swarmSalt;
  }

  if (!rooms.has(roomPin)) newRoom(roomPin);

  function roomOf(pin) {
    const normalized = security.normalizePin(pin || '');
    return rooms.get(normalized) || null;
  }

  function roomByPeer(peerId) {
    if (!peerId) return null;
    for (const room of rooms.values()) {
      if (room.peers[peerId]) return room;
    }
    return null;
  }

  function currentRoom() {
    const ctx = als.getStore();
    if (ctx && ctx.room) return ctx.room;
    return rooms.get(roomPin);
  }

  const withRoom = (room, fn) => als.run({ room }, fn);

  function roomInfo(room) {
    const online = Object.values(room.peers).filter((peer) => peer.status === 'online');
    return {
      pin: room.pin,
      formatted: security.formatPin(room.pin),
      createdAt: room.createdAt,
      peers: online.length,
      files: Object.keys(room.files).length,
      mode,
      join: {
        local: `http://127.0.0.1:${port}/?pin=${room.pin}`,
        lan: lanAddresses.map((address) => `http://${address}:${port}/?pin=${room.pin}`),
      },
      peersDetail: online.map((peer) => ({ id: peer.id, name: peer.name, address: peer.address, port: peer.port })),
    };
  }

  /** Room-scoped view of the active room; all existing code keeps using `state.*`. */
  const state = new Proxy(
    {},
    {
      get(_target, prop) {
        const room = currentRoom();
        if (prop === 'rooms') return rooms;
        if (prop === 'version' || prop === 'proto' || prop === 'mode' || prop === 'createdAt') return root[prop];
        return room[prop];
      },
      set(_target, prop, value) {
        const room = currentRoom();
        if (prop === 'version' || prop === 'proto' || prop === 'mode' || prop === 'createdAt') {
          root[prop] = value;
          return true;
        }
        room[prop] = value;
        return true;
      },
      has(_target, prop) {
        return prop in currentRoom();
      },
    }
  );

  /** Room-scoped HMAC/AES key material. */
  const keys = new Proxy(
    {},
    {
      get(_target, prop) {
        const room = currentRoom();
        return room.keys[prop];
      },
    }
  );

  /** @type {Map<string, import('socket.io').Socket>} */
  const peerSockets = new Map();

  /**
   * Virtual PCs run as child peer processes on this machine. Only requests
   * that originate on the host itself may drive this manager.
   */
  const virtualNodes = new VirtualNodeManager({
    trackerUrl: `http://127.0.0.1:${port}`,
    pin: roomPin,
    sandboxRoot: virtualSandboxRoot,
    logsDir: resolvePath(path.join(config.virtualLab.root || './virtual-lab', 'logs')),
    maxNodes: maxVirtualNodes,
    log: (level, message) => log(level, message),
  });
  let saveTimer = null;

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      store.save();
    }, 400);
  }

  function log(level, message, meta = {}) {
    const entry = { at: Date.now(), level, message, ...meta };
    state.logs.push(entry);
    if (state.logs.length > 300) state.logs.splice(0, state.logs.length - 300);
    if (!options.quiet) {
      const stamp = new Date(entry.at).toISOString().slice(11, 23);
      // eslint-disable-next-line no-console
      console.log(`[tracker ${stamp}] ${level.toUpperCase()} ${message}`);
    }
    return entry;
  }

  /**
   * Security-relevant events kept separately from the noisy transfer log, so
   * "who was allowed to send what, and who was refused" is answerable later.
   */
  function audit(type, message, meta = {}) {
    if (!Array.isArray(state.audit)) state.audit = [];
    const entry = { at: Date.now(), type, message, ...meta };
    state.audit.push(entry);
    if (state.audit.length > 200) state.audit.splice(0, state.audit.length - 200);
    return entry;
  }

  /* ---------------- room-code brute-force guard ---------------- */

  const PIN_GUARD = { windowMs: 60000, max: 10, blockMs: 30000 };
  /** @type {Map<string, {first:number,count:number,blockedUntil:number}>} */
  const authFailures = new Map();

  function clientIp(req) {
    return normalizeIp(req.socket && req.socket.remoteAddress) || 'unknown';
  }

  function noteAuthFailure(req) {
    const key = clientIp(req);
    const now = Date.now();
    let entry = authFailures.get(key);
    if (!entry || now - entry.first > PIN_GUARD.windowMs) {
      entry = { first: now, count: 0, blockedUntil: 0 };
    }
    entry.count += 1;
    if (entry.count >= PIN_GUARD.max) {
      entry.blockedUntil = now + PIN_GUARD.blockMs;
      entry.count = 0;
      entry.first = now;
      audit('auth.lockout', `Too many wrong room codes from ${key}; blocked for ${PIN_GUARD.blockMs} ms`, {
        ip: key,
      });
      log('warn', `Too many wrong room codes from ${key} - temporarily blocked`);
    }
    authFailures.set(key, entry);
  }

  function noteAuthSuccess(req) {
    authFailures.delete(clientIp(req));
  }

  /** 429 while an address is locked out, so a 6-digit code cannot be brute forced. */
  function authRateLimit(req, res, next) {
    const entry = authFailures.get(clientIp(req));
    const now = Date.now();
    if (entry && entry.blockedUntil > now) {
      const retryAfterMs = entry.blockedUntil - now;
      res.set('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      return res.status(429).json({
        error: 'Too many wrong room codes from this address - try again shortly',
        retryAfterMs,
      });
    }
    return next();
  }

  /* ---------------- derived snapshots ---------------- */

  function fileSummaries() {
    return Object.values(state.files)
      .map((file) => {
        const seeders = [];
        let holders = 0;
        for (const peer of Object.values(state.peers)) {
          if (peer.status === 'offline') continue;
          const bits = peer.files ? peer.files[file.fileId] : null;
          if (!bits || !bits.length) continue;
          holders += 1;
          if (bits.length === file.chunkCount) seeders.push(peer.id);
        }
        const version = Number(file.version) || versions.versionOf(file.name, 1);
        return {
          fileId: file.fileId,
          name: file.name,
          size: file.size,
          fileHash: file.fileHash,
          chunker: file.chunker,
          chunkCount: file.chunkCount,
          ownerPeerId: file.ownerPeerId,
          createdAt: file.createdAt,
          seeders,
          holders,
          // Version lineage (a re-uploaded document is a new version).
          baseName: file.baseName || versions.baseNameOf(file.name),
          groupKey: file.groupKey || file.baseName || versions.baseNameOf(file.name),
          version,
          parentFileId: file.parentFileId || null,
          parentName: file.parentName || null,
          parentVersion: file.parentVersion || null,
          matchKind: file.matchKind || null,
          identical: Boolean(file.identical),
          comparable: file.comparable !== false,
          reuseBasis: file.reuseBasis || null,
          renamedFrom: file.renamedFrom || null,
          previousNames: Array.isArray(file.previousNames) ? file.previousNames : [],
          revisions: Array.isArray(file.revisions) ? file.revisions : [],
          totalChunks: Number(file.totalChunks) || Number(file.chunkCount) || 0,
          reusedChunks: Number(file.reusedChunks) || 0,
          reusedBytes: Number(file.reusedBytes) || 0,
          savedBytes: Number(file.savedBytes) || 0,
          savedPercent: Number(file.savedPercent) || 0,
          // The three numbers behind the %: unchanged, new, removed.
          unchangedBytes: Number(file.reusedBytes) || 0,
          addedBytes: Number(file.addedBytes) || 0,
          removedBytes: Number(file.removedBytes) || 0,
          addedChunks: Number(file.addedChunks) || 0,
          removedChunks: Number(file.removedChunks) || 0,
          previousSize: Number(file.previousSize) || 0,
          changedPercent: Number(file.changedPercent) || 0,
          superseded: Boolean(file.superseded),
          latest: !file.superseded,
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * How many of `file`'s chunk HASHES a peer already holds, counting chunks
   * learned through a different manifest (Dataset_v2 shares ~98% of
   * Dataset_v1's chunks). Used by the chaos audit to pick a real leecher.
   */
  function heldCountForFile(peer, file) {
    const target = new Set(file.chunks.map((chunk) => chunk.hash));
    const seen = new Set();
    let held = 0;
    for (const [fileId, bits] of Object.entries(peer.files || {})) {
      const manifest = state.files[fileId];
      if (!manifest) continue;
      for (const index of bits || []) {
        const chunk = manifest.chunks[index];
        if (!chunk || seen.has(chunk.hash)) continue;
        seen.add(chunk.hash);
        if (target.has(chunk.hash)) held += 1;
      }
    }
    return held;
  }

  function peerScore(peer) {
    const score = computeSScore(peer);
    const health = assessHealth(score, peer);
    return { sScore: score, health };
  }

  function snapshotPeers() {
    const now = Date.now();
    return Object.values(state.peers)
      .map((peer) => {
        const { sScore, health } = peerScore(peer);
        return {
          id: peer.id,
          name: peer.name,
          address: peer.address,
          port: peer.port,
          mode: peer.mode,
          isVirtual: Boolean(peer.isVirtual),
          relayOnly: Boolean(peer.relayOnly),
          approvalPolicy: peer.approvalPolicy || 'auto',
          trustedSenders: Array.isArray(peer.trustedSenders) ? peer.trustedSenders : [],
          status: peer.status,
          lastSeen: peer.lastSeen,
          online: now - (peer.lastSeen || 0) < TIMING.OFFLINE_AFTER_MS,
          vitals: peer.vitals || null,
          sim: peer.sim || null,
          rttMs: peer.rttMs === null || peer.rttMs === undefined ? null : Math.round(peer.rttMs * 10) / 10,
          totals: peer.totals || { uploadedBytes: 0, downloadedBytes: 0 },
          files: peer.files || {},
          library: peer.library || [],
          sScore,
          health,
          chunksHeld: Object.values(peer.files || {}).reduce((sum, list) => sum + (list ? list.length : 0), 0),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function compactPeers() {
    return snapshotPeers().map((peer) => ({
      id: peer.id,
      name: peer.name,
      address: peer.address,
      port: peer.port,
      status: peer.status,
      isVirtual: peer.isVirtual,
      vitals: peer.vitals,
      sim: peer.sim,
      rttMs: peer.rttMs,
      files: peer.files,
    }));
  }

  function jobsList() {
    return Object.values(state.jobs)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, 40);
  }

  /** Pending + recently decided transfer requests, newest first. */
  function listRequests() {
    return Object.values(state.requests || {})
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 20);
  }

  function snapshot() {
    const room = currentRoom();
    const peers = snapshotPeers();
    const now = Date.now();
    const recentPackets = state.packets.filter((p) => now - p.at < 12000);
    const online = peers.filter((p) => p.status === 'online');
    return {
      proto: PROTO_VERSION,
      mode,
      now,
      roomPin: room.pin,
      roomFormatted: security.formatPin(room.pin),
      roomCreatedAt: room.createdAt,
      roomsHosted: rooms.size,
      addresses: lanAddresses,
      port,
      startedAt,
      uptimeMs: now - startedAt,
      requirePin: true,
      supervisor: {
        available: true,
        mode: supervisorUrl ? 'supervisor' : 'embedded',
        url: supervisorUrl,
        max: virtualNodes.maxNodes,
      },
      virtualNodes: virtualNodes.list(),
      versions: versions.groupVersions(Object.values(state.files)),
      requests: listRequests(),
      audit: (state.audit || []).slice(-40),
      counts: {
        peers: peers.length,
        online: online.length,
        files: Object.keys(state.files).length,
        activeJobs: jobsList().filter((j) => j.status === 'running' || j.status === 'queued').length,
        chunksServed: Object.values(state.peers).reduce(
          (sum, p) => sum + ((p.totals && p.totals.chunksServed) || 0),
          0
        ),
        uploadedBytes: Object.values(state.peers).reduce(
          (sum, p) => sum + ((p.totals && p.totals.uploadedBytes) || 0),
          0
        ),
        downloadedBytes: Object.values(state.peers).reduce(
          (sum, p) => sum + ((p.totals && p.totals.downloadedBytes) || 0),
          0
        ),
        relayBytes: state.counters.relayBytes || 0,
        rejected: state.counters.rejected || 0,
      },
      peers,
      files: fileSummaries(),
      jobs: jobsList(),
      packets: recentPackets,
      logs: state.logs.slice(-120),
      benchmarks: state.benchmarks,
      sector: { trafficSplit: null },
    };
  }

  /* ---------------- peer helpers ---------------- */

  function peerToken(peerId) {
    return security.deriveToken(keys.macKey, 'peer', peerId);
  }

  function authenticatePeer(peerId, token) {
    const peer = state.peers[peerId];
    if (!peer || !peer.token) return null;
    if (!security.constantTimeEqual(String(token || ''), peer.token)) return null;
    return peer;
  }

  /**
   * Control reaches the peer over its relay socket when possible (the only
   * path that works for NAT/tunnel peers), and over HTTP otherwise.
   */
  async function controlPeer(peer, body) {
    const timeoutMs = body && body.action === 'seed' ? 180000 : 20000;
    const socket = peerSockets.get(`${currentRoom().pin}:${peer.id}`);
    if (socket && socket.connected) {
      const reply = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, error: 'peer control timed out over the relay socket' }), timeoutMs);
        try {
          socket.emit('peer:control', { body }, (response) => {
            clearTimeout(timer);
            resolve(response || { ok: false, error: 'peer returned an empty control reply' });
          });
        } catch (err) {
          clearTimeout(timer);
          resolve({ ok: false, error: err.message });
        }
      });
      if (reply.ok) return reply.result;
      throw new Error(reply.error || 'peer control failed');
    }
    const token = security.deriveToken(keys.macKey, 'control', peer.id);
    return requestJson(`http://${peer.address}:${peer.port}/api/control`, {
      method: 'POST',
      body,
      headers: { 'x-swarm-token': token },
      timeoutMs,
    });
  }

  /** socket.io emit with an ack, bounded by a timeout. */
  function emitAck(socket, event, payload, timeoutMs = 30000) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, error: `${event} timed out` }), timeoutMs);
      try {
        socket.emit(event, payload, (reply) => {
          clearTimeout(timer);
          resolve(reply || { ok: false, error: 'empty reply' });
        });
      } catch (err) {
        clearTimeout(timer);
        resolve({ ok: false, error: err.message });
      }
    });
  }

  /**
   * Drag & drop for a LAN peer: stream the body straight to its HTTP endpoint.
   *
   * node:http is used instead of fetch on purpose: undici applies a 5-minute
   * body timeout, which turned every multi-GB upload over Wi-Fi into an
   * "HTTP error" half way through. This proxy has no body timeout, forwards
   * the browser's Content-Length so the peer can frame the write exactly,
   * and keeps backpressure end to end.
   */
  function uploadViaHttp(peer, name, share, req) {
    const token = security.deriveToken(keys.macKey, 'control', peer.id);
    const target = new URL(
      `http://${peer.address}:${peer.port}/api/library/upload?name=${encodeURIComponent(name)}&share=${share}`
    );
    return new Promise((resolve, reject) => {
      let settled = false;
      let responded = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };

      const headers = {
        'x-swarm-token': token,
        'content-type': 'application/octet-stream',
      };
      if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];

      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port || 80,
          path: `${target.pathname}${target.search}`,
          method: 'POST',
          headers,
        },
        (response) => {
          responded = true;
          const parts = [];
          response.on('data', (chunk) => parts.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            let data = null;
            try {
              data = text ? JSON.parse(text) : null;
            } catch (err) {
              data = null;
            }
            if (response.statusCode >= 200 && response.statusCode < 300 && (!data || data.ok !== false)) {
              done(resolve, { via: 'http', ...(data || {}) });
            } else {
              done(
                reject,
                new Error((data && data.error) || `peer upload failed (HTTP ${response.statusCode})`)
              );
            }
          });
          response.on('error', (err) => done(reject, err));
        }
      );

      upstream.setTimeout(0);
      upstream.on('error', (err) => done(reject, new Error(`peer upload failed: ${err.message}`)));
      upstream.on('close', () => {
        if (!settled && !responded) done(reject, new Error('peer closed the upload connection'));
      });
      req.on('aborted', () => {
        upstream.destroy();
        done(reject, new Error('upload aborted by the browser'));
      });
      req.on('error', (err) => {
        upstream.destroy();
        done(reject, err);
      });
      req.pipe(upstream);
    });
  }

  /** Drag & drop for a NAT/tunnel peer: slice the body over the relay socket. */
  async function uploadViaRelay(peer, name, share, req) {
    const socket = peerSockets.get(`${currentRoom().pin}:${peer.id}`);
    if (!socket || !socket.connected) throw new Error('peer relay socket is not connected');
    const uploadId = `${peer.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const sliceBytes = 512 * 1024;
    let bytes = 0;
    let pending = [];
    let pendingBytes = 0;
    const flush = async () => {
      const data = Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      const reply = await emitAck(socket, 'peer:upload', { uploadId, name, data }, 120000);
      if (!reply.ok) throw new Error(reply.error || 'upload slice refused');
    };
    for await (const part of req) {
      const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
      bytes += buf.length;
      pending.push(buf);
      pendingBytes += buf.length;
      if (pendingBytes >= sliceBytes) await flush();
    }
    if (pendingBytes) await flush();
    // The peer chunks and announces the file inside this ack. For a large
    // file that is minutes of work, so the default 30 s ack timeout would
    // report a failure for an upload that actually succeeded.
    const reply = await emitAck(socket, 'peer:upload', { uploadId, name, eof: true, share }, 30 * 60 * 1000);
    if (!reply.ok) throw new Error(reply.error || 'upload finish refused');
    return { via: 'relay', bytes, ...(reply.result || {}) };
  }

  /** Half-round-trip latency of a relay socket ping (clock-skew free). */
  function socketRtt(socket) {
    const started = process.hrtime.bigint();
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 2500);
      try {
        socket.timeout(2500).emit('peer:ping', {}, (err) => {
          clearTimeout(timer);
          if (err) return resolve(null);
          return resolve(Number(process.hrtime.bigint() - started) / 1e6 / 2);
        });
      } catch (err) {
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  function simulatePatch(peer, patch) {
    const sim = { ...(peer.sim || {}) };
    const numeric = ['batteryPercent', 'latencyMs', 'bandwidthKBps', 'corruptPercent'];
    for (const key of numeric) {
      if (patch[key] !== undefined) {
        const value = Number(patch[key]);
        if (Number.isFinite(value)) sim[key] = value;
      }
    }
    if (patch.powerProfile === 'ac' || patch.powerProfile === 'battery') sim.powerProfile = patch.powerProfile;
    if (patch.killed !== undefined) sim.killed = Boolean(patch.killed);
    if (sim.batteryPercent < 0) sim.batteryPercent = 0;
    if (sim.batteryPercent > 100) sim.batteryPercent = 100;
    if (sim.latencyMs < 0) sim.latencyMs = 0;
    if (sim.corruptPercent < 0) sim.corruptPercent = 0;
    if (sim.corruptPercent > 100) sim.corruptPercent = 100;
    if (sim.bandwidthKBps < 32) sim.bandwidthKBps = 32;
    peer.sim = sim;
    if (sim.killed) peer.status = 'killed';
    else if (peer.status === 'killed') peer.status = 'online';
    return sim;
  }

  /* ---------------- jobs ---------------- */

  function createJob(file, leecher, approval) {
    const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const job = {
      id,
      fileId: file.fileId,
      fileName: file.name,
      leecherId: leecher.id,
      leecherName: leecher.name,
      approval: approval || null,
      status: 'queued',
      chunksTotal: file.chunkCount,
      chunksDone: 0,
      bytesTotal: file.size,
      bytesDone: 0,
      dedupBytes: 0,
      via: { direct: 0, relay: 0 },
      corruptDetected: 0,
      servedBy: {},
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
      sha256Ok: null,
      durationMs: null,
      phase: 'queued',
    };
    state.jobs[id] = job;
    state.counters.jobsStarted = (state.counters.jobsStarted || 0) + 1;
    return job;
  }

  /**
   * Sends one job to one receiver. `approval` travels with the dispatch so the
   * receiving peer can prove the transfer was authorised (it refuses a
   * dispatch that carries none while its policy is "ask").
   */
  function dispatchJob(file, peer, approval) {
    const job = createJob(file, peer, approval);
    const socket = peerSockets.get(`${currentRoom().pin}:${peer.id}`);
    if (!socket || !socket.connected) {
      job.status = 'failed';
      job.error = 'peer is not connected to the tracker socket';
      job.finishedAt = Date.now();
      log('warn', `Cannot dispatch ${file.name} to ${peer.name}: socket offline`);
      return job;
    }
    job.status = 'running';
    job.phase = 'dispatched';
    socket.emit('job:start', {
      jobId: job.id,
      manifest: file,
      peers: compactPeers(),
      approval: approval || null,
    });
    log('info', `Dispatched ${file.name} -> ${peer.name}`, { jobId: job.id, fileId: file.fileId });
    return job;
  }

  function resolveTargets(file, leecherIds) {
    const online = Object.values(state.peers).filter((p) => p.status === 'online');
    if (Array.isArray(leecherIds) && leecherIds.length) {
      return leecherIds.map((id) => state.peers[id]).filter((p) => p && p.status === 'online');
    }
    return online.filter((p) => {
      const bits = p.files ? p.files[file.fileId] : null;
      return !bits || bits.length < file.chunkCount;
    });
  }

  /** Byte total this peer already holds, even via another manifest. */
  function heldBytesFor(peer, file) {
    const target = new Set(file.chunks.map((chunk) => chunk.hash));
    const seen = new Set();
    let bytes = 0;
    for (const [fileId, bits] of Object.entries(peer.files || {})) {
      const manifest = state.files[fileId];
      if (!manifest) continue;
      for (const index of bits || []) {
        const chunk = manifest.chunks[index];
        if (!chunk || seen.has(chunk.hash)) continue;
        seen.add(chunk.hash);
        if (target.has(chunk.hash)) bytes += Number(chunk.len) || 0;
      }
    }
    return bytes;
  }

  /**
   * The receiver owns this decision. `auto` accepts everything (the default,
   * so benchmarks and the lab run unattended); `ask` holds every transfer
   * until the receiver allows it — once, for that sender, or for the room.
   */
  function approvalRequired(peer, file) {
    if (!peer) return true;
    if ((peer.approvalPolicy || 'auto') !== 'ask') return false;
    const trusted = Array.isArray(peer.trustedSenders) ? peer.trustedSenders : [];
    return !(file && file.ownerPeerId && trusted.includes(file.ownerPeerId));
  }

  /** Unattended dispatch: only peers whose policy already accepts it. */
  function startJobs(fileId, leecherIds) {
    const file = state.files[fileId];
    if (!file) {
      const err = new Error('Unknown fileId');
      err.statusCode = 404;
      throw err;
    }
    const targets = resolveTargets(file, leecherIds);
    if (!targets.length) {
      const err = new Error('No online leecher needs this file');
      err.statusCode = 409;
      throw err;
    }
    const jobs = targets.map((peer) =>
      dispatchJob(file, peer, { mode: 'policy', at: Date.now(), auto: !approvalRequired(peer, file) })
    );
    scheduleSave();
    return jobs;
  }

  /**
   * Dashboard "Send": peers that ask for consent get a request instead of a
   * job, and nothing moves until that request is allowed.
   */
  function requestTransfers(fileId, leecherIds) {
    const file = state.files[fileId];
    if (!file) {
      const err = new Error('Unknown fileId');
      err.statusCode = 404;
      throw err;
    }
    const targets = resolveTargets(file, leecherIds);
    if (!targets.length) {
      const err = new Error('No online leecher needs this file');
      err.statusCode = 409;
      throw err;
    }

    const jobs = [];
    const requests = [];
    for (const peer of targets) {
      if (!approvalRequired(peer, file)) {
        jobs.push(dispatchJob(file, peer, { mode: 'policy', at: Date.now(), auto: true }));
        continue;
      }
      const now = Date.now();
      const held = heldBytesFor(peer, file);
      const request = {
        id: `req-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        fileId: file.fileId,
        fileName: file.name,
        fileSize: Number(file.size) || 0,
        chunkCount: Number(file.chunkCount) || 0,
        version: Number(file.version) || 1,
        parentName: file.parentName || null,
        identical: Boolean(file.identical),
        fromPeerId: file.ownerPeerId || null,
        fromPeerName:
          (state.peers[file.ownerPeerId] && state.peers[file.ownerPeerId].name) ||
          file.ownerPeerId ||
          'the room',
        toPeerId: peer.id,
        toPeerName: peer.name,
        // What the receiver would actually download, and what it can keep.
        newBytes: Math.max(0, (Number(file.size) || 0) - held),
        heldBytes: held,
        totalBytes: Number(file.size) || 0,
        status: 'pending',
        createdAt: now,
        expiresAt: now + TIMING.APPROVAL_TTL_MS,
        decidedAt: null,
        decision: null,
      };
      state.requests[request.id] = request;
      const socket = peerSockets.get(`${currentRoom().pin}:${peer.id}`);
      if (socket && socket.connected) socket.emit('transfer:request', request);
      else controlPeer(peer, { action: 'consent-request', request }).catch(() => {});
      audit('transfer.requested', `${peer.name} must allow ${file.name} from ${request.fromPeerName}`, {
        requestId: request.id,
        peerId: peer.id,
        fileId: file.fileId,
      });
      log(
        'info',
        `Waiting for ${peer.name} to allow ${file.name} (${Math.max(0, request.newBytes)} B to transfer)`
      );
      requests.push(request);
    }

    // Keep the request book small: drop the oldest decided entries.
    const all = Object.values(state.requests);
    if (all.length > 50) {
      all
        .filter((entry) => entry.status !== 'pending')
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, all.length - 50)
        .forEach((entry) => delete state.requests[entry.id]);
    }

    scheduleSave();
    return { jobs, requests };
  }

  /* ---------------- express app ---------------- */

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    // Cheap, non-invasive hardening: never sniff a chunk body as HTML, never
    // leak the room URL onward, never let another site frame the dashboard.
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'SAMEORIGIN');
    next();
  });
  app.use(express.json({ limit: '32mb' }));

  const server = http.createServer(app);
  // Uploads are streamed (browser -> tracker -> peer). No 5-minute cutoff.
  server.requestTimeout = 0;
  server.headersTimeout = 120000;
  server.keepAliveTimeout = 65000;
  const io = new SocketServer(server, {
    maxHttpBufferSize: 32 * 1024 * 1024,
    pingInterval: 5000,
    pingTimeout: 10000,
  });

  function pinFromRequest(req) {
    return (
      (req.get && req.get('x-room-pin')) ||
      (req.query && req.query.pin) ||
      (req.body && req.body.pin) ||
      ''
    );
  }

  function resolveRoom(req) {
    return roomOf(pinFromRequest(req)) || roomByPeer((req.body && req.body.peerId) || '');
  }

  function requirePin(req, res, next) {
    const blocked = authFailures.get(clientIp(req));
    if (blocked && blocked.blockedUntil > Date.now()) {
      const retryAfterMs = blocked.blockedUntil - Date.now();
      res.set('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      return res.status(429).json({
        error: 'Too many wrong room codes from this address - try again shortly',
        retryAfterMs,
      });
    }
    const pin = pinFromRequest(req);
    if (!security.isValidPin(pin)) {
      noteAuthFailure(req);
      const fallback = rooms.get(roomPin);
      withRoom(fallback, () => {
        fallback.counters.rejected = (fallback.counters.rejected || 0) + 1;
        log('warn', `Rejected ${req.method} ${req.path} (bad room code)`, { ip: normalizeIp(req.socket.remoteAddress) });
      });
      return res.status(401).json({ error: 'Invalid Room PIN', roomMissing: true, reason: 'format' });
    }
    const room = roomOf(pin);
    if (!room) {
      // Unknown room codes are still intruder attempts: count them on the
      // default room so the dashboard/session metrics stay meaningful.
      noteAuthFailure(req);
      const fallback = rooms.get(roomPin);
      withRoom(fallback, () => {
        fallback.counters.rejected = (fallback.counters.rejected || 0) + 1;
        audit('auth.denied', `Wrong room code ${security.formatPin(pin)}`, { ip: clientIp(req), path: req.path });
        log('warn', `Rejected ${req.method} ${req.path} (unknown room ${security.formatPin(pin)})`, {
          ip: normalizeIp(req.socket.remoteAddress),
        });
      });
      return res
        .status(401)
        .json({ error: 'Invalid Room PIN', roomMissing: true, reason: 'unknown-room', room: pin });
    }
    noteAuthSuccess(req);
    req.room = room;
    return withRoom(room, next);
  }

  /**
   * Host-only controls. A virtual PC is a process on the machine running the
   * tracker, so only that machine may add or remove one — a friend joining
   * over Wi-Fi or a tunnel with the room code must never get that power.
   */
  function isHostRequest(req) {
    const ip = normalizeIp(req.socket && req.socket.remoteAddress);
    if (!ip) return false;
    const localSocket = ip === '127.0.0.1' || ip === '::1' || lanAddresses.includes(ip);
    if (!localSocket) return false;

    // A tunnel (cloudflared / ngrok) reaches the tracker from 127.0.0.1 as
    // well, so the socket alone cannot tell the host from a friend using the
    // public URL. The browser's Host header can: the host uses 127.0.0.1,
    // localhost or this PC's own LAN address, while tunnel visitors carry the
    // public hostname.
    const header = String(req.headers.host || '').toLowerCase();
    if (!header) return false;
    const hostname = header.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
    return lanAddresses.includes(hostname);
  }

  function requireHost(req, res, next) {
    if (isHostRequest(req)) return next();
    return res.status(403).json({
      error: 'Only the host machine (the one running the tracker) can manage virtual PCs',
    });
  }

  const asyncRoute = (fn) => (req, res, next) => {
    const room = req.room || resolveRoom(req);
    if (!room) {
      const fallback = rooms.get(roomPin);
      withRoom(fallback, () => {
        fallback.counters.rejected = (fallback.counters.rejected || 0) + 1;
        log('warn', `Rejected ${req.method} ${req.path} (no matching room)`, {
          ip: normalizeIp(req.socket.remoteAddress),
        });
      });
      return res.status(401).json({ error: 'Invalid Room PIN', roomMissing: true, reason: 'unknown-room' });
    }
    req.room = room;
    return withRoom(room, () => Promise.resolve(fn(req, res, next)).catch(next));
  };

  /* -- public -- */

  app.get('/health', (req, res) => {
    res.json({
      ok: true,
      service: DISCOVERY.HEALTH_SERVICE_ID,
      proto: PROTO_VERSION,
      mode,
      peers: [...rooms.values()].reduce((sum, room) => sum + Object.keys(room.peers).length, 0),
      rooms: rooms.size,
      uptimeMs: Date.now() - startedAt,
    });
  });

  app.get('/api/session', (req, res) => {
    res.json({
      proto: PROTO_VERSION,
      mode,
      requirePin: true,
      startedAt,
      peers: [...rooms.values()].reduce((sum, room) => sum + Object.keys(room.peers).length, 0),
      rooms: rooms.size,
      virtualLab: mode === 'virtual',
    });
  });

  /* -- rooms: a 6-digit code is the room (and its credential) -- */

  app.post('/api/rooms', (req, res) => {
    const body = req.body || {};
    const requested = security.normalizePin(body.pin || '');
    if (requested && !security.isValidPin(requested)) {
      return res.status(400).json({ error: 'Room code must be exactly 6 digits' });
    }
    if (requested && roomOf(requested)) {
      return res.status(409).json({ error: `Room ${security.formatPin(requested)} already exists on this server` });
    }
    if (rooms.size >= ROOM_LIMIT) {
      const now = Date.now();
      for (const room of [...rooms.values()]) {
        if (rooms.size < ROOM_LIMIT) break;
        if (room.pin !== roomPin && Object.keys(room.peers).length === 0 && now - room.createdAt > 60 * 60 * 1000) {
          dropRoom(room.pin);
        }
      }
      if (rooms.size >= ROOM_LIMIT) {
        return res.status(429).json({ error: `This server already hosts ${ROOM_LIMIT} rooms` });
      }
    }
    let pin = requested;
    if (!pin) {
      for (let i = 0; i < 60; i += 1) {
        const candidate = security.generateRoomPin();
        if (!roomOf(candidate)) {
          pin = candidate;
          break;
        }
      }
    }
    if (!pin) return res.status(503).json({ error: 'Could not allocate a free room code' });
    const room = newRoom(pin);
    withRoom(room, () => log('info', `Room created: ${security.formatPin(pin)}`));
    scheduleSave();
    return res.json({ ok: true, ...roomInfo(room) });
  });

  app.get('/api/rooms/:pin', (req, res) => {
    const pin = security.normalizePin(req.params.pin);
    if (!security.isValidPin(pin)) {
      return res.status(400).json({ ok: false, exists: false, error: 'Room code must be exactly 6 digits' });
    }
    const room = roomOf(pin);
    if (!room) return res.status(404).json({ ok: false, exists: false });
    return res.json({ ok: true, exists: true, ...roomInfo(room) });
  });

  /* -- peer registration & heartbeat -- */

  app.post(
    '/api/register',
    authRateLimit,
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const room = roomOf(body.pin);
      if (!room) {
        noteAuthFailure(req);
        withRoom(rooms.get(roomPin), () => {
          const fallback = rooms.get(roomPin);
          fallback.counters.rejected = (fallback.counters.rejected || 0) + 1;
          audit('auth.denied', 'Peer registration with a wrong room code', {
            ip: clientIp(req),
          });
        });
        log('warn', 'Rejected peer registration: unknown room code', { ip: normalizeIp(req.socket.remoteAddress) });
        return res.status(401).json({ error: 'Invalid Room PIN', roomMissing: true });
      }
      noteAuthSuccess(req);

      const peerId = security.sanitizeFileName(String(body.peerId || ''), '').replace(/[^a-zA-Z0-9._-]/g, '') ||
        `peer-${Math.random().toString(36).slice(2, 8)}`;
      const remote = normalizeIp(req.socket.remoteAddress);
      const address = remote && remote !== '127.0.0.1' ? remote : normalizeIp(body.address) || '127.0.0.1';

      const existing = state.peers[peerId];
      const peer = {
        id: peerId,
        name: security.sanitizeFileName(String(body.name || peerId), peerId),
        // The receiver's own consent policy, owned by the peer that set it.
        approvalPolicy:
          body.approvalPolicy === 'ask' ? 'ask' : (existing && existing.approvalPolicy) || 'auto',
        trustedSenders: existing && Array.isArray(existing.trustedSenders) ? existing.trustedSenders : [],
        address,
        port: Number(body.port) || PORTS.PEER_BASE,
        mode: body.mode || mode,
        isVirtual: Boolean(body.isVirtual),
        relayOnly: Boolean(body.relayOnly),
        status: 'online',
        token: peerToken(peerId),
        registeredAt: existing ? existing.registeredAt : Date.now(),
        lastSeen: Date.now(),
        rttMs: null,
        vitals: body.vitals || null,
        sim: body.sim || null,
        totals: { uploadedBytes: 0, downloadedBytes: 0, chunksServed: 0, chunksFetched: 0 },
        files: {},
        library: [],
      };
      if (existing && existing.totals) peer.totals = existing.totals;
      state.peers[peerId] = peer;
      state.counters.registered = (state.counters.registered || 0) + 1;

      security.deriveSessionKeys(room.pin, room.swarmSalt);
      audit('peer.registered', `${peer.name} joined from ${address}:${peer.port}`, { peerId, room: room.pin });
      log('info', `Peer registered: ${peer.name} (${address}:${peer.port}) ${peer.isVirtual ? '[virtual]' : ''}`, {
        peerId,
        room: room.pin,
      });
      scheduleSave();

      return res.json({
        ok: true,
        peerId,
        name: peer.name,
        token: peer.token,
        swarmSalt: state.swarmSalt,
        proto: PROTO_VERSION,
        mode,
        room: room.pin,
        pinFormatted: security.formatPin(room.pin),
        peers: compactPeers(),
        files: fileSummaries(),
      });
    })
  );

  app.post(
    '/api/heartbeat',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const peer = authenticatePeer(body.peerId, body.token);
      if (!peer) {
        state.counters.rejected = (state.counters.rejected || 0) + 1;
        return res.status(401).json({ error: 'Invalid peer token' });
      }
      peer.lastSeen = Date.now();
      // The peer owns the truth about its simulated kill switch.
      if (body.sim && body.sim.killed) peer.status = 'killed';
      else peer.status = 'online';
      if (body.vitals) peer.vitals = body.vitals;
      if (body.sim) peer.sim = body.sim;
      if (body.totals) peer.totals = body.totals;
      if (body.files && typeof body.files === 'object') peer.files = body.files;
      if (Array.isArray(body.library)) peer.library = body.library;
      if (body.port && Number(body.port) !== peer.port) peer.port = Number(body.port);
      if (body.relayOnly !== undefined) peer.relayOnly = Boolean(body.relayOnly);
      return res.json({ ok: true, now: Date.now(), files: fileSummaries() });
    })
  );

  app.post(
    '/api/announce',
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      const peer = authenticatePeer(body.peerId, body.token);
      if (!peer) {
        state.counters.rejected = (state.counters.rejected || 0) + 1;
        return res.status(401).json({ error: 'Invalid peer token' });
      }
      const manifest = body.manifest;
      if (!manifest || !manifest.fileId) return res.status(400).json({ error: 'manifest required' });

      const core = {
        fileId: manifest.fileId,
        name: manifest.name,
        size: manifest.size,
        fileHash: manifest.fileHash,
        chunker: manifest.chunker,
        chunkCount: manifest.chunkCount,
        chunks: manifest.chunks,
      };
      if (!security.verifySignature(keys.macKey, core, manifest.signature)) {
        log('warn', `Manifest signature rejected from ${peer.name}`, { peerId: peer.id });
        return res.status(400).json({ error: 'Manifest signature invalid' });
      }
      const check = validateManifest(core);
      if (!check.ok) {
        return res.status(400).json({ error: `Invalid manifest: ${check.reason}` });
      }

      const known = state.files[manifest.fileId];
      if (known) {
        // fileId is content addressed: these exact bytes are already in the
        // room. Re-sharing them is not a new version, and recomputing lineage
        // here would let an older revision "become" v2 of a newer one. Keep
        // the recorded lineage and creation time; a different name is a
        // rename of the same file, recorded so the panel can say so.
        const record = {
          ...known,
          ...core,
          signature: manifest.signature,
          ownerPeerId: known.ownerPeerId,
          createdAt: known.createdAt,
        };
        const rename = versions.describeRename(record, known, Date.now(), Object.values(state.files));
        if (rename) Object.assign(record, rename);
        state.files[manifest.fileId] = record;
        versions.markSuperseded(Object.values(state.files), record.groupKey || record.baseName);
        log(
          'info',
          rename
            ? `File renamed in the room: ${known.name} → ${record.name} (same bytes, nothing to re-send)`
            : `File re-announced: ${record.name} (same bytes, already in the room)`,
          { peerId: peer.id, fileId: record.fileId }
        );
        scheduleSave();
        return res.json({
          ok: true,
          fileId: record.fileId,
          chunkCount: record.chunkCount,
          renamed: Boolean(rename),
          version: record.version,
          addedBytes: Number(record.addedBytes) || 0,
        });
      }

      const record = {
        ...core,
        signature: manifest.signature,
        ownerPeerId: peer.id,
        createdAt: Date.now(),
      };
      // Version lineage: is this a newer revision of a file the room already
      // has, and how many bytes can receivers keep instead of downloading?
      Object.assign(record, versions.describeVersion(record, Object.values(state.files)));
      state.files[manifest.fileId] = record;
      versions.markSuperseded(Object.values(state.files), record.groupKey || record.baseName);
      log('info', `File announced: ${record.name} (${record.chunkCount} chunks, ${(record.size / 1048576).toFixed(2)} MB) by ${peer.name}`, {
        peerId: peer.id,
        fileId: record.fileId,
      });
      scheduleSave();
      return res.json({ ok: true, fileId: record.fileId, chunkCount: record.chunkCount });
    })
  );

  /* -- dashboard API -- */

  /**
   * Browser drag & drop lands here: the tracker decides HTTP vs relay and the
   * target peer writes the file into its library, then shares it.
   */
  app.post(
    '/api/peers/:id/upload',
    requirePin,
    asyncRoute(async (req, res) => {
      const peer = state.peers[req.params.id];
      if (!peer) return res.status(404).json({ error: 'Unknown peer' });
      const name = String(req.query.name || '').trim();
      if (!name) return res.status(400).json({ error: 'name query parameter required' });
      const share = String(req.query.share || 'true') !== 'false';
      const started = Date.now();
      try {
        let result;
        const reachable =
          !peer.relayOnly && (await pingRtt(`http://${peer.address}:${peer.port}/health`, 700)) !== null;
        if (reachable) {
          result = await uploadViaHttp(peer, name, share, req);
        } else {
          result = await uploadViaRelay(peer, name, share, req);
        }
        log(
          'info',
          `Dropped ${result.name || name} onto ${peer.name} via ${result.via} (${((result.size || 0) / 1048576).toFixed(2)} MB)`,
          { peerId: peer.id }
        );
        return res.json({ ok: true, peerId: peer.id, ms: Date.now() - started, ...result });
      } catch (err) {
        return res.status(err.statusCode || 500).json({ error: err.message });
      }
    })
  );

  app.get('/api/state', requirePin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ...snapshot(), hostControls: isHostRequest(req) });
  });

  app.get('/api/files', requirePin, (req, res) => {
    res.json({ files: fileSummaries() });
  });

  app.get('/api/manifest/:fileId', requirePin, (req, res) => {
    const file = state.files[req.params.fileId];
    if (!file) return res.status(404).json({ error: 'Unknown fileId' });
    res.json(file);
  });

  app.get('/api/logs', requirePin, (req, res) => {
    res.json({ logs: state.logs.slice(-200) });
  });

  app.post(
    '/api/jobs',
    requirePin,
    asyncRoute(async (req, res) => {
      const { fileId, leecherIds } = req.body || {};
      if (!fileId) return res.status(400).json({ error: 'fileId required' });
      try {
        // Peers that ask for consent get a request, not a running job.
        const { jobs, requests } = requestTransfers(fileId, leecherIds);
        return res.json({ jobs, requests, pending: requests.length });
      } catch (err) {
        return res.status(err.statusCode || 500).json({ error: err.message });
      }
    })
  );

  /* -- receiver consent: the transfer only starts when the receiver allows it -- */

  app.get('/api/requests', requirePin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ requests: listRequests() });
  });

  app.post(
    '/api/requests/:id',
    requirePin,
    asyncRoute(async (req, res) => {
      const request = (state.requests || {})[req.params.id];
      if (!request) return res.status(404).json({ error: 'Unknown transfer request' });
      const decision = String((req.body && req.body.decision) || '');
      if (!['allow', 'allow-sender', 'allow-room', 'deny'].includes(decision)) {
        return res.status(400).json({ error: 'decision must be allow, allow-sender, allow-room or deny' });
      }
      if (request.status !== 'pending') {
        return res.status(409).json({ error: `Request is already ${request.status}`, request });
      }
      if (Date.now() > request.expiresAt) {
        request.status = 'expired';
        request.decidedAt = Date.now();
        return res.status(410).json({ error: 'This request expired - ask the sender to send again', request });
      }

      const peer = state.peers[request.toPeerId];
      const file = state.files[request.fileId];
      if (!peer || !file) {
        request.status = 'cancelled';
        request.decidedAt = Date.now();
        return res.status(409).json({ error: 'The receiver or the file left the room', request });
      }

      request.decidedAt = Date.now();
      request.decision = decision;
      const socket = peerSockets.get(`${currentRoom().pin}:${peer.id}`);

      if (decision === 'deny') {
        request.status = 'denied';
        if (socket && socket.connected) socket.emit('transfer:decision', { request });
        audit('transfer.denied', `${peer.name} refused ${file.name}`, {
          requestId: request.id,
          peerId: peer.id,
          fileId: file.fileId,
        });
        log('warn', `${peer.name} refused ${file.name}`);
        scheduleSave();
        return res.json({ ok: true, request });
      }

      // Remember the receiver's choice so the next transfer is not a nag.
      if (decision === 'allow-sender' && request.fromPeerId) {
        const trusted = new Set(peer.trustedSenders || []);
        trusted.add(request.fromPeerId);
        peer.trustedSenders = [...trusted].slice(-50);
      }
      if (decision === 'allow-room') peer.approvalPolicy = 'auto';

      request.status = 'allowed';
      const job = dispatchJob(file, peer, {
        mode: decision,
        requestId: request.id,
        at: request.decidedAt,
        fromPeerId: request.fromPeerId,
      });
      if (socket && socket.connected) socket.emit('transfer:decision', { request, jobId: job.id });
      audit(
        'transfer.allowed',
        `${peer.name} allowed ${file.name} (${decision})${
          decision === 'allow-sender' ? ` from ${request.fromPeerName} for future transfers` : ''
        }`,
        { requestId: request.id, peerId: peer.id, fileId: file.fileId, decision }
      );
      log('info', `${peer.name} allowed ${file.name} (${decision})`);
      scheduleSave();
      return res.json({ ok: true, request, job });
    })
  );

  /** Per-peer consent policy, so a receiver can stop being asked (or start). */
  app.post(
    '/api/peers/:id/approval',
    requirePin,
    asyncRoute(async (req, res) => {
      const peer = state.peers[req.params.id];
      if (!peer) return res.status(404).json({ error: 'Unknown peer' });
      const policy = String((req.body && req.body.policy) || '');
      if (!['ask', 'auto'].includes(policy)) {
        return res.status(400).json({ error: 'policy must be ask or auto' });
      }
      peer.approvalPolicy = policy;
      if (policy === 'auto') peer.trustedSenders = [];
      try {
        await controlPeer(peer, { action: 'consent', policy });
      } catch (err) {
        log('warn', `Could not apply consent policy on ${peer.name}: ${err.message}`);
      }
      audit('consent.policy', `${peer.name} will ${policy === 'ask' ? 'ask before receiving' : 'accept incoming files'} `, {
        peerId: peer.id,
        policy,
      });
      scheduleSave();
      return res.json({ ok: true, peerId: peer.id, policy, trustedSenders: peer.trustedSenders || [] });
    })
  );

  app.post('/api/jobs/:id/cancel', requirePin, (req, res) => {
    const job = state.jobs[req.params.id];
    if (!job) return res.status(404).json({ error: 'Unknown job' });
    if (job.status === 'running' || job.status === 'queued') {
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      const socket = peerSockets.get(`${req.room.pin}:${job.leecherId}`);
      if (socket) socket.emit('job:cancel', { jobId: job.id });
      log('warn', `Job ${job.id} cancelled`);
      scheduleSave();
    }
    res.json({ ok: true, job });
  });

  app.post(
    '/api/control/node/:peerId',
    requirePin,
    asyncRoute(async (req, res) => {
      const peer = state.peers[req.params.peerId];
      if (!peer) return res.status(404).json({ error: 'Unknown peer' });
      const body = req.body || {};
      if (body.action) {
        try {
          const result = await controlPeer(peer, body);
          log('info', `Control action "${body.action}" -> ${peer.name}`, { peerId: peer.id });
          return res.json({ ok: true, result });
        } catch (err) {
          return res.status(502).json({ error: `Peer control failed: ${err.message}` });
        }
      }
      const sim = simulatePatch(peer, body);
      try {
        await controlPeer(peer, sim);
      } catch (err) {
        log('warn', `Simulator patch not applied on ${peer.name}: ${err.message}`);
      }
      scheduleSave();
      return res.json({ ok: true, sim, status: peer.status });
    })
  );

  /** Virtual PCs: available to the host in every mode, not just the lab. */
  app.get(
    '/api/virtual',
    requirePin,
    asyncRoute(async (req, res) => {
      res.json({
        host: isHostRequest(req),
        max: virtualNodes.maxNodes,
        sandboxRoot: virtualSandboxRoot,
        nodes: virtualNodes.list(),
      });
    })
  );

  app.post(
    '/api/virtual/spawn',
    requirePin,
    requireHost,
    asyncRoute(async (req, res) => {
      const body = req.body || {};
      if (supervisorUrl) {
        // The Virtual Lab keeps owning its own nodes when it is running.
        try {
          const result = await requestJson(`${supervisorUrl}/api/spawn`, {
            method: 'POST',
            body,
            timeoutMs: 30000,
          });
          return res.json(result);
        } catch (err) {
          return res.status(502).json({ error: `Supervisor error: ${err.message}` });
        }
      }
      try {
        const node = await virtualNodes.spawn({ name: body.name });
        return res.json({ ok: true, node });
      } catch (err) {
        return res.status(err.code === 'ELIMIT' ? 409 : 500).json({ error: err.message });
      }
    })
  );

  app.post(
    '/api/virtual/:id/kill',
    requirePin,
    requireHost,
    asyncRoute(async (req, res) => {
      const id = String(req.params.id || '');
      if (supervisorUrl) {
        try {
          const result = await requestJson(`${supervisorUrl}/api/kill/${encodeURIComponent(id)}`, {
            method: 'POST',
            body: {},
            timeoutMs: 15000,
          });
          forgetPeer(id);
          return res.json(result);
        } catch (err) {
          return res.status(502).json({ error: `Supervisor error: ${err.message}` });
        }
      }
      const removed = await virtualNodes.kill(id);
      if (!removed) return res.status(404).json({ error: 'Unknown virtual PC' });
      forgetPeer(id);
      return res.json({ ok: true, id });
    })
  );

  app.post(
    '/api/control/spawn',
    requirePin,
    requireHost,
    asyncRoute(async (req, res) => {
      if (supervisorUrl) {
        try {
          const result = await requestJson(`${supervisorUrl}/api/spawn`, {
            method: 'POST',
            body: req.body || {},
            timeoutMs: 30000,
          });
          log('info', 'Spawned a new virtual node');
          return res.json(result);
        } catch (err) {
          return res.status(502).json({ error: `Supervisor error: ${err.message}` });
        }
      }
      try {
        const node = await virtualNodes.spawn();
        return res.json({ ok: true, node });
      } catch (err) {
        return res.status(err.code === 'ELIMIT' ? 409 : 500).json({ error: err.message });
      }
    })
  );

  app.get(
    '/api/supervisor',
    requirePin,
    asyncRoute(async (req, res) => {
      if (supervisorUrl) {
        try {
          const status = await requestJson(`${supervisorUrl}/api/nodes`, { timeoutMs: 3000 });
          return res.json({ available: true, mode: 'supervisor', ...status });
        } catch (err) {
          return res.json({ available: false, error: err.message, nodes: [] });
        }
      }
      return res.json({
        available: true,
        mode: 'embedded',
        host: isHostRequest(req),
        max: virtualNodes.maxNodes,
        sandboxRoot: virtualSandboxRoot,
        nodes: virtualNodes.list(),
      });
    })
  );

  /* -- benchmarks -- */

  app.get(
    '/api/benchmark/byte-shift',
    requirePin,
    asyncRoute(async (req, res) => {
      const sizeMB = Math.min(64, Math.max(1, Number(req.query.sizeMB) || 32));
      const result = benchmark.runByteShiftBenchmark({ sizeMB });
      state.benchmarks.byteShift = result;
      scheduleSave();
      log('info', `Benchmark A complete: FastCDC re-transferred ${result.fastcdc.transferredPercent}% vs fixed ${result.fixed.transferredPercent}%`);
      res.json(result);
    })
  );

  app.get(
    '/api/benchmark/battery',
    requirePin,
    asyncRoute(async (req, res) => {
      const result = benchmark.runBatteryRoutingTimeline();
      state.benchmarks.battery = result;
      scheduleSave();
      res.json(result);
    })
  );

  const chaosRuns = new Map();

  function chaosDriver(run) {
    return {
      listPeers: async () => snapshotPeers(),
      listFiles: async () => fileSummaries(),
      control: async (peerId, patch) => {
        const peer = state.peers[peerId];
        if (!peer) throw new Error(`peer ${peerId} disappeared`);
        simulatePatch(peer, patch);
        return controlPeer(peer, patch);
      },
      heldChunks: async (peerId, fileId) => {
        const peer = state.peers[peerId];
        const file = state.files[fileId];
        if (!peer || !file) return 0;
        return heldCountForFile(peer, file);
      },
      resetChunks: async (peerId, fileId) => {
        const peer = state.peers[peerId];
        if (!peer) throw new Error(`peer ${peerId} disappeared`);
        // Ship the manifest with the reset so a fresh leecher (which has
        // never downloaded this file) can drop matching chunks by hash.
        return controlPeer(peer, { action: 'reset', fileId, manifest: state.files[fileId] });
      },
      startJob: async ({ fileId, leecherIds }) => {
        const jobs = startJobs(fileId, leecherIds);
        if (!jobs.length) throw new Error('no job dispatched');
        return jobs[0];
      },
      getJob: async (jobId) => state.jobs[jobId] || null,
      record: (entry) => {
        run.entries.push(entry);
        if (entry.type === 'error') log('warn', `[chaos] ${entry.msg}`);
        else log('info', `[chaos] ${entry.msg}`);
      },
    };
  }

  app.post(
    '/api/benchmark/chaos',
    requirePin,
    asyncRoute(async (req, res) => {
      const run = {
        id: `chaos-${Date.now().toString(36)}`,
        status: 'running',
        startedAt: Date.now(),
        entries: [],
        result: null,
      };
      chaosRuns.set(run.id, run);
      state.benchmarks.chaos = { id: run.id, status: 'running', startedAt: run.startedAt, entries: run.entries };
      res.json({ runId: run.id });

      benchmark
        .runChaosAudit(chaosDriver(run), { timeoutMs: Number(req.body && req.body.timeoutMs) || 120000 })
        .then((result) => {
          run.status = result.status;
          run.result = result;
          run.finishedAt = Date.now();
          state.benchmarks.chaos = {
            id: run.id,
            status: result.status,
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            entries: run.entries,
            checks: result.checks || null,
            reason: result.reason || null,
            job: result.job || null,
          };
          log(result.status === 'passed' ? 'info' : 'warn', `Chaos audit ${result.status.toUpperCase()}`);
          scheduleSave();
        })
        .catch((err) => {
          run.status = 'failed';
          run.finishedAt = Date.now();
          run.result = {
            status: 'failed',
            reason: err.message,
            entries: run.entries,
            durationMs: run.finishedAt - run.startedAt,
          };
          state.benchmarks.chaos = {
            id: run.id,
            status: 'failed',
            startedAt: run.startedAt,
            finishedAt: run.finishedAt,
            entries: run.entries,
            reason: err.message,
          };
          log('warn', `Chaos audit crashed: ${err.message}`);
        });
    })
  );

  app.get('/api/benchmark/chaos/:runId', requirePin, (req, res) => {
    const run = chaosRuns.get(req.params.runId);
    if (!run) return res.status(404).json({ error: 'Unknown chaos run' });
    res.json(run);
  });

  /* -- dashboard static bundle -- */

  const indexHtml = path.join(dashboardDir, 'index.html');
  app.use(express.static(dashboardDir, { index: false, maxAge: 0 }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === '/health') return next();
    if (fs.existsSync(indexHtml)) return res.sendFile(indexHtml);
    return res
      .status(503)
      .type('html')
      .send(
        '<h1>P2P Swarm v4.0 Tracker</h1><p>Dashboard bundle not built yet. Run <code>npm run build:dashboard</code> then reload.</p>' +
          '<p>The API is live: <code>/health</code>, <code>/api/session</code>.</p>'
      );
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.statusCode || 500;
    if (status >= 500) log('warn', `API error ${req.method} ${req.path}: ${err.message}`);
    res.status(status).json({ error: err.message });
  });

  /* ---------------- Socket.io ---------------- */

  io.use((socket, next) => {
    const auth = socket.handshake.auth || {};
    const room = roomOf(auth.pin);
    if (!room) return next(new Error('Unknown room code'));
    const ok = withRoom(room, () => Boolean(authenticatePeer(auth.peerId, auth.token)));
    if (!ok) return next(new Error('Invalid peer token'));
    socket.data.peerId = auth.peerId;
    socket.data.room = room;
    socket.data.roomPin = room.pin;
    socket.data.socketKey = `${room.pin}:${auth.peerId}`;
    return next();
  });

  io.on('connection', (socket) => {
    const room = socket.data.room;
    const peerId = socket.data.peerId;
    const socketKey = socket.data.socketKey;
    // Every inbound event runs inside its room's async context, so the
    // `state.*` proxy resolves to the right room with no extra plumbing.
    const on = (event, handler) => socket.on(event, (msg, ack) => withRoom(room, () => handler(msg, ack)));
    socket.join(`room:${room.pin}`);
    socket.join(`peer:${socketKey}`);
    withRoom(room, () => {
      const peer = state.peers[peerId];
      peerSockets.set(socketKey, socket);
      log('info', `Socket connected: ${peer ? peer.name : peerId}`);
      socket.emit('swarm:peers', { peers: compactPeers() });
    });

    on('relay:request', (msg) => {
      if (!msg || !msg.requestId || !msg.ownerId || !msg.hash) return;
      if (!/^[0-9a-f]{64}$/.test(String(msg.hash))) return;
      const target = peerSockets.get(`${socket.data.roomPin}:${msg.ownerId}`);
      if (!target || !target.connected) {
        socket.emit('relay:result', {
          requestId: msg.requestId,
          ok: false,
          error: 'owner peer not connected to relay',
        });
        return;
      }
      target.emit('relay:fetch', {
        requestId: msg.requestId,
        requesterId: peerId,
        hash: msg.hash,
      });
    });

    on('relay:chunk', (msg) => {
      if (!msg || !msg.requestId) return;
      const target = peerSockets.get(`${socket.data.roomPin}:${msg.requesterId}`);
      if (!target) return;
      if (msg.ok && msg.data) {
        state.counters.relayBytes = (state.counters.relayBytes || 0) + msg.data.length;
      }
      target.emit('relay:result', msg);
    });

    on('job:progress', (msg) => {
      if (!msg || !msg.jobId) return;
      const job = state.jobs[msg.jobId];
      if (!job || job.leecherId !== peerId) return;
      job.status = 'running';
      job.phase = msg.phase || job.phase;
      if (Number.isFinite(msg.chunksDone)) job.chunksDone = msg.chunksDone;
      if (Number.isFinite(msg.chunksTotal)) job.chunksTotal = msg.chunksTotal;
      if (Number.isFinite(msg.bytesDone)) job.bytesDone = msg.bytesDone;
      if (Number.isFinite(msg.bytesTotal)) job.bytesTotal = msg.bytesTotal;
      if (Number.isFinite(msg.dedupBytes)) job.dedupBytes = msg.dedupBytes;
      if (msg.via) job.via = msg.via;
      // Progress reports must never lower the corruption count.
      if (Number.isFinite(msg.corruptRetries)) {
        job.corruptDetected = Math.max(job.corruptDetected || 0, msg.corruptRetries);
      }
    });

    on('chunk:served', (msg) => {
      if (!msg || !msg.from) return;
      state.packets.push({
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        at: Date.now(),
        from: msg.from,
        fromName: msg.fromName || msg.from,
        to: msg.to || peerId,
        size: Number(msg.size) || 0,
        via: msg.via || 'direct',
        index: msg.index,
        ms: msg.ms,
        jobId: msg.jobId || null,
      });
      if (state.packets.length > PACKET_BUFFER) {
        state.packets.splice(0, state.packets.length - PACKET_BUFFER);
      }
      const job = msg.jobId ? state.jobs[msg.jobId] : null;
      if (job) {
        job.servedBy[msg.from] = (job.servedBy[msg.from] || 0) + 1;
        job.via = job.via || { direct: 0, relay: 0 };
        if (msg.via === 'relay') job.via.relay += 1;
        else job.via.direct += 1;
      }
      const peerEntry = state.peers[peerId];
      if (peerEntry) {
        peerEntry.totals = peerEntry.totals || {};
        peerEntry.totals.chunksFetched = (peerEntry.totals.chunksFetched || 0) + 1;
      }
    });

    on('job:event', (msg) => {
      if (!msg) return;
      const job = msg.jobId ? state.jobs[msg.jobId] : null;
      if (job && msg.type === 'corrupt') {
        job.corruptDetected = (job.corruptDetected || 0) + 1;
        log('warn', `Corrupt chunk rejected from ${msg.peerId} (job ${job.id})`);
      }
    });

    on('job:done', (msg) => {
      if (!msg || !msg.jobId) return;
      const job = state.jobs[msg.jobId];
      if (!job) return;
      job.status = msg.ok ? 'completed' : 'failed';
      job.finishedAt = Date.now();
      job.chunksDone = msg.chunksTotal || job.chunksTotal;
      job.bytesDone = msg.bytesTotal || job.bytesTotal;
      job.dedupBytes = msg.dedupBytes || 0;
      job.sha256Ok = Boolean(msg.sha256Ok);
      job.durationMs = msg.durationMs || null;
      job.throughputBps = msg.throughputBps || null;
      job.savingsPercent = msg.savingsPercent || 0;
      job.via = msg.via || job.via;
      job.assembledPath = msg.assembledPath || null;
      log(
        msg.ok ? 'info' : 'warn',
        msg.ok
          ? `Job ${job.id} complete: ${job.fileName} -> ${job.leecherName} (${job.savingsPercent}% saved, SHA-256 ${job.sha256Ok ? 'OK' : 'FAILED'})`
          : `Job ${job.id} failed on ${job.leecherName}`
      );
      scheduleSave();
    });

    on('job:failed', (msg) => {
      if (!msg || !msg.jobId) return;
      const job = state.jobs[msg.jobId];
      if (!job) return;
      job.status = 'failed';
      job.error = msg.error || 'unknown error';
      job.finishedAt = Date.now();
      log('warn', `Job ${job.id} failed: ${job.error}`);
      scheduleSave();
    });

    on('disconnect', () => {
      if (peerSockets.get(socketKey) === socket) peerSockets.delete(socketKey);
      const peer = state.peers[peerId];
      log('warn', `Socket disconnected: ${peer ? peer.name : peerId}`);
    });
  });

  /* ---------------- periodic loops ---------------- */

  const sweeper = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const room of [...rooms.values()]) {
      withRoom(room, () => {
        for (const peer of Object.values(state.peers)) {
          if (peer.status === 'offline') continue;
          if (now - (peer.lastSeen || 0) > TIMING.OFFLINE_AFTER_MS) {
            peer.status = 'offline';
            peer.sim = peer.sim || null;
            changed = true;
            log('warn', `Peer went offline: ${peer.name}`);
          }
        }
        // An unanswered consent request dies on its own: a transfer nobody
        // allowed must never start later because someone clicked an old tab.
        for (const request of Object.values(state.requests || {})) {
          if (request.status !== 'pending' || now <= request.expiresAt) continue;
          request.status = 'expired';
          request.decidedAt = now;
          audit('transfer.expired', `${request.fileName} expired unapproved on ${request.toPeerName}`, {
            requestId: request.id,
          });
          log('warn', `Transfer request expired: ${request.fileName} -> ${request.toPeerName}`);
          changed = true;
        }
        // Empty rooms expire; the room started with --pin is permanent.
        if (room.pin !== roomPin && Object.keys(room.peers).length === 0 && now - room.createdAt > ROOM_IDLE_PRUNE_MS) {
          if (dropRoom(room.pin)) changed = true;
        }
      });
    }
    if (changed) scheduleSave();
  }, 2000);

  const rttTimer = setInterval(async () => {
    for (const room of [...rooms.values()]) {
      try {
        const peers = await withRoom(room, () => Object.values(state.peers).filter((p) => p.status !== 'offline'));
        for (const peer of peers) {
          let rtt;
          if (peer.relayOnly) {
            // No inbound port: measure liveness and latency over the socket.
            const socket = peerSockets.get(`${room.pin}:${peer.id}`);
            rtt = socket && socket.connected ? await socketRtt(socket) : null;
          } else {
            rtt = await pingRtt(`http://${peer.address}:${peer.port}/health`, 1200);
          }
          peer.rttMs = rtt;
          if (rtt === null && peer.status === 'online') {
            peer.missedPings = (peer.missedPings || 0) + 1;
            if (peer.missedPings >= 3) {
              peer.lastSeen = Math.min(peer.lastSeen, Date.now() - TIMING.OFFLINE_AFTER_MS - 1);
            }
          } else {
            peer.missedPings = 0;
          }
        }
      } catch (err) {
        withRoom(room, () => log('warn', `RTT probe failed: ${err.message}`));
      }
    }
  }, 5000);

  const broadcastTimer = setInterval(() => {
    for (const room of rooms.values()) {
      const channel = `room:${room.pin}`;
      const listeners = io.sockets.adapter.rooms.get(channel);
      if (!listeners || listeners.size === 0) continue;
      withRoom(room, () => io.to(channel).emit('swarm:peers', { peers: compactPeers() }));
    }
  }, 2000);

  /* ---------------- mDNS advertise ---------------- */

  let bonjour = null;
  try {
    const { Bonjour } = require('bonjour-service');
    bonjour = new Bonjour();
    bonjour.publish({
      name: DISCOVERY.SERVICE_NAME,
      type: DISCOVERY.SERVICE_TYPE,
      port,
      txt: { proto: PROTO_VERSION, mode },
    });
    log('info', `mDNS advertised as ${DISCOVERY.MDNS_SERVICE}`);
  } catch (err) {
    bonjour = null;
    log('warn', `mDNS unavailable (${err.message}) - peers will use subnet probe / manual IP`);
  }

  /* ---------------- listen ---------------- */

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addresses = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) addresses.push(addr.address);
    }
  }

  if (!options.quiet) {
    // eslint-disable-next-line no-console
    console.log('');
    // eslint-disable-next-line no-console
    console.log('==============================================================');
    // eslint-disable-next-line no-console
    console.log(`  P2P SWARM ENGINE v${PROTO_VERSION} - TRACKER (${mode} mode)`);
    // eslint-disable-next-line no-console
    console.log('==============================================================');
    // eslint-disable-next-line no-console
    console.log(`  Room PIN       : ${security.formatPin(roomPin)}`);
    // eslint-disable-next-line no-console
    console.log(`  Listen         : ${host}:${port}`);
    for (const address of addresses) {
      // eslint-disable-next-line no-console
      console.log(`  Dashboard      : http://${address}:${port}/?pin=${roomPin}`);
    }
    // eslint-disable-next-line no-console
    console.log(`  Local          : http://127.0.0.1:${port}/?pin=${roomPin}`);
    // eslint-disable-next-line no-console
    console.log(`  State file     : ${stateFile}`);
    // eslint-disable-next-line no-console
    console.log('==============================================================');
    // eslint-disable-next-line no-console
    console.log('');
  }

  log('info', `Tracker ready on ${host}:${port} (${mode})`);

  /** Removes a vanished virtual PC from the room view immediately. */
  function forgetPeer(peerId) {
    if (!peerId || !state.peers[peerId]) return;
    delete state.peers[peerId];
    scheduleSave();
  }

  function close() {
    virtualNodes.close().catch(() => {});
    clearInterval(sweeper);
    clearInterval(rttTimer);
    clearInterval(broadcastTimer);
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (bonjour) {
      try {
        bonjour.destroy();
      } catch (err) {
        /* ignore */
      }
    }
    try {
      io.close();
    } catch (err) {
      /* ignore */
    }
    return new Promise((resolve) => {
      store.save().then(() => server.close(() => resolve()));
    });
  }

  return {
    app,
    server,
    io,
    state,
    store,
    keys,
    pin: roomPin,
    port,
    addresses,
    startedAt,
    virtualNodes,
    close,
    snapshot,
  };
}

/* ------------------------------------------------------------------ *
 * CLI entry
 * ------------------------------------------------------------------ */

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  startTracker({
    mode: args.mode,
    port: args.port,
    host: args.host,
    pin: args.pin,
    stateFile: args.state,
    supervisorUrl: args['supervisor-url'] || args.supervisorUrl,
    dashboardDir: args.dashboard,
    virtualSandbox: args['virtual-sandbox'] || args.virtualSandbox,
    maxVirtual: args['max-virtual'] || args.maxVirtual,
  })
    .then((tracker) => {
      const shutdown = async (signal) => {
        // eslint-disable-next-line no-console
        console.log(`\n[tracker] ${signal} received, flushing state...`);
        await tracker.close();
        process.exit(0);
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[tracker] Fatal:', err.message);
      process.exit(1);
    });
}

module.exports = { startTracker };
