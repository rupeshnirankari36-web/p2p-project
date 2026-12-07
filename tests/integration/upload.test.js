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
  startPeer,
  stopProcess,
  trackerState,
  waitFor,
} = require('../helpers/harness');
const { generateBuffer } = require('../../scripts/benchmark-runner');

const PIN = '760003';

/**
 * The dashboard streams drops through the tracker into a peer's library.
 * Large files used to die mid-transfer ("HTTP error") because both the
 * fetch() proxy and Node's default request timeout cut the stream after
 * five minutes. This exercises the streaming path end to end.
 */
describe('large library upload', () => {
  let tracker;
  let peer;
  let trackerPort;
  let peerPort;
  let sandbox;
  let base;

  before(async () => {
    trackerPort = await getFreePort();
    peerPort = await getFreePort();
    tracker = await startTracker({
      port: trackerPort,
      pin: PIN,
      stateFile: path.join(tmpDir('p2p-upload-'), 'state.json'),
    });
    sandbox = path.join(tmpDir('p2p-upload-peer-'), 'peer');
    peer = await startPeer({
      port: peerPort,
      pin: PIN,
      trackerPort,
      id: 'uploader',
      name: 'Uploader',
      sandbox,
    });
    base = `http://127.0.0.1:${trackerPort}`;
  });

  after(async () => {
    await stopProcess(peer);
    await stopProcess(tracker);
  });

  it('streams a 12 MB drop into the library and shares it', async () => {
    const bytes = generateBuffer(12 * 1024 * 1024, 44);
    const url = `${base}/api/peers/uploader/upload?name=${encodeURIComponent('BigReport_v1.bin')}&share=true`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'x-room-pin': PIN, 'content-type': 'application/octet-stream' },
      body: bytes,
    });
    const reply = await response.json().catch(() => null);

    assert.equal(response.status, 200, JSON.stringify(reply));
    assert.equal(reply.ok, true);
    assert.equal(reply.via, 'http');
    assert.equal(reply.size, bytes.length);
    assert.ok(reply.shared && reply.shared.fileId, 'the upload was chunked and announced');

    const stored = fs.readFileSync(path.join(sandbox, 'library', 'BigReport_v1.bin'));
    assert.equal(stored.length, bytes.length);
    assert.ok(stored.equals(bytes), 'the library copy is byte-identical');

    const state = await waitFor(
      async () => {
        const snapshot = await trackerState(trackerPort, PIN);
        return snapshot.files.find((file) => file.name === 'BigReport_v1.bin') ? snapshot : null;
      },
      { label: 'announced upload' }
    );
    const file = state.files.find((entry) => entry.name === 'BigReport_v1.bin');
    assert.equal(file.size, bytes.length);
    assert.ok(file.chunkCount > 1, 'the 12 MB file was split into FastCDC chunks');
    assert.equal(file.version, 1);
    assert.equal(file.parentFileId, null);
  });

  it('rejects a drop that names no target file', async () => {
    const response = await fetch(`${base}/api/peers/uploader/upload`, {
      method: 'POST',
      headers: { 'x-room-pin': PIN, 'content-type': 'application/octet-stream' },
      body: Buffer.from('x'),
    });
    assert.equal(response.status, 400);
  });
});
