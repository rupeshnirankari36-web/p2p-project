'use strict';

/**
 * scripts/virtual-swarm.js
 * ------------------------------------------------------------------
 * MODE 2: Virtual Single-PC Swarm Simulator orchestrator.
 *
 *   node scripts/virtual-swarm.js [--nodes 5] [--dataset-mb 24] [--pin 849210]
 *
 * Launches, on one laptop with zero admin rights:
 *
 *   1 x Tracker        port 4000   ./virtual-lab/tracker/state.json
 *   N x Virtual Peers  ports 5001.. ./virtual-lab/peer-01..N
 *
 * plus a Supervisor control API (port 4100) the dashboard uses for the
 * "+ Spawn Virtual Node" button. Peers 1-2 are auto-seeded with
 * Dataset_v1.bin, peer 3 with the byte-shifted Dataset_v2.bin, so the
 * multi-seeder + delta-sync demos work out of the box.
 */

const { spawn, exec } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const { ROOT_DIR, PORTS, PROTO_VERSION } = require('../shared/constants');
const security = require('../shared/security');
const { loadConfig, resolvePath } = require('../shared/config');
const { requestJson } = require('../shared/httpUtils');
const { ensureDatasets } = require('./make-datasets');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens the dashboard in the user's default browser (launcher convenience). */
function openBrowser(url) {
  const command =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(command, () => {
    /* best effort: the URL is also printed in the banner */
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

async function waitForHealth(url, timeoutMs = 20000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = await requestJson(`${url}/health`, { timeoutMs: 1000 });
      if (health && health.ok) return health;
    } catch (err) {
      /* not up yet */
    }
    await sleep(intervalMs);
  }
  throw new Error(`Service at ${url} did not become healthy within ${timeoutMs} ms`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const root = resolvePath(args.root || config.virtualLab.root || './virtual-lab');
  const nodeCount = Math.max(2, Math.min(12, Number(args.nodes || config.virtualLab.nodes || 5)));
  const trackerPort = Number(args['tracker-port'] || config.tracker.port || PORTS.TRACKER);
  const supervisorPort = Number(args['supervisor-port'] || config.virtualLab.supervisorPort || PORTS.SUPERVISOR);
  const datasetMb = Math.max(1, Math.min(512, Number(args['dataset-mb'] || config.virtualLab.datasetMb || 32)));
  const pin = security.normalizePin(args.pin || config.tracker.pin || security.generateRoomPin());
  if (!security.isValidPin(pin)) throw new Error('Room PIN must be 6 digits');

  const logsDir = path.join(root, 'logs');
  const trackerState = path.join(root, 'tracker', 'state.json');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'tracker'), { recursive: true });

  // eslint-disable-next-line no-console
  console.log('[lab] preparing deterministic demo datasets...');
  const datasets = ensureDatasets({ dir: path.join(root, 'datasets'), sizeMB: datasetMb });
  // eslint-disable-next-line no-console
  console.log(`[lab] Dataset_v1.bin = ${(datasets.sizeBytes / 1048576).toFixed(0)} MB, Dataset_v2.bin = same + ${datasets.insertBytes} bytes prepended`);

  /** @type {Array<{index:number,id:string,name:string,port:number,sandbox:string,child:any,pid:number|null,status:string}>} */
  const nodes = [];
  let shuttingDown = false;

  function logLine(source, line) {
    const text = String(line).replace(/\s+$/, '');
    if (!text) return;
    // eslint-disable-next-line no-console
    console.log(`${source} | ${text}`);
  }

  function attachLogs(child, logName) {
    const stream = fs.createWriteStream(path.join(logsDir, `${logName}.log`), { flags: 'a' });
    child.stdout.on('data', (data) => {
      stream.write(data);
      for (const line of String(data).split(/\r?\n/)) if (line.trim()) logLine(logName, line);
    });
    child.stderr.on('data', (data) => {
      stream.write(data);
      for (const line of String(data).split(/\r?\n/)) if (line.trim()) logLine(logName, line);
    });
    child.on('exit', (code, signal) => {
      logLine(logName, `process exited (code=${code} signal=${signal || '-'})`);
      const node = nodes.find((n) => n.child === child);
      if (node) {
        node.status = shuttingDown ? 'stopped' : 'exited';
        node.pid = null;
      }
    });
  }

  /* ---------------- tracker ---------------- */

  const trackerArgs = [
    path.join(ROOT_DIR, 'tracker', 'server.js'),
    '--mode',
    'virtual',
    '--port',
    String(trackerPort),
    '--pin',
    pin,
    '--state',
    trackerState,
    '--supervisor-url',
    `http://127.0.0.1:${supervisorPort}`,
  ];
  const trackerChild = spawn(process.execPath, trackerArgs, {
    cwd: ROOT_DIR,
    env: { ...process.env, P2P_ROOM_PIN: pin },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  attachLogs(trackerChild, 'tracker');
  await waitForHealth(`http://127.0.0.1:${trackerPort}`, 20000);
  // eslint-disable-next-line no-console
  console.log(`[lab] tracker healthy on http://127.0.0.1:${trackerPort}`);

  /* ---------------- peers ---------------- */

  function prepareSandbox(index) {
    const id = `peer-${String(index).padStart(2, '0')}`;
    const sandbox = path.join(root, id);
    const library = path.join(sandbox, 'library');
    fs.mkdirSync(library, { recursive: true });
    if (index <= 2) {
      const target = path.join(library, 'Dataset_v1.bin');
      if (!fs.existsSync(target) || fs.statSync(target).size !== datasets.sizeBytes) {
        fs.copyFileSync(datasets.v1, target);
      }
    } else if (index === 3) {
      const target = path.join(library, 'Dataset_v2.bin');
      if (!fs.existsSync(target) || fs.statSync(target).size !== datasets.sizeBytes + datasets.insertBytes) {
        fs.copyFileSync(datasets.v2, target);
      }
    }
    return { id, sandbox };
  }

  function spawnNode(index) {
    const { id, sandbox } = prepareSandbox(index);
    const port = PORTS.PEER_BASE + (index - 1);
    if (port > PORTS.PEER_LAST) throw new Error('Peer port range exhausted (5099)');
    const node = {
      index,
      id,
      name: `Virtual-Peer-${String(index).padStart(2, '0')}`,
      port,
      sandbox,
      child: null,
      pid: null,
      status: 'starting',
    };

    const peerArgs = [
      path.join(ROOT_DIR, 'peer', 'daemon.js'),
      '--mode',
      'virtual',
      '--virtual',
      '--id',
      id,
      '--name',
      node.name,
      '--port',
      String(port),
      '--sandbox',
      sandbox,
      '--pin',
      pin,
      '--tracker',
      `http://127.0.0.1:${trackerPort}`,
      '--sim',
      JSON.stringify({ powerProfile: 'ac', batteryPercent: 100, latencyMs: 0, bandwidthKBps: 102400, corruptPercent: 0 }),
    ];
    if (index <= 2) peerArgs.push('--auto-share', 'Dataset_v1.bin');
    if (index === 3) peerArgs.push('--auto-share', 'Dataset_v2.bin');

    const child = spawn(process.execPath, peerArgs, {
      cwd: ROOT_DIR,
      env: { ...process.env, P2P_ROOM_PIN: pin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    node.child = child;
    node.pid = child.pid;
    attachLogs(child, id);
    nodes.push(node);
    nodes.sort((a, b) => a.index - b.index);
    return node;
  }

  for (let index = 1; index <= nodeCount; index += 1) {
    spawnNode(index);
  }

  for (const node of nodes.slice(0, nodeCount)) {
    try {
      await waitForHealth(`http://127.0.0.1:${node.port}`, 25000);
      node.status = 'running';
      // eslint-disable-next-line no-console
      console.log(`[lab] ${node.name} healthy on port ${node.port}`);
    } catch (err) {
      node.status = 'failed';
      // eslint-disable-next-line no-console
      console.error(`[lab] ${node.name} failed to start: ${err.message}`);
    }
  }

  /* ---------------- supervisor control API ---------------- */

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  const publicNode = (node) => ({
    id: node.id,
    name: node.name,
    port: node.port,
    index: node.index,
    pid: node.pid,
    status: node.status,
    sandbox: node.sandbox,
  });

  app.get('/health', (req, res) => {
    res.json({ ok: true, service: 'p2p-swarm-supervisor', proto: PROTO_VERSION, nodes: nodes.length });
  });

  app.get('/api/nodes', (req, res) => {
    res.json({ nodes: nodes.map(publicNode), trackerUrl: `http://127.0.0.1:${trackerPort}`, datasetMb });
  });

  app.post('/api/spawn', async (req, res) => {
    try {
      const nextIndex = nodes.reduce((max, n) => Math.max(max, n.index), 0) + 1;
      if (nextIndex > 12) return res.status(409).json({ error: 'Virtual node limit reached (12)' });
      const node = spawnNode(nextIndex);
      await waitForHealth(`http://127.0.0.1:${node.port}`, 25000);
      node.status = 'running';
      // eslint-disable-next-line no-console
      console.log(`[lab] spawned ${node.name} on port ${node.port} (live)`);
      return res.json({ ok: true, node: publicNode(node) });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/kill/:id', async (req, res) => {
    const node = nodes.find((n) => n.id === req.params.id);
    if (!node) return res.status(404).json({ error: 'Unknown node' });
    if (node.child) node.child.kill('SIGTERM');
    node.status = 'stopped';
    return res.json({ ok: true, node: publicNode(node) });
  });

  app.post('/api/revive/:id', async (req, res) => {
    const node = nodes.find((n) => n.id === req.params.id);
    if (!node) return res.status(404).json({ error: 'Unknown node' });
    if (node.child && node.status === 'running') return res.json({ ok: true, node: publicNode(node) });
    const revived = spawnNode(node.index);
    await waitForHealth(`http://127.0.0.1:${revived.port}`, 25000);
    revived.status = 'running';
    return res.json({ ok: true, node: publicNode(revived) });
  });

  app.post('/api/shutdown', (req, res) => {
    res.json({ ok: true });
    setTimeout(() => shutdown('supervisor request'), 200);
  });

  const supervisor = http.createServer(app);
  await new Promise((resolve, reject) => {
    supervisor.once('error', reject);
    supervisor.listen(supervisorPort, '127.0.0.1', () => {
      supervisor.removeListener('error', reject);
      resolve();
    });
  });

  /* ---------------- banner ---------------- */

  const dashboardUrl = `http://127.0.0.1:${trackerPort}/?pin=${pin}`;
  // eslint-disable-next-line no-console
  console.log('');
  // eslint-disable-next-line no-console
  console.log('==============================================================');
  // eslint-disable-next-line no-console
  console.log(`  VIRTUAL SWARM LAB v${PROTO_VERSION}  (1 tracker + ${nodes.length} peers)`);
  // eslint-disable-next-line no-console
  console.log('==============================================================');
  // eslint-disable-next-line no-console
  console.log(`  Room PIN     : ${security.formatPin(pin)}`);
  // eslint-disable-next-line no-console
  console.log(`  Dashboard    : ${dashboardUrl}`);
  // eslint-disable-next-line no-console
  console.log(`  Supervisor   : http://127.0.0.1:${supervisorPort}/api/nodes`);
  // eslint-disable-next-line no-console
  console.log(`  Dataset      : ${datasetMb} MB (v1 on peers 1-2, v2 byte-shifted on peer 3)`);
  // eslint-disable-next-line no-console
  console.log(`  Logs         : ${logsDir}`);
  // eslint-disable-next-line no-console
  console.log('  Ctrl+C       : stop the whole lab');
  // eslint-disable-next-line no-console
  console.log('==============================================================');
  // eslint-disable-next-line no-console
  console.log('');

  if (args.open && !args['no-open']) openBrowser(dashboardUrl);

  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    // eslint-disable-next-line no-console
    console.log(`\n[lab] shutting down (${reason})...`);
    for (const node of nodes) {
      if (node.child && node.pid) {
        try {
          node.child.kill('SIGTERM');
        } catch (err) {
          /* ignore */
        }
      }
    }
    try {
      trackerChild.kill('SIGTERM');
    } catch (err) {
      /* ignore */
    }
    await new Promise((resolve) => {
      supervisor.close(() => resolve());
    });
    await sleep(600);
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { trackerPort, supervisorPort, pin, nodes, shutdown, dashboardUrl };
}

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[lab] Fatal:', err.message);
    process.exit(1);
  });
}

module.exports = { main };
