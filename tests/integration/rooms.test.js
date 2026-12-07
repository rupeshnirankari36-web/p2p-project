'use strict';

require('../helpers/env');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { tmpDir, getFreePort, startTracker, stopProcess } = require('../helpers/harness');
const { buildManifest, chunkBuffer, sha256Hex } = require('../../shared/fastcdc');
const security = require('../../shared/security');
const { generateBuffer } = require('../../scripts/benchmark-runner');

const DEFAULT_PIN = '700001';

/**
 * Rooms are the sharing unit: a 6-digit code owns its peers, files, jobs and
 * its own swarm salt. These tests start one tracker and prove that two rooms
 * on it cannot see — or forge — each other's traffic.
 */
describe('rooms', () => {
  let tracker;
  let port;
  let base;
  const rooms = {};

  const post = async (route, body, pin) => {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(pin ? { 'x-room-pin': pin } : {}) },
      body: JSON.stringify(body || {}),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };

  const get = async (route, pin) => {
    const response = await fetch(`${base}${route}`, { headers: pin ? { 'x-room-pin': pin } : {} });
    return { status: response.status, data: await response.json().catch(() => null) };
  };

  const register = async (pin, peerId) => {
    const result = await post(
      '/api/register',
      {
        pin,
        peerId,
        name: peerId.toUpperCase(),
        port: 5200,
        mode: 'virtual',
        isVirtual: true,
        vitals: { cpuPercent: 10, ramPercent: 20, batteryPercent: 100, hasBattery: false },
      },
      pin
    );
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data;
  };

  before(async () => {
    port = await getFreePort();
    tracker = await startTracker({
      port,
      pin: DEFAULT_PIN,
      stateFile: path.join(tmpDir('p2p-rooms-'), 'state.json'),
    });
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await stopProcess(tracker);
  });

  it('creates a room with a random code and a LAN join link', async () => {
    const created = await post('/api/rooms', {});
    assert.equal(created.status, 200);
    assert.match(created.data.pin, /^\d{6}$/);
    assert.equal(created.data.mode, 'virtual');
    assert.ok(Array.isArray(created.data.join.lan));
    rooms.a = created.data.pin;
  });

  it('creates a room with a chosen code and refuses duplicates', async () => {
    const created = await post('/api/rooms', { pin: '733331' });
    assert.equal(created.status, 200);
    assert.equal(created.data.pin, '733331');
    rooms.b = created.data.pin;

    const duplicate = await post('/api/rooms', { pin: '733331' });
    assert.equal(duplicate.status, 409);

    const badFormat = await post('/api/rooms', { pin: '12ab34' });
    assert.equal(badFormat.status, 400);
  });

  it('404s an unknown room and 401s its API', async () => {
    const unknown = await get('/api/rooms/909090');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.data.exists, false);

    const state = await get('/api/state', '909090');
    assert.equal(state.status, 401);
    assert.equal(state.data.roomMissing, true);
  });

  it('keeps peers isolated per room', async () => {
    const a = await register(rooms.a, 'peer-a');
    const b = await register(rooms.b, 'peer-b');

    const stateA = await get('/api/state', rooms.a);
    const stateB = await get('/api/state', rooms.b);

    assert.deepEqual(stateA.data.peers.map((p) => p.id), ['peer-a']);
    assert.deepEqual(stateB.data.peers.map((p) => p.id), ['peer-b']);
    assert.equal(stateA.data.roomPin, rooms.a);
    assert.equal(stateB.data.roomPin, rooms.b);
    // Different salts -> different room keys, even for the same tracker.
    assert.notEqual(a.swarmSalt, b.swarmSalt);

    rooms.keysA = security.deriveSessionKeys(rooms.a, a.swarmSalt);
    rooms.keysB = security.deriveSessionKeys(rooms.b, b.swarmSalt);
    rooms.peerA = a;
    rooms.peerB = b;
  });

  it('keeps files and jobs isolated per room', async () => {
    const buffer = generateBuffer(300 * 1024, 21);
    const chunks = chunkBuffer(buffer);
    const core = buildManifest({ name: 'room-a.bin', size: buffer.length, fileHash: sha256Hex(buffer), chunks });
    rooms.core = core;

    const manifest = {
      ...core,
      signature: security.signPayload(rooms.keysA.macKey, core),
      ownerPeerId: 'peer-a',
      createdAt: Date.now(),
    };

    const announceA = await post('/api/announce', { peerId: 'peer-a', token: rooms.peerA.token, manifest }, rooms.a);
    assert.equal(announceA.status, 200);

    const announceB = await post('/api/announce', { peerId: 'peer-b', token: rooms.peerB.token, manifest }, rooms.b);
    assert.equal(announceB.status, 400, 'room B must reject a manifest signed with room A keys');
    assert.match(announceB.data.error, /signature/i);

    const filesB = await get('/api/files', rooms.b);
    assert.equal(filesB.data.files.length, 0, 'room B sees no files from room A');

    const manifestB = await get(`/api/manifest/${core.fileId}`, rooms.b);
    assert.equal(manifestB.status, 404);

    const jobB = await post('/api/jobs', { fileId: core.fileId }, rooms.b);
    assert.equal(jobB.status, 404, 'room B cannot dispatch a job for a room A file');

    const manifestA = await get(`/api/manifest/${core.fileId}`, rooms.a);
    assert.equal(manifestA.status, 200);
    assert.equal(manifestA.data.name, 'room-a.bin');
  });

  it('reports hosted rooms and per-room occupancy', async () => {
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.ok(health.rooms >= 3, `expected at least 3 rooms, saw ${health.rooms}`);
    assert.ok(health.peers >= 2);

    const room = await get(`/api/rooms/${rooms.a}`);
    assert.equal(room.status, 200);
    assert.equal(room.data.exists, true);
    assert.equal(room.data.peers, 1);
    assert.equal(room.data.files, 1);
  });

  it('keeps the default room (CLI --pin) joinable', async () => {
    const state = await get('/api/state', DEFAULT_PIN);
    assert.equal(state.status, 200);
    assert.equal(state.data.roomPin, DEFAULT_PIN);
  });
});
