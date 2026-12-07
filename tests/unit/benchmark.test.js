'use strict';

require('../helpers/env');

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  runByteShiftBenchmark,
  runBatteryRoutingTimeline,
  runChaosAudit,
  generateBuffer,
} = require('../../scripts/benchmark-runner');

test('benchmark A: FastCDC beats fixed blocks on a 200-byte prepend', () => {
  const result = runByteShiftBenchmark({ sizeMB: 8 });
  assert.equal(result.kind, 'byte-shift');
  assert.equal(result.insertBytes, 200);
  assert.equal(result.sizeBytes, 8 * 1024 * 1024);

  assert.equal(result.fixed.reusePercent, 0, 'rigid blocks cannot resync after a shift');
  assert.ok(result.fastcdc.reusePercent > 80, `FastCDC reuse ${result.fastcdc.reusePercent}%`);
  assert.ok(result.fastcdc.transferredPercent < result.fixed.transferredPercent);
  assert.ok(result.winFactor > 1, `win factor ${result.winFactor}`);
  assert.ok(result.fastcdc.chunkerMs > 0);
});

test('benchmark A is deterministic for the same size', () => {
  const a = runByteShiftBenchmark({ sizeMB: 4 });
  const b = runByteShiftBenchmark({ sizeMB: 4 });
  assert.equal(a.shifted.fileHash, b.shifted.fileHash);
  assert.equal(a.fastcdc.chunkCount, b.fastcdc.chunkCount);
  assert.equal(a.fixed.reusePercent, b.fixed.reusePercent);
});

test('benchmark B: seeder traffic shifts as the primary battery drains', () => {
  const result = runBatteryRoutingTimeline();
  assert.equal(result.kind, 'battery-routing');
  assert.equal(result.timeline.length, 12);
  assert.equal(result.timeline[0].chosen, 'peer-01');
  assert.ok(result.timeline.some((tick) => tick.chosen !== 'peer-01'), 'traffic must reroute');
  assert.ok(result.redirects >= 1);
  const total = Object.values(result.trafficSplit).reduce((sum, pct) => sum + pct, 0);
  assert.ok(Math.abs(total - 100) < 0.5, `traffic split sums to ${total}`);
  assert.ok(result.timeline[result.timeline.length - 1].batteries['peer-01'] < 100);
});

function fakeDriver(overrides = {}) {
  const peers = [
    { id: 'peer-01', name: 'P1', status: 'online', files: { f1: [0, 1, 2] } },
    { id: 'peer-02', name: 'P2', status: 'online', files: { f1: [0, 1, 2] } },
    { id: 'peer-03', name: 'P3', status: 'online', files: { f1: [] } },
  ];
  const files = [{ fileId: 'f1', name: 'Dataset_v1.bin', chunkCount: 3, seeders: ['peer-01', 'peer-02'] }];
  const controls = [];
  const job = {
    id: 'job-1',
    status: 'completed',
    chunksDone: 3,
    chunksTotal: 3,
    sha256Ok: true,
    corruptDetected: 2,
    servedBy: { 'peer-02': 3 },
    via: { direct: 2, relay: 1 },
  };
  return {
    controls,
    listPeers: async () => peers,
    listFiles: async () => files,
    control: async (id, patch) => {
      controls.push({ id, patch });
      return {};
    },
    heldChunks: async (peerId) => (peerId === 'peer-03' ? 0 : 3),
    resetChunks: async () => ({ removed: 3 }),
    startJob: async () => ({ id: 'job-1' }),
    getJob: async () => job,
    record: () => {},
    ...overrides,
  };
}

test('benchmark C: chaos audit passes with a live 2-seeder swarm', async () => {
  const driver = fakeDriver();
  const result = await runChaosAudit(driver, { timeoutMs: 5000 });
  assert.equal(result.status, 'passed');
  assert.ok(
    result.entries.some((entry) => /Leecher: P3/.test(entry.msg)),
    'the peer holding the fewest chunks must be chosen as leecher'
  );
  assert.equal(result.checks.zeroDataLoss, true);
  assert.equal(result.checks.sha256Verified, true);
  assert.equal(result.checks.corruptPayloadsRejected, true);
  assert.equal(result.checks.completedAfterFaults, true);
  assert.ok(result.entries.some((entry) => entry.type === 'fault'));
  assert.ok(result.entries.some((entry) => entry.type === 'verify'));
  // Faults must be restored afterwards.
  assert.ok(driver.controls.some((c) => c.patch.corruptPercent === 0));
  assert.ok(driver.controls.some((c) => c.patch.killed === false));
});

test('benchmark C refuses to run without a real swarm', async () => {
  const driver = fakeDriver({ listPeers: async () => [{ id: 'peer-01', status: 'online', files: {} }] });
  const result = await runChaosAudit(driver, { timeoutMs: 1000 });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /at least 3 online peers/);
});

test('benchmark C requires two complete seeders', async () => {
  const driver = fakeDriver({
    listFiles: async () => [{ fileId: 'f1', name: 'one-seeder.bin', chunkCount: 3, seeders: ['peer-01'] }],
  });
  const result = await runChaosAudit(driver, { timeoutMs: 1000 });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /2 complete seeders/);
});

test('generateBuffer is reproducible', () => {
  const a = generateBuffer(4096, 5);
  const b = generateBuffer(4096, 5);
  const c = generateBuffer(4096, 6);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});
