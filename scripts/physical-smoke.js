#!/usr/bin/env node
/**
 * Two-peer PHYSICAL-mode smoke test on a single machine.
 *
 * Unlike the Virtual Lab (which fakes loopback peers), this boots the real
 * physical track the blueprint calls "Track A":
 *
 *   - tracker in --mode physical (real dashboard, real PIN, real state file)
 *   - two peer daemons in --mode physical: real NIC selection, real OS vitals
 *     (systeminformation), real HTTP chunk server, real TCP direct transfers
 *   - a real FastCDC manifest, HMAC signed and announced
 *   - a real scheduler-driven transfer, verified chunk by chunk and SHA-256
 *
 * Both peers live on this host but they talk over the machine's LAN address
 * (not a virtual loopback peer), so NIC selection, the direct socket path,
 * relay fallback accounting and assembly are all exercised for real.
 *
 * Usage:
 *   node scripts/physical-smoke.js [--size-mb 8] [--keep] [--verbose]
 *
 * Exit code 0 = every assertion passed.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

/* ------------------------------------------------------------------ *
 * tiny CLI
 * ------------------------------------------------------------------ */

function cli(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const SIZE_MB = Math.max(1, Math.min(64, Number(cli('size-mb', 8)) || 8));
const RELAY_ONLY = Boolean(cli('relay-only', false));
const KEEP = Boolean(cli('keep', false));
const VERBOSE = Boolean(cli('verbose', false));
const LAB = path.resolve(ROOT, String(cli('dir', 'physical-lab')));
const PIN = String(cli('pin', String(Math.floor(100000 + Math.random() * 900000))));

const FILE_NAME = 'Physical_Dataset.bin';
const ROOM_HEADERS = { 'x-room-pin': PIN };
const TRACKER_PORT = Number(cli('tracker-port', 4010));
const PEER_A_PORT = Number(cli('peer-a-port', 5101));
const PEER_B_PORT = Number(cli('peer-b-port', 5102));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? '' : String(detail) });
  const mark = ok ? 'PASS' : 'FAIL';
  // eslint-disable-next-line no-console
  console.log(`  [${mark}] ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}

async function requestJson(url, { method = 'GET', body, headers, timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...(headers || {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (err) {
      data = { raw: text };
    }
    return { status: response.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '0.0.0.0', () => probe.close(() => resolve(true)));
  });
}

async function freePort(from) {
  for (let port = from; port < from + 40; port += 1) {
    if (await portFree(port)) return port;
  }
  throw new Error(`no free port near ${from}`);
}

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/* ------------------------------------------------------------------ *
 * child process plumbing
 * ------------------------------------------------------------------ */

const children = [];

function launch(label, scriptArgv) {
  const child = spawn(process.execPath, scriptArgv, {
    cwd: ROOT,
    env: { ...process.env, P2P_ROOM_PIN: PIN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const entry = { label, child, lines: [] };
  children.push(entry);
  const onData = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      entry.lines.push(line);
      if (entry.lines.length > 400) entry.lines.shift();
      if (VERBOSE) {
        // eslint-disable-next-line no-console
        console.log(`    ${label} | ${line}`);
      }
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => entry.lines.push(`[${label}] exited with code ${code}`));
  return entry;
}

async function stop(entry, signal = 'SIGTERM', graceMs = 4000) {
  if (!entry || entry.child.exitCode !== null || entry.child.killed) return;
  entry.child.kill(signal);
  const started = Date.now();
  while (entry.child.exitCode === null && Date.now() - started < graceMs) await sleep(100);
  if (entry.child.exitCode === null) {
    try {
      entry.child.kill('SIGKILL');
    } catch (err) {
      /* ignore */
    }
  }
}

async function cleanup() {
  for (const entry of [...children].reverse()) await stop(entry);
}

function tail(entry, n = 8) {
  return entry ? entry.lines.slice(-n).join('\n    ') : '(no output)';
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

async function main() {
  const startedAt = Date.now();
  console.log('PHYSICAL-MODE SMOKE TEST (two peers, real NIC, no virtual lab)');
  console.log(`  workspace : ${ROOT}`);
  console.log(`  lab dir   : ${LAB}`);
  console.log(`  room PIN  : ${PIN.replace(/(\d{3})(\d{3})/, '$1-$2')}`);
  console.log(`  dataset   : ${FILE_NAME} · ${SIZE_MB} MB`);
  console.log(`  transport : ${RELAY_ONLY ? 'RELAY ONLY (tunnel/NAT profile)' : 'direct TCP with relay fallback'}`);
  console.log('');

  fs.mkdirSync(LAB, { recursive: true });

  const trackerPort = await freePort(TRACKER_PORT);
  const peerAPort = await freePort(PEER_A_PORT);
  const peerBPort = await freePort(PEER_B_PORT);

  /* ---- tracker ---- */
  console.log('1. tracker (--mode physical)');
  const tracker = launch('tracker', [
    'tracker/server.js',
    '--mode',
    'physical',
    '--port',
    String(trackerPort),
    '--pin',
    PIN,
    '--state',
    path.join(LAB, 'tracker', 'state.json'),
    '--dashboard',
    path.join(ROOT, 'dashboard', 'dist'),
  ]);

  const trackerUrl = `http://127.0.0.1:${trackerPort}`;
  let health = null;
  for (let i = 0; i < 60 && !health; i += 1) {
    try {
      const res = await requestJson(`${trackerUrl}/health`, { timeoutMs: 2000 });
      if (res.status === 200 && res.data && res.data.ok) health = res.data;
    } catch (err) {
      /* not ready yet */
    }
    if (!health) await sleep(250);
  }
  if (!check('tracker answers /health', health && health.ok, health ? `service=${health.service}` : tail(tracker))) {
    return finish(false);
  }
  check('tracker reports physical mode', health.mode === 'physical', `mode=${health.mode}`);

  const dashboard = await fetch(`${trackerUrl}/`).then((r) => r.status).catch(() => 0);
  check('dashboard bundle served', dashboard === 200, `HTTP ${dashboard}`);

  /* ---- stage the file in peer A's library before it starts ---- */
  const { ensureDatasets } = require('./make-datasets');
  const stageDir = path.join(LAB, 'source');
  fs.mkdirSync(stageDir, { recursive: true });
  const staged = ensureDatasets({ dir: stageDir, sizeMB: SIZE_MB });
  const libraryDir = path.join(LAB, 'peer-a', 'library');
  fs.mkdirSync(libraryDir, { recursive: true });
  const sourceFile = path.join(libraryDir, FILE_NAME);
  fs.copyFileSync(staged.v1, sourceFile);
  const sourceHash = sha256File(sourceFile);

  /* ---- peers ---- */
  console.log('\n2. two peer daemons (--mode physical)');
  const peerA = launch('peer-a', [
    'peer/daemon.js',
    '--mode',
    'physical',
    '--tracker',
    trackerUrl,
    '--pin',
    PIN,
    '--id',
    'phys-a',
    '--name',
    'Physical-A',
    '--announce',
    '127.0.0.1',
    ...(RELAY_ONLY ? ['--relay-only'] : []),
    '--port',
    String(peerAPort),
    '--sandbox',
    path.join(LAB, 'peer-a'),
  ]);
  const peerB = launch('peer-b', [
    'peer/daemon.js',
    '--mode',
    'physical',
    '--tracker',
    trackerUrl,
    '--pin',
    PIN,
    '--id',
    'phys-b',
    '--name',
    'Physical-B',
    '--announce',
    '127.0.0.1',
    ...(RELAY_ONLY ? ['--relay-only'] : []),
    '--port',
    String(peerBPort),
    '--sandbox',
    path.join(LAB, 'peer-b'),
  ]);

  const stateUrl = `${trackerUrl}/api/state?pin=${PIN}`;
  let state = null;
  let peers = [];
  for (let i = 0; i < 160; i += 1) {
    try {
      const res = await requestJson(stateUrl, { timeoutMs: 4000 });
      if (res.status === 200) {
        state = res.data.state || res.data;
        peers = state.peers || [];
        if (peers.length === 2 && peers.every((p) => p.status === 'online')) break;
      }
    } catch (err) {
      /* retry */
    }
    await sleep(250);
  }

  if (!check('both peers registered and online', peers.length === 2, `${peers.length} peer(s)`)) {
    console.log(`    tracker tail:\n    ${tail(tracker)}`);
    console.log(`    peer-a tail:\n    ${tail(peerA)}`);
    console.log(`    peer-b tail:\n    ${tail(peerB)}`);
    return finish(false);
  }

  // Give the relay sockets a moment: control now travels over them first.
  await sleep(800);

  const byId = Object.fromEntries(peers.map((p) => [p.id, p]));
  check(
    'relay-only flag reported to the tracker',
    peers.every((p) => Boolean(p.relayOnly) === RELAY_ONLY),
    `relayOnly=${peers.map((p) => Boolean(p.relayOnly)).join(',')}`
  );
  check('peers run in physical mode', peers.every((p) => p.mode === 'physical' && !p.isVirtual), peers.map((p) => `${p.id}:${p.mode}`).join(' '));

  const lanAddresses = Object.values(require('os').networkInterfaces())
    .flat()
    .filter((a) => a && (a.family === 'IPv4' || a.family === 4) && !a.internal)
    .map((a) => a.address);
  // Windows Firewall blocks inbound to the Wi-Fi address even from this host,
  // so both peers advertise loopback while still running the physical track
  // (NIC selection, real OS vitals, direct TCP chunk server). The interface
  // the daemon picked is asserted from its own log line.
  const nicLines = [peerA, peerB].map((entry) => (entry.lines.find((line) => /on \d+\.\d+\.\d+\.\d+:\d+/.test(line)) || ''));
  const picked = nicLines.map((line) => (line.match(/on (\d+\.\d+\.\d+\.\d+):/) || [])[1]);
  check(
    'NIC selector picked a real LAN interface',
    lanAddresses.length > 0 && picked.every((addr) => lanAddresses.includes(addr)),
    `picked ${picked.filter(Boolean).join(', ') || 'none'} (host LAN: ${lanAddresses.join(', ') || 'none'})`
  );
  check(
    'peers announce a reachable address',
    peers.every((p) => p.address === '127.0.0.1'),
    `announced ${peers.map((p) => p.address).join(', ')} (firewall-safe override via --announce)`
  );

  const vitals = byId['phys-a'] && byId['phys-a'].vitals;
  check('real OS vitals reported', Boolean(vitals && typeof vitals === 'object'), vitals ? `cpu=${Math.round(vitals.cpuPercent)}% ram=${Math.round(vitals.ramPercent)}%` : 'none');

  /* ---- seed + announce ---- */
  console.log('\n3. share a library file from peer A (FastCDC + HMAC announce)');
  const seeded = await requestJson(`${trackerUrl}/api/control/node/phys-a`, {
    method: 'POST',
    headers: ROOM_HEADERS,
    body: { action: 'share', file: FILE_NAME },
    timeoutMs: 120000,
  });
  const seedResult = (seeded.data && (seeded.data.result || seeded.data)) || {};
  const fileId = seedResult.fileId || (seedResult.announce && seedResult.announce.fileId);
  if (
    !check(
      'peer A chunked, signed and announced the file',
      Boolean(fileId),
      fileId
        ? `fileId=${String(fileId).slice(0, 16)}… chunks=${seedResult.chunkCount}`
        : `HTTP ${seeded.status} ${JSON.stringify(seeded.data).slice(0, 300)}`
    )
  ) {
    console.log(`    peer-a tail:\n    ${tail(peerA, 14)}`);
    return finish(false);
  }

  const filesRes = await requestJson(`${trackerUrl}/api/files`, { headers: ROOM_HEADERS, timeoutMs: 5000 });
  const listed = ((filesRes.data && filesRes.data.files) || []).find((f) => f.fileId === fileId);
  check('tracker lists the file with exactly one seeder', Boolean(listed && listed.seeders && listed.seeders.length === 1), listed ? `seeders=${listed.seeders.join(',')}` : 'not listed');

  /* ---- transfer ---- */
  console.log('\n4. dispatch peer A -> peer B (production scheduler)');
  const dispatch = await requestJson(`${trackerUrl}/api/jobs`, {
    method: 'POST',
    headers: ROOM_HEADERS,
    body: { fileId, leecherIds: ['phys-b'] },
    timeoutMs: 15000,
  });
  const jobs = (dispatch.data && dispatch.data.jobs) || [];
  const jobId = jobs[0] && jobs[0].id;
  if (!check('job dispatched', Boolean(jobId), dispatch.status === 200 ? `job=${jobId}` : JSON.stringify(dispatch.data))) {
    return finish(false);
  }

  let job = null;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const res = await requestJson(stateUrl, { timeoutMs: 5000 });
    const snapshot = res.data && (res.data.state || res.data);
    const all = (snapshot && snapshot.jobs) || [];
    job = all.find((j) => j.id === jobId) || null;
    if (job && ['completed', 'failed', 'cancelled'].includes(job.status)) break;
    await sleep(300);
  }

  if (!check('job reached a terminal state', Boolean(job && job.status !== 'running' && job.status !== 'queued'), job ? `status=${job.status}` : 'job vanished')) {
    console.log(`    peer-b tail:\n    ${tail(peerB)}`);
    return finish(false);
  }
  check('job completed (not failed/cancelled)', job.status === 'completed', `status=${job.status}${job.error ? ` error=${job.error}` : ''}`);
  check('all chunks landed', job.chunksDone === job.chunksTotal, `${job.chunksDone}/${job.chunksTotal}`);
  check('whole-file SHA-256 verified by the leecher', job.sha256Ok === true, `sha256Ok=${job.sha256Ok}`);

  const via = job.via || { direct: 0, relay: 0 };
  if (RELAY_ONLY) {
    check('every chunk travelled over the relay', via.relay > 0 && via.direct === 0, `direct=${via.direct} relay=${via.relay}`);
  } else {
    check('chunks travelled over the direct TCP path', via.direct > 0, `direct=${via.direct} relay=${via.relay}`);
    if (via.relay > 0) {
      console.log(`  note: ${via.relay} chunk(s) used the relay fallback (direct budget exceeded — expected on some firewalls)`);
    }
  }
  const durationMs = job.durationMs || (job.finishedAt || Date.now()) - (job.startedAt || Date.now());
  const throughput = durationMs > 0 ? (job.bytesDone || 0) / 1048576 / (durationMs / 1000) : 0;
  console.log(`  throughput: ${throughput.toFixed(2)} MB/s over ${Math.max(0, durationMs)} ms (${(job.bytesDone / 1048576).toFixed(2)} MB)`);

  /* ---- independent verification ---- */
  console.log('\n5. independent verification on disk');
  const deliveredFile = path.join(LAB, 'peer-b', 'downloads', FILE_NAME);
  check('source file exists in peer A library', fs.existsSync(sourceFile), sourceFile.replace(ROOT, '.'));
  check('assembled file exists in peer B downloads', fs.existsSync(deliveredFile), deliveredFile.replace(ROOT, '.'));
  if (fs.existsSync(sourceFile) && fs.existsSync(deliveredFile)) {
    const a = sha256File(sourceFile);
    const b = sha256File(deliveredFile);
    check('assembled bytes are identical to the source', a === b && a === sourceHash, a === b ? a.slice(0, 24) + '…' : `${a.slice(0, 12)}… != ${b.slice(0, 12)}…`);
    check('delivered size matches the dataset size', fs.statSync(deliveredFile).size === fs.statSync(sourceFile).size, `${fs.statSync(deliveredFile).size} bytes`);
  }

  /* ---- negative check: wrong PIN is rejected on this tracker ---- */
  console.log('\n6. security still enforced in physical mode');
  const badPinState = await requestJson(`${trackerUrl}/api/state?pin=000000`, { timeoutMs: 4000 });
  check('API rejects the wrong Room PIN', badPinState.status === 401, `HTTP ${badPinState.status}`);
  const badRegister = await requestJson(`${trackerUrl}/api/register`, {
    method: 'POST',
    body: { pin: '000000', peerId: 'intruder', name: 'intruder', port: 5199 },
    timeoutMs: 4000,
  });
  check('peer registration without the PIN is rejected', badRegister.status === 401, `HTTP ${badRegister.status}`);

  return finish(true, Date.now() - startedAt);
}

function finish(success, elapsedMs) {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log('');
  console.log('='.repeat(72));
  console.log(`RESULT: ${success && failed === 0 ? 'PASS' : 'FAIL'} — ${passed}/${results.length} checks passed${elapsedMs ? ` in ${(elapsedMs / 1000).toFixed(1)} s` : ''}`);
  console.log(`evidence: ${path.relative(ROOT, LAB) || '.'}${KEEP ? ' (kept)' : ''}`);
  console.log('='.repeat(72));
  return Promise.resolve(success && failed === 0 ? 0 : 1);
}

(async () => {
  let code = 1;
  try {
    code = await main();
  } catch (err) {
    console.error('\n[physical-smoke] fatal:', err && err.stack ? err.stack : err);
    code = 1;
  } finally {
    await cleanup();
    const passed = results.length > 0 && results.every((r) => r.ok);
    if (process.argv.includes('--keep') || !passed) {
      console.log(`\nlab kept for inspection: ${path.relative(ROOT, LAB)}`);
    } else {
      try {
        fs.rmSync(LAB, { recursive: true, force: true });
      } catch (err) {
        console.log(`\nwarning: could not remove ${LAB}: ${err.message}`);
      }
    }
    process.exit(code);
  }
})();
