'use strict';

require('../helpers/env');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  tmpDir,
  getFreePort,
  startTracker,
  stopProcess,
  waitFor,
  trackerState,
  trackerPost,
} = require('../helpers/harness');
const { buildManifest, chunkBuffer, sha256Hex } = require('../../shared/fastcdc');
const security = require('../../shared/security');
const { generateBuffer } = require('../../scripts/benchmark-runner');

const PIN = '849210';

describe('tracker API', () => {
  let tracker;
  let port;
  let base;
  let stateFile;
  let registration;
  const ctx = {};

  before(async () => {
    port = await getFreePort();
    stateFile = path.join(tmpDir('p2p-tracker-'), 'state.json');
    tracker = await startTracker({ port, pin: PIN, stateFile });
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await stopProcess(tracker);
  });

  it('exposes a public health endpoint for discovery', async () => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.service, 'p2p-swarm-tracker');
    assert.equal(health.mode, 'virtual');
  });

  it('publishes session info without leaking the PIN', async () => {
    const response = await fetch(`${base}/api/session`);
    const session = await response.json();
    assert.equal(session.requirePin, true);
    assert.equal(session.virtualLab, true);
    assert.equal(JSON.stringify(session).includes(PIN), false);
  });

  it('rejects dashboard API calls without the Room PIN', async () => {
    const bare = await fetch(`${base}/api/state`);
    assert.equal(bare.status, 401);
    const wrong = await fetch(`${base}/api/state`, { headers: { 'x-room-pin': '000000' } });
    assert.equal(wrong.status, 401);
  });

  it('serves the prebuilt dashboard bundle', async () => {
    const response = await fetch(`${base}/?pin=${PIN}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
    const html = await response.text();
    assert.match(html, /Swarm Transfer/i);
  });

  it('rejects peer registration with a bad Room PIN', async () => {
    const response = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '111111', peerId: 'intruder', name: 'Intruder', port: 5001 }),
    });
    assert.equal(response.status, 401);
    const json = await response.json();
    assert.match(json.error, /Room PIN/);
  });

  it('registers a peer and returns a swarm salt + HMAC token', async () => {
    const response = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pin: PIN,
        peerId: 'peer-test',
        name: 'Test Peer',
        port: 5050,
        mode: 'virtual',
        isVirtual: true,
        sim: { powerProfile: 'ac', batteryPercent: 100, latencyMs: 0, bandwidthKBps: 102400, corruptPercent: 0, killed: false },
      }),
    });
    assert.equal(response.status, 200);
    registration = await response.json();
    assert.equal(registration.peerId, 'peer-test');
    assert.match(registration.swarmSalt, /^[0-9a-f]{32}$/);
    assert.match(registration.token, /^[0-9a-f]{48}$/);
    assert.equal(registration.mode, 'virtual');
  });

  it('rejects heartbeats with a forged token', async () => {
    const response = await fetch(`${base}/api/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peerId: 'peer-test', token: 'f'.repeat(48) }),
    });
    assert.equal(response.status, 401);
  });

  it('accepts an authenticated heartbeat that reports a bitfield', async () => {
    const buffer = generateBuffer(400 * 1024, 11);
    const chunks = chunkBuffer(buffer);
    const core = buildManifest({
      name: 'demo.bin',
      size: buffer.length,
      fileHash: sha256Hex(buffer),
      chunks,
    });
    ctx.core = core;
    ctx.buffer = buffer;

    const keys = security.deriveSessionKeys(PIN, registration.swarmSalt);
    const manifest = {
      ...core,
      signature: security.signPayload(keys.macKey, core),
      ownerPeerId: 'peer-test',
      createdAt: Date.now(),
    };

    const heartbeat = await fetch(`${base}/api/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        peerId: 'peer-test',
        token: registration.token,
        totals: { uploadedBytes: 0, downloadedBytes: 0 },
        files: { [core.fileId]: core.chunks.map((c) => c.i) },
        library: [{ name: 'demo.bin', size: buffer.length }],
      }),
    });
    assert.equal(heartbeat.status, 200);
    assert.equal((await heartbeat.json()).ok, true);

    ctx.manifest = manifest;
    ctx.keys = keys;
  });

  it('accepts a correctly signed manifest and rejects tampered ones', async () => {
    const body = { peerId: 'peer-test', token: registration.token, manifest: ctx.manifest };
    const ok = await fetch(`${base}/api/announce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).fileId, ctx.core.fileId);

    const badSignature = await fetch(`${base}/api/announce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, manifest: { ...ctx.manifest, signature: 'a'.repeat(64) } }),
    });
    assert.equal(badSignature.status, 400);

    const tampered = {
      ...ctx.manifest,
      chunks: ctx.manifest.chunks.map((chunk, index) =>
        index === 0 ? { ...chunk, hash: sha256Hex(Buffer.from('tampered')) } : chunk
      ),
    };
    const tamperedResponse = await fetch(`${base}/api/announce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, manifest: tampered }),
    });
    assert.equal(tamperedResponse.status, 400);
    assert.match((await tamperedResponse.json()).error, /signature/i);
  });

  it('lists the announced file with its seeder after the bitfield heartbeat', async () => {
    const state = await trackerState(port, PIN);
    assert.equal(state.proto, '4.0.0');
    assert.ok(Array.isArray(state.peers));
    const file = state.files.find((f) => f.fileId === ctx.core.fileId);
    assert.ok(file, 'announced file should be listed');
    assert.equal(file.name, 'demo.bin');
    assert.deepEqual(file.seeders, ['peer-test']);
    assert.ok(state.counts.rejected >= 3);
  });

  it('fails a job gracefully when the target peer has no socket', async () => {
    const result = await trackerPost(port, PIN, '/api/jobs', {
      fileId: ctx.core.fileId,
      leecherIds: ['peer-test'],
    });
    assert.equal(result.jobs.length, 1);
    assert.equal(result.jobs[0].status, 'failed');
    assert.match(result.jobs[0].error, /not connected/);
  });

  it('404s unknown files, peers and jobs', async () => {
    const error404 = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-room-pin': PIN },
      body: JSON.stringify({ fileId: 'does-not-exist' }),
    });
    assert.equal(error404.status, 404);

    const ghost = await fetch(`${base}/api/control/node/ghost`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-room-pin': PIN },
      body: JSON.stringify({ latencyMs: 10 }),
    });
    assert.equal(ghost.status, 404);
  });

  it('applies simulator state optimistically and echoes it back', async () => {
    const result = await trackerPost(port, PIN, '/api/control/node/peer-test', {
      batteryPercent: 12,
      powerProfile: 'battery',
      latencyMs: 40,
      bandwidthKBps: 2048,
      corruptPercent: 5,
      killed: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.sim.batteryPercent, 12);
    assert.equal(result.sim.powerProfile, 'battery');
    assert.equal(result.sim.corruptPercent, 5);
    assert.equal(result.status, 'killed');

    const state = await trackerState(port, PIN);
    const peer = state.peers.find((p) => p.id === 'peer-test');
    assert.equal(peer.status, 'killed');
    // restored for later assertions
    await trackerPost(port, PIN, '/api/control/node/peer-test', { killed: false, corruptPercent: 0 });
  });

  it('runs benchmark A and B from the dashboard API', async () => {
    const byteShift = await fetch(`${base}/api/benchmark/byte-shift?sizeMB=4`, {
      headers: { 'x-room-pin': PIN },
    });
    assert.equal(byteShift.status, 200);
    const benchA = await byteShift.json();
    assert.equal(benchA.kind, 'byte-shift');
    assert.equal(benchA.fixed.reusePercent, 0);
    assert.ok(benchA.fastcdc.reusePercent > 50);

    const battery = await fetch(`${base}/api/benchmark/battery`, { headers: { 'x-room-pin': PIN } });
    assert.equal(battery.status, 200);
    const benchB = await battery.json();
    assert.equal(benchB.timeline.length, 12);
  });

  it('refuses a chaos audit without a real swarm', async () => {
    const response = await fetch(`${base}/api/benchmark/chaos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-room-pin': PIN },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 200);
    const { runId } = await response.json();
    const run = await waitFor(
      async () => {
        const result = await fetch(`${base}/api/benchmark/chaos/${runId}`, { headers: { 'x-room-pin': PIN } });
        const json = await result.json();
        return json.status !== 'running' ? json : null;
      },
      { timeout: 30000, label: 'chaos run to finish' }
    );
    assert.equal(run.status, 'failed');
    assert.match(run.result.reason, /at least 3 online peers/);
  });

  it('persists signed manifests to the atomic state file (per room)', async () => {
    await waitFor(
      () => {
        try {
          const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          const room = raw.rooms && raw.rooms[PIN];
          return Boolean(room && room.files && room.files[ctx.core.fileId]);
        } catch (err) {
          return false;
        }
      },
      { timeout: 5000, label: 'state file flush' }
    );
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(raw.rooms, 'state file is room-scoped');
    assert.ok(raw.rooms[PIN].swarmSalt, 'each room owns its swarm salt');
    assert.equal(raw.rooms[PIN].files[ctx.core.fileId].name, 'demo.bin');
    assert.equal(raw.files, undefined, 'no flat legacy fields are written');
  });
});
