'use strict';

require('../helpers/env');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { tmpDir, getFreePort, startTracker, stopProcess } = require('../helpers/harness');
const { buildManifest, chunkBuffer, sha256Hex, chunkProfileFor } = require('../../shared/fastcdc');
const security = require('../../shared/security');
const { generateBuffer } = require('../../scripts/benchmark-runner');

const PIN = '740002';

/**
 * A room keeps every manifest, so a second upload of an edited document must
 * show up as v2 of v1 — with the amount of data the swarm did not re-send —
 * and stay visible to anyone who joins later.
 */
describe('file versions inside a room', () => {
  let tracker;
  let port;
  let base;
  let keys;
  let peer;

  const post = async (route, body) => {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-room-pin': PIN },
      body: JSON.stringify(body || {}),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };

  const get = async (route) => {
    const response = await fetch(`${base}${route}`, { headers: { 'x-room-pin': PIN } });
    return { status: response.status, data: await response.json().catch(() => null) };
  };

  // Mirrors the peer: chunks are scaled to the file size, so KB files are
  // not one giant chunk.
  const announce = async (buffer, name) => {
    const manifestCore = buildManifest({
      name,
      size: buffer.length,
      fileHash: sha256Hex(buffer),
      chunks: chunkBuffer(buffer, { adaptive: true }),
      chunker: chunkProfileFor(buffer.length).tag,
    });
    const manifest = {
      ...manifestCore,
      signature: security.signPayload(keys.macKey, manifestCore),
      ownerPeerId: 'publisher',
      createdAt: Date.now(),
    };
    const reply = await post('/api/announce', { peerId: 'publisher', token: peer.token, manifest });
    assert.equal(reply.status, 200, JSON.stringify(reply.data));
    return manifestCore;
  };

  before(async () => {
    port = await getFreePort();
    tracker = await startTracker({
      port,
      pin: PIN,
      stateFile: path.join(tmpDir('p2p-versions-'), 'state.json'),
    });
    base = `http://127.0.0.1:${port}`;

    const registered = await post('/api/register', {
      pin: PIN,
      peerId: 'publisher',
      name: 'Publisher',
      port: 5201,
      mode: 'virtual',
      isVirtual: true,
    });
    assert.equal(registered.status, 200, JSON.stringify(registered.data));
    peer = registered.data;
    keys = security.deriveSessionKeys(PIN, registered.data.swarmSalt);
  });

  after(async () => {
    await stopProcess(tracker);
  });

  it('records v2 as an expansion of v1 with the saved amount', async () => {
    const v1Bytes = generateBuffer(8 * 1024 * 1024, 5);
    const v2Bytes = Buffer.concat([Buffer.from('revised chapter one\n'), v1Bytes]);

    const v1 = await announce(v1Bytes, 'thesis_v1.bin');
    const v2 = await announce(v2Bytes, 'thesis_v2.bin');

    const state = await get('/api/state');
    assert.equal(state.status, 200);
    assert.equal(state.data.files.length, 2);

    const summary = state.data.files.find((file) => file.fileId === v2.fileId);
    assert.ok(summary, 'v2 is listed in the room');
    assert.equal(summary.version, 2);
    assert.equal(summary.baseName, 'thesis.bin');
    assert.equal(summary.parentFileId, v1.fileId);
    assert.equal(summary.parentName, 'thesis_v1.bin');
    assert.ok(summary.savedBytes > 0, 'some bytes came from v1');
    assert.ok(summary.savedPercent > 50, `expected a large reuse, saw ${summary.savedPercent}%`);
    assert.equal(summary.latest, true);
    assert.equal(summary.superseded, false);

    const older = state.data.files.find((file) => file.fileId === v1.fileId);
    assert.equal(older.version, 1);
    assert.equal(older.superseded, true);

    assert.equal(state.data.versions.length, 1);
    assert.equal(state.data.versions[0].latestFileId, v2.fileId);
    assert.deepEqual(
      state.data.versions[0].versions.map((entry) => entry.version),
      [1, 2],
      'a late joiner sees both revisions'
    );

    const manifest = await get(`/api/manifest/${v1.fileId}`);
    assert.equal(manifest.status, 200, 'v1 stays downloadable from the room');
  });

  it('measures reuse for a KB-sized file, not only for multi-MB ones', async () => {
    const v1Bytes = generateBuffer(48 * 1024, 77);
    const v2Bytes = Buffer.from(v1Bytes);
    v2Bytes.write('chapter two adds a paragraph of new text', 12 * 1024);

    await announce(v1Bytes, 'notes_v1.txt');
    const v2 = await announce(v2Bytes, 'notes_v2.txt');

    const state = await get('/api/state');
    const summary = state.data.files.find((file) => file.fileId === v2.fileId);
    assert.ok(summary.chunkCount > 4, `expected several small chunks, got ${summary.chunkCount}`);
    assert.equal(summary.version, 2);
    assert.equal(summary.parentName, 'notes_v1.txt');
    assert.ok(summary.savedBytes > 30 * 1024, `only ${summary.savedBytes} B were counted as reusable`);
    assert.ok(summary.savedBytes < v2Bytes.length, 'the edited chunk is still transferred');
    assert.ok(summary.savedPercent > 50, `saved ${summary.savedPercent}%`);
    assert.equal(summary.totalChunks, summary.chunkCount, 'every chunk is accounted for');
  });

  it('recognises a revision whose file name changed completely', async () => {
    const v1Bytes = generateBuffer(64 * 1024, 88);
    const v2Bytes = Buffer.from(v1Bytes);
    v2Bytes.write('an appendix added in the renamed copy', 30 * 1024);

    const v1 = await announce(v1Bytes, 'budget_draft.txt');
    const v2 = await announce(v2Bytes, 'final_budget_2026.txt');

    const state = await get('/api/state');
    const summary = state.data.files.find((file) => file.fileId === v2.fileId);
    assert.equal(summary.parentFileId, v1.fileId);
    assert.equal(summary.parentName, 'budget_draft.txt');
    assert.equal(summary.matchKind, 'content');
    assert.ok(summary.savedBytes > 30 * 1024, `only ${summary.savedBytes} B reused`);

    const group = state.data.versions.find((entry) =>
      entry.versions.some((version) => version.fileId === v2.fileId)
    );
    assert.ok(group, 'the renamed revision is listed in the history');
    assert.ok(group.versions.some((version) => version.fileId === v1.fileId));
  });

  it('keeps lineage when the same file name is re-announced', async () => {
    const v1Bytes = generateBuffer(6 * 1024 * 1024, 9);
    const v2Bytes = Buffer.concat([Buffer.from('appendix\n'), v1Bytes]);

    const first = await announce(v1Bytes, 'handbook.bin');
    const second = await announce(v2Bytes, 'handbook.bin');
    assert.notEqual(first.fileId, second.fileId);

    const state = await get('/api/state');
    const summary = state.data.files.find((file) => file.fileId === second.fileId);
    assert.equal(summary.version, 2);
    assert.equal(summary.parentFileId, first.fileId);
    assert.ok(summary.savedPercent > 50);
  });
});
