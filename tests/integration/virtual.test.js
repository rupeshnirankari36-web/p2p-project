'use strict';

require('../helpers/env');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  tmpDir,
  getFreePort,
  startTracker,
  stopProcess,
  trackerState,
  trackerPost,
  waitFor,
} = require('../helpers/harness');

const PIN = '750001';

/**
 * Virtual PCs belong to the host and must work outside the Virtual Lab too:
 * Ethernet, Wi-Fi and tunnel modes all run the same tracker. Adding one
 * starts a real peer process that registers with the room; removing it takes
 * the peer out of the room immediately.
 */
describe('virtual PCs in a room', () => {
  let tracker;
  let port;
  let sandboxRoot;

  before(async () => {
    port = await getFreePort();
    sandboxRoot = path.join(tmpDir('p2p-virtual-'), 'auto');
    tracker = await startTracker({
      port,
      pin: PIN,
      stateFile: path.join(tmpDir('p2p-virtual-state-'), 'state.json'),
      extraArgs: ['--virtual-sandbox', sandboxRoot],
    });
  });

  after(async () => {
    await stopProcess(tracker);
  });

  it('spawns a virtual PC that joins the room as a normal peer', async () => {
    const reply = await trackerPost(port, PIN, '/api/virtual/spawn', {});
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.match(reply.node.id, /^virtual-\d+$/);
    assert.equal(reply.node.status, 'running');
    assert.ok(reply.node.sandbox.startsWith(sandboxRoot), 'each PC gets its own sandbox');

    const state = await waitFor(
      async () => {
        const snapshot = await trackerState(port, PIN);
        return snapshot.peers.find((peer) => peer.id === reply.node.id) ? snapshot : null;
      },
      { label: 'virtual peer registration' }
    );

    const peer = state.peers.find((entry) => entry.id === reply.node.id);
    assert.equal(peer.isVirtual, true);
    assert.equal(state.hostControls, true, 'loopback requests are host controls');
    assert.equal(state.virtualNodes.length, 1);
    assert.equal(state.virtualNodes[0].id, reply.node.id);
  });

  it('removes a virtual PC from the room on request', async () => {
    const state = await trackerState(port, PIN);
    const id = state.virtualNodes[0].id;

    const killed = await trackerPost(port, PIN, `/api/virtual/${id}/kill`, {});
    assert.equal(killed.ok, true);

    const after = await trackerState(port, PIN);
    assert.equal(after.virtualNodes.length, 0);
    assert.ok(!after.peers.some((peer) => peer.id === id), 'the peer left the room with its process');
  });

  it('404s an unknown virtual PC', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/virtual/virtual-99/kill`, {
      method: 'POST',
      headers: { 'x-room-pin': PIN, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 404);
  });
});
