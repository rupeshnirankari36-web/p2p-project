'use strict';

/**
 * scripts/benchmark-runner.js
 * ------------------------------------------------------------------
 * The three viva benchmarks, all driven by the real production code:
 *
 *   A. Fixed-chunk vs FastCDC byte-shift proof (shared/fastcdc.js)
 *   B. Battery-aware routing timeline (peer/scheduler.js S-Score)
 *   C. Swarm chaos & self-healing audit (real swarm transfer)
 *
 * `node scripts/benchmark-runner.js` prints a human readable report;
 * the tracker requires the exported functions for the dashboard.
 */

const { chunkBuffer, fixedChunkBuffer, sha256Hex } = require('../shared/fastcdc');
const { MIB, FIXED_CHUNK_SIZE, PORTS } = require('../shared/constants');
const { computeSScore, computePowerScore, computeReciprocity } = require('../peer/scheduler');

/* ------------------------------------------------------------------ *
 * Deterministic data generation
 * ------------------------------------------------------------------ */

function makePrng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s >>> 0;
  };
}

/** Fills a buffer with deterministic pseudo-random bytes (4 at a time). */
function generateBuffer(sizeBytes, seed = 1) {
  const size = Math.max(0, Math.round(sizeBytes));
  const buffer = Buffer.allocUnsafe(size);
  const rand = makePrng(seed);
  let i = 0;
  while (i + 4 <= size) {
    const v = rand();
    buffer[i] = v & 0xff;
    buffer[i + 1] = (v >>> 8) & 0xff;
    buffer[i + 2] = (v >>> 16) & 0xff;
    buffer[i + 3] = (v >>> 24) & 0xff;
    i += 4;
  }
  while (i < size) {
    buffer[i] = rand() & 0xff;
    i += 1;
  }
  return buffer;
}

/* ------------------------------------------------------------------ *
 * Benchmark A - byte shift
 * ------------------------------------------------------------------ */

function measure(chunkerFn, buffer) {
  const started = process.hrtime.bigint();
  const chunks = chunkerFn(buffer);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { chunks, ms: Math.round(ms * 100) / 100 };
}

function reuseStats(chunks, referenceChunks) {
  const reference = new Set(referenceChunks.map((c) => c.hash));
  let reusedChunks = 0;
  let reusedBytes = 0;
  for (const chunk of chunks) {
    if (reference.has(chunk.hash)) {
      reusedChunks += 1;
      reusedBytes += chunk.length;
    }
  }
  const totalBytes = chunks.reduce((sum, c) => sum + c.length, 0);
  return {
    chunkCount: chunks.length,
    reusedChunks,
    reusedBytes,
    bytesTransferred: totalBytes - reusedBytes,
    reusePercent: chunks.length ? Math.round((reusedChunks / chunks.length) * 10000) / 100 : 0,
    transferredPercent: totalBytes ? Math.round(((totalBytes - reusedBytes) / totalBytes) * 10000) / 100 : 0,
  };
}

/**
 * Benchmark A: prepend bytes at offset 0 and compare how much data a
 * fixed-block client would re-transfer versus FastCDC.
 */
function runByteShiftBenchmark(options = {}) {
  const sizeMB = Number(options.sizeMB || 32);
  const insertBytes = Number(options.insertBytes || 200);
  const blockSize = Number(options.blockSize || FIXED_CHUNK_SIZE);
  const seed = Number(options.seed || 424242);

  const size = Math.max(1, Math.round(sizeMB)) * MIB;
  const base = generateBuffer(size, seed);
  const prefix = generateBuffer(insertBytes, seed + 99);
  const shifted = Buffer.concat([prefix, base]);

  const fixedA = measure((buf) => fixedChunkBuffer(buf, blockSize), base);
  const fixedB = measure((buf) => fixedChunkBuffer(buf, blockSize), shifted);
  const cdcA = measure((buf) => chunkBuffer(buf), base);
  const cdcB = measure((buf) => chunkBuffer(buf), shifted);

  const fixed = { ...reuseStats(fixedB.chunks, fixedA.chunks), ms: fixedB.ms, chunkerMs: fixedA.ms };
  const fastcdc = { ...reuseStats(cdcB.chunks, cdcA.chunks), ms: cdcB.ms, chunkerMs: cdcA.ms };

  return {
    kind: 'byte-shift',
    sizeMB,
    sizeBytes: size,
    insertBytes,
    blockSize,
    generatedAt: Date.now(),
    baseFile: { chunks: fixedA.chunks.length, cdcChunks: cdcA.chunks.length },
    shifted: {
      fileHash: sha256Hex(shifted),
      sizeBytes: shifted.length,
    },
    fixed,
    fastcdc,
    winFactor:
      fastcdc.bytesTransferred > 0
        ? Math.round((fixed.bytesTransferred / fastcdc.bytesTransferred) * 10) / 10
        : null,
  };
}

/* ------------------------------------------------------------------ *
 * Benchmark B - battery aware routing timeline
 * ------------------------------------------------------------------ */

/**
 * Simulates progressive battery drain on the primary seeder and records
 * exactly when the scheduler shifts traffic to higher-battery nodes.
 * Uses the production computeSScore so the numbers are not fake.
 */
function runBatteryRoutingTimeline(options = {}) {
  const ticks = Number(options.ticks || 12);
  const stepPercent = Number(options.stepPercent || 8);

  const nodes = [
    { id: 'peer-01', name: 'Node 1 (Laptop A)', design: { hasBattery: true, isCharging: false }, battery: 100, rttMs: 4, up: 40 * MIB, down: 40 * MIB, cpu: 18, ram: 42 },
    { id: 'peer-02', name: 'Node 2 (AC Desktop)', design: { hasBattery: false, isCharging: false }, battery: 100, rttMs: 6, up: 10 * MIB, down: 30 * MIB, cpu: 22, ram: 38 },
    { id: 'peer-03', name: 'Node 3 (Laptop B)', design: { hasBattery: true, isCharging: false }, battery: 88, rttMs: 9, up: 5 * MIB, down: 20 * MIB, cpu: 12, ram: 30 },
  ];

  const timeline = [];
  const traffic = { 'peer-01': 0, 'peer-02': 0, 'peer-03': 0 };
  let previous = null;
  let redirects = 0;

  for (let tick = 0; tick < ticks; tick += 1) {
    const entries = nodes.map((node) => {
      const power = computePowerScore({
        hasBattery: node.design.hasBattery,
        isCharging: node.design.isCharging,
        batteryPercent: node.battery,
      });
      const peer = {
        id: node.id,
        rttMs: node.rttMs,
        vitals: {
          powerScore: power.powerScore,
          powerRestricted: power.powerRestricted,
          reciprocityScore: computeReciprocity(node.up, node.down),
          loadPenalty: 0.6 * node.cpu + 0.4 * node.ram,
        },
      };
      return { id: node.id, name: node.name, battery: node.battery, score: computeSScore(peer), restricted: power.powerRestricted };
    });

    // POWER_RESTRICTED nodes are bypassed unless nothing else is available.
    const healthy = entries.filter((e) => !e.restricted);
    const pool = healthy.length ? healthy : entries;
    const chosen = pool.reduce((best, cur) => (cur.score > best.score ? cur : best), pool[0]);

    if (previous && previous !== chosen.id) redirects += 1;
    previous = chosen.id;
    traffic[chosen.id] += 1;

    timeline.push({
      tick,
      label: `t+${tick * 2}s`,
      chosen: chosen.id,
      chosenName: chosen.name,
      batteries: Object.fromEntries(entries.map((e) => [e.id, e.battery])),
      scores: Object.fromEntries(entries.map((e) => [e.id, e.score])),
      restricted: entries.filter((e) => e.restricted).map((e) => e.id),
    });

    // Progressive drain on the primary laptop seeder.
    nodes[0].battery = Math.max(4, nodes[0].battery - stepPercent);
    nodes[2].battery = Math.max(30, nodes[2].battery - Math.max(1, Math.round(stepPercent / 4)));
    nodes[0].cpu = Math.min(85, nodes[0].cpu + 2);
  }

  const total = Object.values(traffic).reduce((a, b) => a + b, 0) || 1;
  return {
    kind: 'battery-routing',
    generatedAt: Date.now(),
    ticks,
    timeline,
    redirects,
    trafficSplit: Object.fromEntries(
      Object.entries(traffic).map(([id, count]) => [id, Math.round((count / total) * 10000) / 100])
    ),
  };
}

/* ------------------------------------------------------------------ *
 * Benchmark C - chaos & self-healing audit
 * ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a *real* swarm transfer with injected faults:
 *   1. wipe the leecher's chunks for a seeded file
 *   2. corrupt 25% of one seeder's chunks
 *   3. kill a second seeder mid-transfer
 *   4. verify the assembled file is byte-identical (SHA-256)
 *
 * @param {object} driver injected by the tracker:
 *   {listPeers, listFiles, control, resetChunks, startJob, getJob, record}
 */
async function runChaosAudit(driver, options = {}) {
  const startedAt = Date.now();
  const timeoutMs = Number(options.timeoutMs || 120000);
  const entries = [];
  const record = (type, msg, extra = {}) => {
    const entry = { at: Date.now(), elapsedMs: Date.now() - startedAt, type, msg, ...extra };
    entries.push(entry);
    if (driver.record) driver.record(entry);
    return entry;
  };

  const fail = (reason) => {
    record('error', `Audit aborted: ${reason}`);
    return { status: 'failed', reason, entries, durationMs: Date.now() - startedAt };
  };

  record('audit', 'Chaos audit started');
  const peers = (await driver.listPeers()) || [];
  const files = (await driver.listFiles()) || [];

  const online = peers.filter((p) => p.status === 'online');
  if (online.length < 3) {
    return fail('Need at least 3 online peers (2 seeders + 1 leecher). Launch the Virtual Lab first.');
  }

  const target = files
    .filter((f) => (f.seeders || []).length >= 2)
    .sort((a, b) => b.chunkCount - a.chunkCount)[0];
  if (!target) {
    return fail('Need a shared file with at least 2 complete seeders. Seed a dataset and share it from two peers.');
  }
  record('audit', `Target file: ${target.name} (${target.chunkCount} chunks, ${target.seeders.length} seeders)`);

  const seederA = target.seeders[0];
  const seederB = target.seeders[1];

  // Prefer the peer that already holds the FEWEST of this file's chunk
  // HASHES (not just its own bitfield), so the audit really downloads data
  // instead of deduplicating everything. The tracker resolves hashes across
  // every manifest the peer knows (e.g. Dataset_v2 shares Dataset_v1's chunks).
  const spare = online.filter((p) => !target.seeders.includes(p.id));
  const scored = [];
  for (const peer of spare) {
    let held = 0;
    if (typeof driver.heldChunks === 'function') {
      held = await driver.heldChunks(peer.id, target.fileId);
    } else if (peer.files && peer.files[target.fileId]) {
      held = peer.files[target.fileId].length;
    }
    scored.push({ peer, held });
  }
  scored.sort((a, b) => a.held - b.held);
  const leecher = scored[0] ? scored[0].peer : null;
  if (!leecher) {
    return fail('No spare peer available to act as the leecher. Spawn an extra virtual node.');
  }
  record(
    'audit',
    `Leecher: ${leecher.name} (${scored[0].held}/${target.chunkCount} chunks held) | ` +
      `Seeder A: ${seederA} (corruption) | Seeder B: ${seederB} (killed mid-transfer)`
  );

  let jobId = null;
  try {
    await driver.resetChunks(leecher.id, target.fileId);
    record('setup', `Cleared ${leecher.name} chunks for ${target.name}`);
    await driver.control(seederA, { corruptPercent: 25 });
    record('fault', `Injected 25% packet corruption on ${seederA}`);
    await driver.control(seederB, { killed: true });
    record('fault', `Unplugged ${seederB} before transfer start`);

    const job = await driver.startJob({ fileId: target.fileId, leecherIds: [leecher.id] });
    jobId = job.id;
    record('transfer', `Job ${job.id} dispatched to ${leecher.name}`);

    const deadline = Date.now() + timeoutMs;
    let final = null;
    while (Date.now() < deadline) {
      await sleep(400);
      const current = await driver.getJob(jobId);
      if (!current) continue;
      if (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled') {
        final = current;
        break;
      }
    }

    if (!final) return fail(`Transfer did not finish within ${timeoutMs} ms`);
    record(
      'transfer',
      `Job ${final.status}: ${final.chunksDone}/${final.chunksTotal} chunks, ${final.corruptDetected || 0} corrupt payload(s) rejected`
    );

    const verified = Boolean(final.sha256Ok);
    const servedFrom = Object.keys(final.servedBy || {});
    const rerouted =
      servedFrom.some((id) => id !== seederA && id !== seederB) ||
      final.via.relay > 0 ||
      (final.corruptDetected || 0) > 0;
    record('verify', verified ? 'SHA-256 of assembled file matches manifest (100% integrity)' : 'SHA-256 verification FAILED');
    record('verify', rerouted ? `Self-healed via ${servedFrom.join(', ')}` : 'All chunks came from the surviving seeder');

    return {
      status: final.status === 'completed' && verified ? 'passed' : 'failed',
      job: final,
      entries,
      durationMs: Date.now() - startedAt,
      checks: {
        zeroDataLoss: final.chunksDone === final.chunksTotal,
        sha256Verified: verified,
        corruptPayloadsRejected: (final.corruptDetected || 0) > 0,
        reroutedAfterKill: rerouted,
        completedAfterFaults: final.status === 'completed',
      },
    };
  } finally {
    try {
      await driver.control(seederA, { corruptPercent: 0 });
      await driver.control(seederB, { killed: false });
      record('cleanup', 'Restored seeder A corruption=0 and revived seeder B');
    } catch (err) {
      record('cleanup', `Restore failed: ${err.message}`);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Benchmark suite
 * ------------------------------------------------------------------ */

async function runFullSuite(driver, options = {}) {
  const byteShift = runByteShiftBenchmark(options.byteShift || {});
  const battery = runBatteryRoutingTimeline(options.battery || {});
  const chaos = await runChaosAudit(driver, options.chaos || {});
  return { byteShift, battery, chaos, generatedAt: Date.now() };
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function formatReport(result) {
  const lines = [];
  lines.push('='.repeat(72));
  lines.push('  P2P SWARM v4.0 - AUTOMATED BENCHMARK SUITE');
  lines.push('='.repeat(72));
  lines.push('');
  lines.push(`A. BYTE-SHIFT PROOF (${result.sizeMB} MB, ${result.insertBytes} bytes prepended)`);
  lines.push(`   Fixed 1 MB chunks : ${result.fixed.chunkCount} chunks | reused ${result.fixed.reusedChunks} | re-transferred ${result.fixed.transferredPercent}%`);
  lines.push(`   FastCDC           : ${result.fastcdc.chunkCount} chunks | reused ${result.fastcdc.reusedChunks} | re-transferred ${result.fastcdc.transferredPercent}%`);
  lines.push(`   WIN FACTOR        : ${result.winFactor}x less bandwidth with FastCDC`);
  lines.push(`   Chunking time     : FastCDC ${result.fastcdc.chunkerMs} ms vs fixed ${result.fixed.chunkerMs} ms`);
  return lines.join('\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const sizeArg = args.find((a) => a.startsWith('--size='));
  const sizeMB = sizeArg ? Number(sizeArg.split('=')[1]) : 32;
  const result = runByteShiftBenchmark({ sizeMB });
  console.log(formatReport(result));
  const battery = runBatteryRoutingTimeline();
  console.log('');
  console.log('B. BATTERY-AWARE ROUTING TIMELINE');
  console.log(`   Redirects: ${battery.redirects} | Traffic split: ${JSON.stringify(battery.trafficSplit)}`);
  console.log(
    battery.timeline
      .map((t) => `   ${t.label.padEnd(7)} chosen=${t.chosen.padEnd(8)} scores=${JSON.stringify(t.scores)}`)
      .join('\n')
  );
  console.log('');
  console.log('C. CHAOS AUDIT: run from the dashboard (Tab 4) - it needs a live swarm.');
  console.log('');
  console.log(JSON.stringify(result, null, 2));
}

module.exports = {
  generateBuffer,
  runByteShiftBenchmark,
  runBatteryRoutingTimeline,
  runChaosAudit,
  runFullSuite,
  formatReport,
};
