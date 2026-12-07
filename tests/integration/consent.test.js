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
  waitFor,
  trackerState,
  trackerPost,
} = require('../helpers/harness');

const PIN = '990011';

/**
 * Receiver consent is enforced, not decorative: a peer started with
 * --require-approval must not receive a single byte until its transfer
 * request is allowed. The decisions are allow-once, remember-the-sender,
 * trust-the-room, and deny; a denied or expired request never dispatches.
 */
describe('receiver approves incoming transfers', () => {
  let tracker;
  let sender;
  let receiver;
  let port;
  let base;
  let senderSandbox;

  const upload = async (name, bytes) => {
    const response = await fetch(
      `${base}/api/peers/sender/upload?name=${encodeURIComponent(name)}&share=true`,
      {
        method: 'POST',
        headers: { 'x-room-pin': PIN, 'content-type': 'application/octet-stream' },
        body: bytes,
      }
    );
    const reply = await response.json().catch(() => null);
    assert.equal(response.status, 200, JSON.stringify(reply));
    return waitFor(
      async () => {
        const state = await trackerState(port, PIN);
        return state.files.find((file) => file.name === name) || null;
      },
      { timeout: 30000, label: `${name} announced` }
    );
  };

  const send = (file, leecherId) =>
    trackerPost(port, PIN, '/api/jobs', { fileId: file.fileId, leecherIds: [leecherId] });

  before(async () => {
    port = await getFreePort();
    const senderPort = await getFreePort();
    const receiverPort = await getFreePort();
    const root = tmpDir('p2p-consent-');
    senderSandbox = path.join(root, 'sender');
    tracker = await startTracker({ port, pin: PIN, stateFile: path.join(root, 'state.json') });
    sender = await startPeer({
      port: senderPort,
      pin: PIN,
      trackerPort: port,
      id: 'sender',
      name: 'Sender',
      sandbox: senderSandbox,
    });
    receiver = await startPeer({
      port: receiverPort,
      pin: PIN,
      trackerPort: port,
      id: 'receiver',
      name: 'Receiver',
      sandbox: path.join(root, 'receiver'),
      extraArgs: ['--require-approval'],
    });
    base = `http://127.0.0.1:${port}`;
    await waitFor(
      async () => {
        const state = await trackerState(port, PIN);
        const ids = state.peers.filter((peer) => peer.status === 'online').map((peer) => peer.id);
        return ids.includes('sender') && ids.includes('receiver');
      },
      { timeout: 30000, label: 'both peers online' }
    );
  });

  after(async () => {
    await stopProcess(receiver);
    await stopProcess(sender);
    await stopProcess(tracker);
  });

  it('holds the transfer until the receiver allows it once', async () => {
    const file = await upload('consent_a.txt', Buffer.from('a'.repeat(20 * 1024)));
    const reply = await send(file, 'receiver');

    assert.equal(reply.jobs.length, 0, 'nothing is dispatched before consent');
    assert.equal(reply.requests.length, 1);
    const request = reply.requests[0];
    assert.equal(request.status, 'pending');
    assert.equal(request.toPeerId, 'receiver');
    assert.equal(request.fromPeerId, 'sender');
    assert.equal(request.newBytes, file.size, 'the receiver holds none of it yet');

    const state = await trackerState(port, PIN);
    assert.equal(state.requests.filter((entry) => entry.id === request.id).length, 1);
    assert.ok(
      state.audit.some((entry) => entry.type === 'transfer.requested'),
      'the request is in the security audit trail'
    );

    const allowed = await trackerPost(port, PIN, `/api/requests/${request.id}`, { decision: 'allow' });
    assert.equal(allowed.request.status, 'allowed');
    assert.ok(allowed.job && allowed.job.status === 'running');

    const job = await waitFor(
      async () => {
        const snapshot = await trackerState(port, PIN);
        const current = snapshot.jobs.find((entry) => entry.id === allowed.job.id);
        return current && ['completed', 'failed'].includes(current.status) ? current : null;
      },
      { timeout: 60000, label: 'approved transfer completion' }
    );
    assert.equal(job.status, 'completed', `job failed: ${job.error}`);
    assert.equal(job.sha256Ok, true);

    const assembled = path.join(
      path.dirname(senderSandbox),
      'receiver',
      'downloads',
      'consent_a.txt'
    );
    assert.equal(fs.existsSync(assembled), true, 'the receiver only got the file after allowing it');
  });

  it('denies a transfer without dispatching anything', async () => {
    const file = await upload('consent_b.txt', Buffer.from('b'.repeat(16 * 1024)));
    const before = await trackerState(port, PIN);
    const reply = await send(file, 'receiver');
    assert.equal(reply.requests.length, 1);

    const denied = await trackerPost(port, PIN, `/api/requests/${reply.requests[0].id}`, {
      decision: 'deny',
    });
    assert.equal(denied.request.status, 'denied');
    assert.equal(denied.job, undefined);

    const after = await trackerState(port, PIN);
    assert.equal(after.jobs.length, before.jobs.length, 'no job was created for a denied transfer');
  });

  it('remembers a sender and stops asking for the next file from it', async () => {
    const file = await upload('consent_c.txt', Buffer.from('c'.repeat(12 * 1024)));
    const reply = await send(file, 'receiver');
    assert.equal(reply.requests.length, 1);

    const allowed = await trackerPost(port, PIN, `/api/requests/${reply.requests[0].id}`, {
      decision: 'allow-sender',
    });
    assert.equal(allowed.request.status, 'allowed');

    await waitFor(
      async () => {
        const snapshot = await trackerState(port, PIN);
        const peer = snapshot.peers.find((entry) => entry.id === 'receiver');
        return (peer.trustedSenders || []).includes('sender');
      },
      { timeout: 15000, label: 'sender remembered as trusted' }
    );

    // A different file from the same peer: policy already covers it.
    const next = await upload('consent_d.txt', Buffer.from('d'.repeat(10 * 1024)));
    const auto = await send(next, 'receiver');
    assert.equal(auto.requests.length, 0, 'no prompt for a trusted sender');
    assert.equal(auto.jobs.length, 1, 'the transfer starts immediately');
  });
});
