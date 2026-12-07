'use strict';

/**
 * scripts/lab-status.js
 * ------------------------------------------------------------------
 * Terminal view of a running swarm (handy when the dashboard is not
 * open, or for checking a physical lab PC from another machine).
 *
 *   node scripts/lab-status.js --pin 849210 [--host 192.168.1.5] [--port 4000]
 */

const { requestJson } = require('../shared/httpUtils');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) out[arg.slice(2, eq)] = arg.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else out[arg.slice(2)] = true;
  }
  return out;
}

const fmtBytes = (bytes) => {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(2)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pin = String(args.pin || process.env.P2P_ROOM_PIN || '');
  if (!/^[0-9]{6}$/.test(pin.replace(/[^0-9]/g, ''))) {
    // eslint-disable-next-line no-console
    console.error('Usage: node scripts/lab-status.js --pin 849210 [--host 127.0.0.1] [--port 4000]');
    process.exit(1);
  }
  const host = args.host || '127.0.0.1';
  const port = Number(args.port) || 4000;
  const base = `http://${host}:${port}`;
  const normalizedPin = pin.replace(/[^0-9]/g, '');

  const health = await requestJson(`${base}/health`, { timeoutMs: 3000 });
  const state = await requestJson(`${base}/api/state`, {
    timeoutMs: 5000,
    headers: { 'x-room-pin': normalizedPin },
  });

  // eslint-disable-next-line no-console
  console.log(`P2P Swarm v${state.proto} — ${state.mode} mode — tracker :${port}`);
  // eslint-disable-next-line no-console
  console.log(`uptime ${Math.round(state.uptimeMs / 1000)}s | peers ${state.counts.online}/${state.counts.peers} online | files ${state.counts.files}`);
  // eslint-disable-next-line no-console
  console.log('');
  // eslint-disable-next-line no-console
  console.log('PEERS');
  for (const peer of state.peers) {
    const battery = peer.vitals ? (peer.vitals.hasBattery ? `${peer.vitals.batteryPercent}%` : 'AC') : '–';
    // eslint-disable-next-line no-console
    console.log(
      `  ${peer.name.padEnd(20)} ${String(peer.status).padEnd(8)} S=${String(peer.sScore).padEnd(6)} ` +
        `power=${String(peer.vitals ? peer.vitals.powerScore : '–').padEnd(4)} rtt=${String(peer.rttMs ?? '–').padEnd(5)}ms ` +
        `battery=${String(battery).padEnd(4)} chunks=${String(peer.chunksHeld).padEnd(4)} ` +
        `up=${fmtBytes(peer.totals.uploadedBytes)} down=${fmtBytes(peer.totals.downloadedBytes)}`
    );
  }
  // eslint-disable-next-line no-console
  console.log('');
  // eslint-disable-next-line no-console
  console.log('FILES');
  if (state.files.length === 0) {
    // eslint-disable-next-line no-console
    console.log('  (none announced yet — share a file from a peer library)');
  }
  for (const file of state.files) {
    // eslint-disable-next-line no-console
    console.log(
      `  ${file.name.padEnd(24)} ${fmtBytes(file.size).padEnd(10)} ${String(file.chunkCount).padEnd(4)} chunks ` +
        `seeders=${file.seeders.length} holders=${file.holders}`
    );
  }
  // eslint-disable-next-line no-console
  console.log('');
  // eslint-disable-next-line no-console
  console.log('RECENT JOBS');
  if (state.jobs.length === 0) {
    // eslint-disable-next-line no-console
    console.log('  (none)');
  }
  for (const job of state.jobs.slice(0, 6)) {
    // eslint-disable-next-line no-console
    console.log(
      `  ${job.status.padEnd(10)} ${job.fileName} -> ${job.leecherName} ` +
        `${job.chunksDone}/${job.chunksTotal} chunks, saved ${job.savingsPercent || 0}%, ` +
        `${job.sha256Ok ? 'SHA-256 OK' : job.status === 'completed' ? 'SHA-256 FAIL' : 'in progress'}`
    );
  }
  if (health.peers !== undefined) {
    // eslint-disable-next-line no-console
    console.log(`\nrelay ${fmtBytes(state.counts.relayBytes)} | rejected intruders ${state.counts.rejected}`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[lab-status]', err.message);
    process.exit(1);
  });
}
