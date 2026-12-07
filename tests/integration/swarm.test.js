'use strict';

require('../helpers/env');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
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
  sleep,
} = require('../helpers/harness');
const { ensureDatasets, writeDatasetBlock } = require('../../scripts/make-datasets');

const PIN = '112233';

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

describe('virtual swarm end-to-end', () => {
  const peers = [];
  let tracker;
  let port;
  let root;
  let datasets;

  before(async () => {
    root = tmpDir('p2p-swarm-e2e-');
    // 32 MB matches the Virtual Lab default: at this size FastCDC's
    // anti-byte-shift reuse is ~98%, which is what the blueprint claims.
    datasets = ensureDatasets({ dir: path.join(root, 'datasets'), sizeMB: 32 });
    port = await getFreePort();
    tracker = await startTracker({ port, pin: PIN, stateFile: path.join(root, 'state.json') });

    const sandbox = (id) => {
      const dir = path.join(root, id);
      fs.mkdirSync(path.join(dir, 'library'), { recursive: true });
      return dir;
    };

    const sandbox1 = sandbox('peer-01');
    const sandbox2 = sandbox('peer-02');
    const sandbox3 = sandbox('peer-03');
    const sandbox4 = sandbox('peer-04');

    fs.copyFileSync(datasets.v1, path.join(sandbox1, 'library', 'Dataset_v1.bin'));
    fs.copyFileSync(datasets.v1, path.join(sandbox2, 'library', 'Dataset_v1.bin'));
    fs.copyFileSync(datasets.v2, path.join(sandbox4, 'library', 'Dataset_v2.bin'));
    writeDatasetBlock(path.join(sandbox4, 'library', 'relay-test.bin'), 4 * 1024 * 1024, 777001);

    const definitions = [
      { id: 'peer-01', sandbox: sandbox1, autoShare: 'Dataset_v1.bin' },
      { id: 'peer-02', sandbox: sandbox2, autoShare: 'Dataset_v1.bin' },
      { id: 'peer-03', sandbox: sandbox3 },
      { id: 'peer-04', sandbox: sandbox4, autoShare: 'Dataset_v2.bin' },
    ];

    for (const definition of definitions) {
      const peerPort = await getFreePort();
      const proc = await startPeer({
        port: peerPort,
        pin: PIN,
        trackerPort: port,
        id: definition.id,
        name: definition.id.toUpperCase(),
        sandbox: definition.sandbox,
        autoShare: definition.autoShare,
      });
      peers.push(proc);
    }

    // Wait for the two replicated seeders + the byte-shifted variant.
    await waitFor(
      async () => {
        const state = await trackerState(port, PIN);
        const online = state.peers.filter((p) => p.status === 'online');
        const v1 = state.files.find((f) => f.name === 'Dataset_v1.bin');
        const v2 = state.files.find((f) => f.name === 'Dataset_v2.bin');
        return (
          online.length === 4 &&
          v1 && v1.seeders.length === 2 &&
          v2 && v2.seeders.length === 1
        );
      },
      { timeout: 120000, interval: 300, label: 'swarm ready (4 peers, v1 x2 seeders, v2 x1)' }
    );

    // Announce the small relay-test.bin from peer-04 only.
    await trackerPost(port, PIN, '/api/control/node/peer-04', {
      action: 'share',
      file: 'relay-test.bin',
    });
    await waitFor(
      async () => {
        const state = await trackerState(port, PIN);
        const file = state.files.find((f) => f.name === 'relay-test.bin');
        return file && file.seeders.length === 1;
      },
      { timeout: 60000, interval: 300, label: 'relay-test.bin announced' }
    );
  });

  after(async () => {
    for (const peer of peers) await stopProcess(peer);
    await stopProcess(tracker);
  });

  it('detects a killed seeder and completes the transfer from the survivor', async () => {
    await trackerPost(port, PIN, '/api/control/node/peer-01', { killed: true });
    await waitFor(
      async () => {
        const state = await trackerState(port, PIN);
        const peer = state.peers.find((p) => p.id === 'peer-01');
        return peer && peer.status === 'killed';
      },
      { timeout: 15000, label: 'peer-01 marked killed' }
    );

    const state = await trackerState(port, PIN);
    const v1 = state.files.find((f) => f.name === 'Dataset_v1.bin');
    const { jobs } = await trackerPost(port, PIN, '/api/jobs', {
      fileId: v1.fileId,
      leecherIds: ['peer-03'],
    });
    assert.equal(jobs.length, 1);

    const job = await waitFor(
      async () => {
        const snapshot = await trackerState(port, PIN);
        const current = snapshot.jobs.find((j) => j.id === jobs[0].id);
        return current && ['completed', 'failed'].includes(current.status) ? current : null;
      },
      { timeout: 90000, interval: 300, label: 'v1 transfer completion' }
    );

    assert.equal(job.status, 'completed', `job failed: ${job.error}`);
    assert.equal(job.sha256Ok, true);
    assert.ok(job.chunksDone === job.chunksTotal);
    assert.ok(job.servedBy['peer-02'] > 0, 'surviving seeder must serve chunks');
    assert.equal(job.servedBy['peer-01'], undefined, 'killed seeder must not serve chunks');
    assert.ok(job.via.direct > 0, 'direct TCP path must be used on localhost');

    const assembled = path.join(root, 'peer-03', 'downloads', 'Dataset_v1.bin');
    assert.equal(fs.existsSync(assembled), true);
    assert.equal(sha256File(assembled), sha256File(datasets.v1));
  });

  it('downloads the byte-shifted dataset with >= 90% delta savings', async () => {
    await trackerPost(port, PIN, '/api/control/node/peer-01', { killed: false });
    await sleep(400);

    const state = await trackerState(port, PIN);
    const v2 = state.files.find((f) => f.name === 'Dataset_v2.bin');
    const { jobs } = await trackerPost(port, PIN, '/api/jobs', {
      fileId: v2.fileId,
      leecherIds: ['peer-03'],
    });

    const job = await waitFor(
      async () => {
        const snapshot = await trackerState(port, PIN);
        const current = snapshot.jobs.find((j) => j.id === jobs[0].id);
        return current && ['completed', 'failed'].includes(current.status) ? current : null;
      },
      { timeout: 90000, interval: 300, label: 'v2 delta transfer' }
    );

    assert.equal(job.status, 'completed', `job failed: ${job.error}`);
    assert.equal(job.sha256Ok, true);
    assert.ok(
      job.savingsPercent >= 90,
      `expected >= 90% delta savings on the byte-shifted file, got ${job.savingsPercent}%`
    );
    assert.ok(
      job.dedupBytes / job.bytesTotal >= 0.95,
      `expected >= 95% of bytes to come from existing chunks, got ${((job.dedupBytes / job.bytesTotal) * 100).toFixed(1)}%`
    );

    const assembled = path.join(root, 'peer-03', 'downloads', 'Dataset_v2.bin');
    assert.equal(sha256File(assembled), sha256File(datasets.v2));
  });

  it('falls back to the tracker WebSocket relay when direct ports time out', async () => {
    const before = await trackerState(port, PIN);
    const relayFile = before.files.find((f) => f.name === 'relay-test.bin');
    assert.ok(relayFile);

    // 1800 ms > 1500 ms direct-connect timeout -> direct fails, relay wins.
    await trackerPost(port, PIN, '/api/control/node/peer-04', { latencyMs: 1800 });

    const { jobs } = await trackerPost(port, PIN, '/api/jobs', {
      fileId: relayFile.fileId,
      leecherIds: ['peer-03'],
    });

    const job = await waitFor(
      async () => {
        const snapshot = await trackerState(port, PIN);
        const current = snapshot.jobs.find((j) => j.id === jobs[0].id);
        return current && ['completed', 'failed'].includes(current.status) ? current : null;
      },
      { timeout: 120000, interval: 300, label: 'relayed transfer' }
    );

    await trackerPost(port, PIN, '/api/control/node/peer-04', { latencyMs: 0 });

    assert.equal(job.status, 'completed', `job failed: ${job.error}`);
    assert.equal(job.sha256Ok, true);
    assert.ok(job.via.relay > 0, 'expected the relay fallback to carry chunks');
    const relayPackets = (await trackerState(port, PIN)).packets.filter((p) => p.via === 'relay');
    assert.ok(relayPackets.length > 0, 'relay packets should be visible to the visualizer');
    assert.equal(
      sha256File(path.join(root, 'peer-03', 'downloads', 'relay-test.bin')),
      sha256File(path.join(root, 'peer-04', 'library', 'relay-test.bin'))
    );
  });

  it('reports swarm health, S-scores and chunk accounting to the dashboard', async () => {
    const state = await trackerState(port, PIN);
    assert.ok(state.peers.length >= 4);
    for (const peer of state.peers) {
      assert.equal(typeof peer.sScore, 'number');
      assert.ok(peer.health && typeof peer.health.state === 'string');
      assert.ok(peer.totals.downloadedBytes >= 0);
    }
    const seeder = state.peers.find((p) => p.id === 'peer-02');
    assert.ok(seeder.totals.uploadedBytes > 0, 'seeders must account for uploaded bytes');
    assert.ok(state.counts.downloadedBytes > 0 || state.counts.uploadedBytes > 0);
    assert.ok(state.packets.length > 0, 'packet beams feed the topology visualizer');
  });
});
