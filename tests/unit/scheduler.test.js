'use strict';

require('../helpers/env');

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');

const {
  SwarmScheduler,
  computeSScore,
  assessHealth,
  computePowerScore,
  computeReciprocity,
  orderMissingChunks,
  createDirectFetcher,
  createRelayFetcher,
} = require('../../peer/scheduler');
const { ChunkStorage } = require('../../peer/storage');
const { buildManifest, chunkBuffer, sha256Hex } = require('../../shared/fastcdc');
const { deriveSessionKeys, encryptChunk } = require('../../shared/security');
const { tmpDir } = require('../helpers/harness');
const { generateBuffer } = require('../../scripts/benchmark-runner');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ *
 * S-Score mathematics
 * ------------------------------------------------------------------ */

test('S-Score follows the 4-factor formula exactly', () => {
  // 0.40*100 - 0.25*0 + 0.20*50 - 0.15*0 = 50
  assert.equal(computeSScore({ vitals: { powerScore: 100, reciprocityScore: 50, loadPenalty: 0 }, rttMs: 0 }), 50);
  // 0.40*100 - 0.25*100 + 0.20*50 - 0.15*100 = 40 - 25 + 10 - 15 = 10
  assert.equal(computeSScore({ vitals: { powerScore: 100, reciprocityScore: 50, loadPenalty: 100 }, rttMs: 100 }), 10);
  // latency is clamped at 100 ms -> 40 - 25 + 10 = 25
  assert.equal(
    computeSScore({ vitals: { powerScore: 100, reciprocityScore: 50, loadPenalty: 0 }, rttMs: 900 }),
    25
  );
  // battery 20% -> 0.40*20 = 8, +10 reciprocity = 18
  assert.equal(computeSScore({ vitals: { powerScore: 20, reciprocityScore: 50, loadPenalty: 0 }, rttMs: 0 }), 18);
});

test('power health: AC desktops score 100, low batteries are restricted', () => {
  assert.deepEqual(computePowerScore({ hasBattery: false }), { powerScore: 100, powerRestricted: false });
  assert.deepEqual(computePowerScore({ hasBattery: true, isCharging: true, batteryPercent: 3 }), {
    powerScore: 100,
    powerRestricted: false,
  });
  assert.deepEqual(computePowerScore({ hasBattery: true, isCharging: false, batteryPercent: 15 }), {
    powerScore: 15,
    powerRestricted: true,
  });
  assert.deepEqual(computePowerScore({ hasBattery: true, batteryPercent: 80 }), {
    powerScore: 80,
    powerRestricted: false,
  });
});

test('reciprocity is tit-for-tat and capped at 100', () => {
  const MB = 1024 * 1024;
  assert.equal(computeReciprocity(0, 0), 50);
  assert.equal(computeReciprocity(10 * MB, 10 * MB), 50);
  assert.equal(computeReciprocity(10 * MB, 0), 100);
  assert.ok(computeReciprocity(0, 10 * MB) < 5);
});

test('health rings follow green/amber/red thresholds', () => {
  assert.equal(assessHealth(80, {}).state, 'green');
  assert.equal(assessHealth(70, {}).state, 'green');
  assert.equal(assessHealth(50, {}).state, 'amber');
  assert.equal(assessHealth(39, {}).state, 'red');
  assert.equal(assessHealth(90, { sim: { killed: true } }).state, 'red');
  assert.equal(assessHealth(90, { vitals: { powerRestricted: true } }).state, 'red');
  assert.equal(assessHealth(90, { status: 'offline' }).state, 'red');
});

test('rarest-chunk-first ordering puts scarce chunks first', () => {
  const chunks = [
    { i: 0, hash: 'aaa' },
    { i: 1, hash: 'bbb' },
    { i: 2, hash: 'ccc' },
  ];
  const holders = new Map([
    [0, ['p1', 'p2', 'p3']],
    [1, ['p1']],
    [2, ['p1', 'p2']],
  ]);
  assert.deepEqual(
    orderMissingChunks(chunks, holders).map((c) => c.i),
    [1, 2, 0]
  );
});

/* ------------------------------------------------------------------ *
 * fixtures
 * ------------------------------------------------------------------ */

function fixture(options = {}) {
  const dir = tmpDir('p2p-sched-');
  const storage = new ChunkStorage({ sandboxDir: dir }).init();
  const data = options.buffer || generateBuffer(400 * 1024, 33);
  const chunks = chunkBuffer(data, { min: 32 * 1024, avg: 64 * 1024, max: 128 * 1024 });
  const manifest = buildManifest({
    name: 'sched.bin',
    size: data.length,
    fileHash: sha256Hex(data),
    chunks,
  });
  const chunkData = new Map(manifest.chunks.map((c) => [c.hash, data.subarray(c.off, c.off + c.len)]));
  const peerCount = options.peerCount === undefined ? 2 : options.peerCount;
  const peers = Array.from({ length: peerCount }, (_, index) => ({
    id: `peer-0${index + 1}`,
    name: `Peer ${index + 1}`,
    address: '127.0.0.1',
    port: 5300 + index,
    status: 'online',
    vitals: { powerScore: 100, loadPenalty: 0, reciprocityScore: 50, powerRestricted: false },
    rttMs: 5 + index,
    files: { [manifest.fileId]: manifest.chunks.map((c) => c.i) },
  }));
  return { dir, storage, data, manifest, chunkData, peers };
}

function makeScheduler(f, overrides = {}) {
  const events = [];
  const calls = [];
  const scheduler = new SwarmScheduler({
    peerId: 'me',
    storage: f.storage,
    workers: overrides.workers || 4,
    fetchDirect:
      overrides.fetchDirect ||
      (async (peer, hash) => {
        calls.push({ id: peer.id, hash, kind: 'direct' });
        return { buffer: f.chunkData.get(hash), via: 'direct', ms: 1 };
      }),
    fetchRelay:
      overrides.fetchRelay ||
      (async () => {
        throw new Error('relay not expected');
      }),
    report: (event, payload) => events.push({ event, payload }),
    log: () => {},
    ...overrides.options,
  });
  scheduler.setPeers(f.peers);
  return { scheduler, events, calls };
}

/* ------------------------------------------------------------------ *
 * download pipeline
 * ------------------------------------------------------------------ */

test('download pulls every missing chunk, verifies and assembles', async () => {
  const f = fixture();
  const { scheduler, events } = makeScheduler(f);

  const summary = await scheduler.download({ jobId: 'job-1', manifest: f.manifest });
  assert.equal(summary.ok, true);
  assert.equal(summary.sha256Ok, true);
  assert.equal(summary.chunksDownloaded, f.manifest.chunkCount);
  assert.equal(summary.bytesDownloaded, f.data.length);
  assert.equal(summary.savingsPercent, 0);
  assert.equal(f.storage.bitfield(f.manifest).length, f.manifest.chunkCount);
  assert.deepEqual(fs.readFileSync(summary.assembledPath), f.data);

  assert.ok(events.some((e) => e.event === 'job:progress'));
  assert.ok(events.some((e) => e.event === 'job:done'));
  assert.equal(events.filter((e) => e.event === 'chunk:served').length, f.manifest.chunkCount);
  assert.ok(summary.durationMs >= 0);
});

test('already-held chunks are de-duplicated (delta sync savings)', async () => {
  const f = fixture();
  const present = f.manifest.chunks.slice(0, 2);
  for (const chunk of present) {
    await f.storage.writeChunk(chunk.hash, f.chunkData.get(chunk.hash));
  }
  const { scheduler, calls } = makeScheduler(f);
  const summary = await scheduler.download({ jobId: 'job-dedupe', manifest: f.manifest });

  assert.equal(summary.sha256Ok, true);
  assert.equal(summary.chunksDownloaded, f.manifest.chunkCount - present.length);
  assert.equal(summary.dedupBytes, present.reduce((sum, c) => sum + c.len, 0));
  assert.ok(summary.savingsPercent > 0);
  assert.equal(calls.length, f.manifest.chunkCount - present.length);
});

test('automatic relay fallback when the direct port is blocked', async () => {
  const f = fixture();
  const { scheduler } = makeScheduler(f, {
    fetchDirect: async () => {
      const err = new Error('direct connect timeout 1500ms');
      err.code = 'ETIMEOUT';
      throw err;
    },
    fetchRelay: async (peer, hash) => ({ buffer: f.chunkData.get(hash), via: 'relay', ms: 2 }),
  });

  const summary = await scheduler.download({ jobId: 'job-relay', manifest: f.manifest });
  assert.equal(summary.ok, true);
  assert.equal(summary.via.relay, f.manifest.chunkCount);
  assert.equal(summary.via.direct, 0);
  assert.equal(summary.sha256Ok, true);
});

test('SHA-256 mismatch (corrupt payload) is discarded, peer penalised, chunk retried', async () => {
  const f = fixture();
  const corruptOnce = new Set();
  const { scheduler } = makeScheduler(f, {
    fetchDirect: async (peer, hash) => {
      const buffer = f.chunkData.get(hash);
      if (peer.id === 'peer-01' && !corruptOnce.has(hash)) {
        corruptOnce.add(hash);
        const bad = Buffer.from(buffer);
        bad[0] ^= 0xff;
        return { buffer: bad, via: 'direct', ms: 1 };
      }
      return { buffer, via: 'direct', ms: 1 };
    },
  });

  const summary = await scheduler.download({ jobId: 'job-corrupt', manifest: f.manifest });
  assert.equal(summary.sha256Ok, true);
  assert.ok(summary.corruptRetries > 0, 'corruption must be detected');
  assert.ok(scheduler.penalties.get('peer-01') > 0, 'corrupt peer must be penalised');
  assert.deepEqual(fs.readFileSync(summary.assembledPath), f.data);
});

test('a chunk nobody seeds fails the job instead of producing a broken file', async () => {
  const f = fixture({ peerCount: 1 });
  f.peers[0].files[f.manifest.fileId] = [0]; // only first chunk available
  const { scheduler } = makeScheduler(f);
  await assert.rejects(
    () => scheduler.download({ jobId: 'job-missing', manifest: f.manifest }),
    /could not be retrieved/
  );
});

test('offline and killed peers are never used as seeders', () => {
  const f = fixture({ peerCount: 3 });
  f.peers[0].status = 'offline';
  f.peers[1].sim = { killed: true };
  const { scheduler } = makeScheduler(f);
  const candidates = scheduler.candidatesFor([f.peers[0].id, f.peers[1].id, f.peers[2].id], new Map());
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].peer.id, 'peer-03');
});

test('POWER_RESTRICTED peers are only used as a last resort', () => {
  const f = fixture({ peerCount: 3 });
  f.peers[0].vitals.powerRestricted = true; // peer-01 restricted but best latency
  const { scheduler } = makeScheduler(f);
  const candidates = scheduler.candidatesFor(['peer-01', 'peer-02', 'peer-03'], new Map());
  assert.equal(candidates[candidates.length - 1].peer.id, 'peer-01');
});

test('in-flight coalescing avoids fetching an identical chunk twice', async () => {
  const dir = tmpDir('p2p-coalesce-');
  const storage = new ChunkStorage({ sandboxDir: dir }).init();
  const a = generateBuffer(64 * 1024, 51);
  const b = generateBuffer(64 * 1024, 52);
  const data = Buffer.concat([a, b, a]);
  const chunks = [
    { index: 0, offset: 0, length: a.length, hash: sha256Hex(a) },
    { index: 1, offset: a.length, length: b.length, hash: sha256Hex(b) },
    { index: 2, offset: a.length + b.length, length: a.length, hash: sha256Hex(a) },
  ];
  const manifest = buildManifest({ name: 'dup.bin', size: data.length, fileHash: sha256Hex(data), chunks });
  const chunkData = new Map([
    [sha256Hex(a), a],
    [sha256Hex(b), b],
  ]);
  const calls = [];
  const scheduler = new SwarmScheduler({
    peerId: 'me',
    storage,
    workers: 2,
    fetchDirect: async (peer, hash) => {
      calls.push(hash);
      await sleep(40);
      return { buffer: chunkData.get(hash), via: 'direct', ms: 40 };
    },
    fetchRelay: async () => {
      throw new Error('no relay');
    },
    report: () => {},
    log: () => {},
  });
  scheduler.setPeers([
    {
      id: 'peer-01',
      name: 'P1',
      address: '127.0.0.1',
      port: 5399,
      status: 'online',
      vitals: { powerScore: 100, reciprocityScore: 50, loadPenalty: 0 },
      rttMs: 1,
      files: { [manifest.fileId]: [0, 1, 2] },
    },
  ]);

  const summary = await scheduler.download({ jobId: 'job-dup', manifest });
  assert.equal(summary.sha256Ok, true);
  const duplicates = calls.filter((hash) => hash === sha256Hex(a)).length;
  assert.equal(duplicates, 1, `expected one transfer for duplicated content, saw ${duplicates}`);
  assert.deepEqual(fs.readFileSync(summary.assembledPath), data);
});

test('parallel workers spread chunks across several seeders', async () => {
  const f = fixture({ peerCount: 3 });
  const served = new Map();
  const { scheduler } = makeScheduler(f, {
    workers: 3,
    fetchDirect: async (peer, hash) => {
      served.set(peer.id, (served.get(peer.id) || 0) + 1);
      await sleep(25);
      return { buffer: f.chunkData.get(hash), via: 'direct', ms: 25 };
    },
  });
  const summary = await scheduler.download({ jobId: 'job-spread', manifest: f.manifest });
  assert.equal(summary.sha256Ok, true);
  assert.ok(served.size >= 2, `expected multi-seeder distribution, only ${[...served.keys()].join(',')} served`);
});

test('a cancelled job aborts cleanly', async () => {
  const f = fixture();
  const { scheduler } = makeScheduler(f, {
    fetchDirect: async (peer, hash) => {
      await sleep(30);
      return { buffer: f.chunkData.get(hash), via: 'direct', ms: 30 };
    },
    options: { workers: 1 },
  });
  const promise = scheduler.download({ jobId: 'job-cancel', manifest: f.manifest });
  await sleep(60);
  scheduler.cancel('job-cancel');
  await assert.rejects(promise, (err) => err.code === 'ECANCELLED');
});

/* ------------------------------------------------------------------ *
 * transports
 * ------------------------------------------------------------------ */

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(() => resolve());
  });
}

test('direct fetcher streams and decrypts an authenticated chunk', async () => {
  const keys = deriveSessionKeys('849210', 'a'.repeat(32));
  const payload = generateBuffer(2048, 61);
  const server = http.createServer((req, res) => {
    const sealed = encryptChunk(keys.encKey, payload);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'x-iv': sealed.iv.toString('base64'),
      'x-tag': sealed.tag.toString('base64'),
    });
    res.end(sealed.data);
  });
  const port = await listen(server);
  try {
    const fetchDirect = createDirectFetcher({ peerId: 'me', keys, timeoutMs: 2000, stallMs: 500 });
    const result = await fetchDirect({ id: 'peer-01', address: '127.0.0.1', port }, 'a'.repeat(64));
    assert.equal(result.via, 'direct');
    assert.deepEqual(result.buffer, payload);
  } finally {
    await closeServer(server);
  }
});

test('direct fetcher aborts a stalled stream via the inactivity watchdog', async () => {
  const keys = deriveSessionKeys('849210', 'a'.repeat(32));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write('partial');
    // never ends -> watchdog must fire
  });
  const port = await listen(server);
  try {
    const fetchDirect = createDirectFetcher({ peerId: 'me', keys, timeoutMs: 5000, stallMs: 250 });
    const started = Date.now();
    await assert.rejects(
      () => fetchDirect({ id: 'peer-01', address: '127.0.0.1', port }, 'b'.repeat(64)),
      /stall watchdog/
    );
    assert.ok(Date.now() - started < 3000);
  } finally {
    await closeServer(server);
  }
});

test('direct fetcher fails fast when the peer port is firewalled', async () => {
  const keys = deriveSessionKeys('849210', 'a'.repeat(32));
  const server = http.createServer(() => {
    /* accept but never answer -> header timeout */
  });
  const port = await listen(server);
  try {
    const fetchDirect = createDirectFetcher({ peerId: 'me', keys, timeoutMs: 300, stallMs: 2000 });
    await assert.rejects(
      () => fetchDirect({ id: 'peer-01', address: '127.0.0.1', port }, 'c'.repeat(64)),
      /connect timeout/
    );
  } finally {
    await closeServer(server);
  }
});

test('direct fetcher surfaces unauthorized responses', async () => {
  const keys = deriveSessionKeys('849210', 'a'.repeat(32));
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":"Unauthorized chunk request"}');
  });
  const port = await listen(server);
  try {
    const fetchDirect = createDirectFetcher({ peerId: 'me', keys, timeoutMs: 1000, stallMs: 1000 });
    await assert.rejects(
      () => fetchDirect({ id: 'peer-01', address: '127.0.0.1', port }, 'd'.repeat(64)),
      /chunk HTTP 401/
    );
  } finally {
    await closeServer(server);
  }
});

test('relay fetcher round-trips an encrypted chunk over the socket', async () => {
  const keys = deriveSessionKeys('849210', 'a'.repeat(32));
  const payload = generateBuffer(512, 71);

  class FakeSocket extends EventEmitter {
    constructor() {
      super();
      this.connected = true;
    }

    emit(event, message) {
      if (event === 'relay:request') {
        const sealed = encryptChunk(keys.encKey, payload);
        setImmediate(() =>
          super.emit('relay:result', {
            requestId: message.requestId,
            ok: true,
            iv: sealed.iv,
            tag: sealed.tag,
            data: sealed.data,
          })
        );
        return true;
      }
      return super.emit(event, message);
    }
  }

  const socket = new FakeSocket();
  const fetchRelay = createRelayFetcher({ peerId: 'me', keys, socket, timeoutMs: 1000 });
  const result = await fetchRelay({ id: 'peer-02' }, 'e'.repeat(64));
  assert.equal(result.via, 'relay');
  assert.deepEqual(result.buffer, payload);
});
