'use strict';

/**
 * tests/helpers/harness.js
 * Spawns real tracker / peer processes on ephemeral ports for the
 * integration tests, with log capture so a failure is debuggable.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const { requestJson } = require('../../shared/httpUtils');

const ROOT = path.resolve(__dirname, '../..');

function tmpDir(prefix = 'p2p-swarm-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function spawnProcess(script, args, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, script), ...args], {
    cwd: ROOT,
    env: { ...process.env, P2P_PBKDF2_ITERATIONS: '1000', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (data) => logs.push(String(data)));
  child.stderr.on('data', (data) => logs.push(String(data)));
  return {
    child,
    logs,
    text: () => logs.join(''),
  };
}

async function waitFor(fn, { timeout = 60000, interval = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ''}`);
}

function stopProcess(proc) {
  return new Promise((resolve) => {
    if (!proc || !proc.child || proc.child.exitCode !== null) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    proc.child.once('exit', finish);
    try {
      proc.child.kill('SIGTERM');
    } catch (err) {
      finish();
    }
    setTimeout(() => {
      try {
        proc.child.kill('SIGKILL');
      } catch (err) {
        /* already gone */
      }
      finish();
    }, 5000).unref();
  });
}

async function startTracker({ port, pin, stateFile, dashboardDir, extraArgs = [] }) {
  const args = ['--mode', 'virtual', '--port', String(port), '--pin', pin, '--state', stateFile];
  if (dashboardDir) args.push('--dashboard', dashboardDir);
  args.push(...extraArgs);
  const proc = spawnProcess('tracker/server.js', args, { P2P_ROOM_PIN: pin });
  await waitFor(
    async () => {
      const health = await requestJson(`http://127.0.0.1:${port}/health`, { timeoutMs: 800 });
      return health && health.ok;
    },
    { label: `tracker on ${port}`, timeout: 30000 }
  );
  return proc;
}

async function startPeer({ port, pin, trackerPort, id, name, sandbox, autoShare, extraArgs = [] }) {
  const args = [
    '--mode',
    'virtual',
    '--virtual',
    '--id',
    id,
    '--name',
    name || id,
    '--port',
    String(port),
    '--sandbox',
    sandbox,
    '--pin',
    pin,
    '--tracker',
    `http://127.0.0.1:${trackerPort}`,
  ];
  if (autoShare) args.push('--auto-share', autoShare);
  args.push(...extraArgs);
  const proc = spawnProcess('peer/daemon.js', args, { P2P_ROOM_PIN: pin });
  await waitFor(
    async () => {
      const health = await requestJson(`http://127.0.0.1:${port}/health`, { timeoutMs: 800 });
      return health && health.ok && health.registered;
    },
    { label: `peer ${id} on ${port}`, timeout: 30000 }
  );
  return proc;
}

async function trackerState(port, pin) {
  const response = await fetch(`http://127.0.0.1:${port}/api/state`, {
    headers: { 'x-room-pin': pin },
  });
  if (!response.ok) throw new Error(`state HTTP ${response.status}`);
  return response.json();
}

async function trackerPost(port, pin, route, body) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'x-room-pin': pin, 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(json.error || `HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return json;
}

module.exports = {
  ROOT,
  tmpDir,
  getFreePort,
  spawnProcess,
  waitFor,
  stopProcess,
  startTracker,
  startPeer,
  trackerState,
  trackerPost,
  sleep,
};
