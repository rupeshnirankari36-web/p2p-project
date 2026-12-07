'use strict';

/**
 * tracker/virtualNodes.js
 * ------------------------------------------------------------------
 * Virtual PCs for a room, hosted by the tracker itself.
 *
 *   node peer/daemon.js --virtual --pin <room> --tracker http://127.0.0.1:4000
 *
 * Works in every mode (Ethernet, Wi-Fi, tunnel/internet): the children are
 * ordinary peer nodes that register with the same room, so they appear in
 * the swarm, receive jobs and hold chunks exactly like a second laptop.
 * Only the tracker host can drive this manager — the HTTP routes that call
 * it are gated on the request coming from the host machine itself.
 *
 * Each child gets its own ephemeral loopback port and its own sandbox, so
 * nothing collides with a real lab PC on 5001-5099.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const { ROOT_DIR, SIM_DEFAULTS } = require('../shared/constants');
const { requestJson } = require('../shared/httpUtils');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A port that is free on loopback *right now* (the peer binds it next). */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function publicNode(node) {
  return {
    id: node.id,
    name: node.name,
    port: node.port,
    pid: node.pid,
    status: node.status,
    sandbox: node.sandbox,
    createdAt: node.createdAt,
  };
}

class VirtualNodeManager {
  constructor({
    trackerUrl,
    pin,
    sandboxRoot,
    logsDir = null,
    maxNodes = 8,
    nodePath = process.execPath,
    sim = SIM_DEFAULTS,
    log = () => {},
  }) {
    this.trackerUrl = trackerUrl;
    this.pin = pin;
    this.sandboxRoot = path.resolve(sandboxRoot);
    this.logsDir = logsDir ? path.resolve(logsDir) : null;
    this.maxNodes = Math.max(1, Math.min(12, Number(maxNodes) || 8));
    this.nodePath = nodePath;
    this.sim = { ...SIM_DEFAULTS, ...(sim || {}) };
    this.log = log;
    this.counter = 0;
    /** @type {Array<object>} */
    this.nodes = [];
    this.closed = false;
  }

  list() {
    return this.nodes.map(publicNode);
  }

  live() {
    return this.nodes.filter((node) => node.status === 'running' || node.status === 'starting');
  }

  node(id) {
    return this.nodes.find((entry) => entry.id === id) || null;
  }

  _tail(node) {
    return (node.output || []).slice(-6).join(' | ').slice(0, 400);
  }

  _attachLogs(node, child) {
    node.output = [];
    const collect = (data) => {
      for (const line of String(data).split(/\r?\n/)) {
        const text = line.trim();
        if (!text) continue;
        node.output.push(text);
        if (node.output.length > 40) node.output.shift();
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    if (!this.logsDir) return;
    try {
      fs.mkdirSync(this.logsDir, { recursive: true });
      const stream = fs.createWriteStream(path.join(this.logsDir, `${node.id}.log`), { flags: 'a' });
      child.stdout.pipe(stream, { end: false });
      child.stderr.pipe(stream, { end: false });
    } catch (err) {
      /* logs are best effort */
    }
  }

  /**
   * Starts one virtual PC and waits until it has registered with the room.
   * @returns {Promise<object>} public node description
   */
  async spawn({ name } = {}) {
    if (this.closed) throw new Error('The tracker is shutting down');
    if (this.live().length >= this.maxNodes) {
      const err = new Error(`Virtual PC limit reached (${this.maxNodes}). Remove one first.`);
      err.code = 'ELIMIT';
      throw err;
    }

    this.counter += 1;
    const index = this.counter;
    const id = `virtual-${String(index).padStart(2, '0')}`;
    const port = await freePort();
    const sandbox = path.join(this.sandboxRoot, id);
    fs.mkdirSync(path.join(sandbox, 'library'), { recursive: true });

    const node = {
      id,
      index,
      name: name ? String(name).slice(0, 48) : `Virtual-PC-${String(index).padStart(2, '0')}`,
      port,
      pid: null,
      status: 'starting',
      sandbox,
      createdAt: Date.now(),
      child: null,
      output: [],
    };

    const args = [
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
      this.pin,
      '--tracker',
      this.trackerUrl,
      '--sim',
      JSON.stringify(this.sim),
    ];

    const child = spawn(this.nodePath, args, {
      cwd: ROOT_DIR,
      env: { ...process.env, P2P_ROOM_PIN: this.pin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    node.child = child;
    node.pid = child.pid || null;
    this._attachLogs(node, child);
    this.nodes.push(node);

    child.on('exit', (code, signal) => {
      node.status = 'stopped';
      node.pid = null;
      node.exitCode = code;
      node.signal = signal;
      this.log('info', `Virtual PC ${node.name} exited (code=${code} signal=${signal || '-'})`);
      this._prune();
    });

    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        this._drop(node);
        throw new Error(
          `Virtual PC ${node.name} exited before registering (code ${child.exitCode})${
            this._tail(node) ? `: ${this._tail(node)}` : ''
          }`
        );
      }
      try {
        const health = await requestJson(`http://127.0.0.1:${port}/health`, { timeoutMs: 900 });
        if (health && health.ok && health.registered) {
          node.status = 'running';
          node.pid = child.pid || node.pid;
          this.log('info', `Virtual PC ${node.name} joined the room on port ${port}`);
          return publicNode(node);
        }
      } catch (err) {
        /* still booting */
      }
      await sleep(250);
    }

    try {
      child.kill('SIGTERM');
    } catch (err) {
      /* ignore */
    }
    this._drop(node);
    throw new Error(
      `Virtual PC ${node.name} did not register within 25 s${this._tail(node) ? `: ${this._tail(node)}` : ''}`
    );
  }

  _drop(node) {
    this.nodes = this.nodes.filter((entry) => entry !== node);
  }

  /** Removes finished nodes so the panel only lists PCs that exist. */
  _prune() {
    this.nodes = this.nodes.filter((entry) => entry.status !== 'stopped');
  }

  /** Stops a virtual PC and forgets it. Returns false when it is unknown. */
  async kill(id) {
    const node = this.node(id);
    if (!node) return false;
    const child = node.child;
    if (child && child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch (err) {
        /* ignore */
      }
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        sleep(2500),
      ]);
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch (err) {
          /* ignore */
        }
      }
    }
    node.status = 'stopped';
    node.pid = null;
    this._drop(node);
    this.log('info', `Virtual PC ${node.name} removed from the room`);
    return true;
  }

  async close() {
    this.closed = true;
    await Promise.all(
      this.nodes.map((node) =>
        Promise.race([
          (async () => {
            try {
              node.child && node.child.kill('SIGTERM');
            } catch (err) {
              /* ignore */
            }
          })(),
          sleep(400),
        ])
      )
    );
    this.nodes = [];
  }
}

module.exports = { VirtualNodeManager, freePort };
