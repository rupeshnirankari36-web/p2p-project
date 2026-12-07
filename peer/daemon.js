'use strict';

/**
 * peer/daemon.js
 * ------------------------------------------------------------------
 * One peer node. Runs unchanged in both execution modes:
 *
 *   physical : real Ethernet LAN, real NIC selection, real OS vitals
 *   virtual  : isolated sandbox + simulated battery/latency/bandwidth/
 *              corruption + kill switch, all on one laptop
 *
 * Responsibilities:
 *   - smart NIC selector (drops loopback / APIPA / VirtualBox / VMware /
 *     Hyper-V / WSL adapters and locks onto wired Ethernet)
 *   - 3-tier discovery: mDNS -> parallel /24 subnet probe -> manual IP
 *   - registration with the Room PIN, PBKDF2 key derivation
 *   - encrypted chunk HTTP server (AES-256-GCM) + bandwidth pacing
 *   - tracker WebSocket relay client (zero-firewall-prompt fallback)
 *   - hardware telemetry (systeminformation) or virtual hardware state
 *   - job execution through SwarmScheduler
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { io: ioClient } = require('socket.io-client');

const {
  PROTO_VERSION,
  PORTS,
  TIMING,
  DISCOVERY,
  SIM_DEFAULTS,
} = require('../shared/constants');
const security = require('../shared/security');
const { chunkFile, buildManifest } = require('../shared/fastcdc');
const { requestJson, pingRtt } = require('../shared/httpUtils');
const { loadConfig, resolvePath } = require('../shared/config');
const { ChunkStorage } = require('./storage');
const {
  SwarmScheduler,
  computePowerScore,
  computeReciprocity,
  createDirectFetcher,
  createRelayFetcher,
} = require('./scheduler');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ *
 * CLI / misc helpers
 * ------------------------------------------------------------------ */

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

function sanitizeId(value) {
  return String(value || '')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 48);
}

function hashCode(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Finds a free TCP port in [from, to] (unprivileged range only). */
async function findFreePort(from = PORTS.PEER_BASE, to = PORTS.PEER_LAST) {
  for (let port = from; port <= to; port += 1) {
    const free = await new Promise((resolve) => {
      const probe = http.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, '0.0.0.0', () => probe.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error(`No free peer port in ${from}-${to}`);
}

/* ------------------------------------------------------------------ *
 * Smart physical NIC selector
 * ------------------------------------------------------------------ */

const VIRTUAL_NIC_RE =
  /^(vmnet|vEthernet|VirtualBox|VMware|Hyper-V|docker|br-|veth|virbr|utun|tun\d|tap\d|vboxnet|wsl|loopback|lo\d)/i;

/**
 * Filters out loopback, APIPA (169.254.x.x) and every virtual adapter,
 * then prefers a wired Ethernet interface (Ethernet / eth0 / enp* / enx*).
 */
function selectPhysicalNic() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const addr of list || []) {
      const family = addr.family;
      if (family !== 'IPv4' && family !== 4) continue;
      if (addr.internal) continue;
      const ip = addr.address;
      if (/^127\./.test(ip)) continue;
      if (/^169\.254\./.test(ip)) continue;
      if (VIRTUAL_NIC_RE.test(name)) continue;
      let score = 10;
      if (/ethernet|eth\d|\benp|\beno|\benx/i.test(name)) score += 20;
      if (/wi-?fi|wlan|wlp|wireless/i.test(name)) score -= 8;
      if (addr.mac && addr.mac !== '00:00:00:00:00:00') score += 2;
      candidates.push({ name, address: ip, netmask: addr.netmask, mac: addr.mac, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] || { name: 'loopback-fallback', address: '127.0.0.1', netmask: '255.0.0.0', mac: null, score: 0 };
}

/* ------------------------------------------------------------------ *
 * 3-tier discovery
 * ------------------------------------------------------------------ */

async function discoverViaMdns(timeoutMs = TIMING.DISCOVERY_MDNS_MS) {
  let Bonjour;
  try {
    // Lazy require: mDNS is optional (college switches often block multicast).
    ({ Bonjour } = require('bonjour-service'));
  } catch (err) {
    return null;
  }
  const bonjour = new Bonjour();
  let browser = null;
  try {
    browser = bonjour.find({ type: DISCOVERY.SERVICE_TYPE });
  } catch (err) {
    try {
      bonjour.destroy();
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  return new Promise((resolve) => {
    let done = false;
    const finish = (url) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (browser) browser.stop();
        bonjour.destroy();
      } catch (err) {
        /* ignore */
      }
      resolve(url);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);

    browser.on('up', (service) => {
      const addresses = [...(service.addresses || []), service.host].filter(Boolean);
      const ipv4 = addresses.find((a) => /^\d{1,3}(\.\d{1,3}){3}$/.test(a));
      if (ipv4 && service.port) finish(`http://${ipv4}:${service.port}`);
    });
  });
}

async function probeHost(ip, port, timeoutMs = TIMING.SUBNET_PROBE_TIMEOUT_MS) {
  try {
    const health = await requestJson(`http://${ip}:${port}/health`, { timeoutMs });
    if (health && health.service === DISCOVERY.HEALTH_SERVICE_ID) return `http://${ip}:${port}`;
    return null;
  } catch (err) {
    return null;
  }
}

/** Parallel /24 subnet sweeper: 254 hosts, 32 concurrent sockets. */
async function probeSubnet(nic, port = PORTS.TRACKER) {
  if (!nic || !nic.address || !/^\d+\.\d+\.\d+\.\d+$/.test(nic.address)) return null;
  const base = nic.address.split('.').slice(0, 3).join('.');
  const hosts = [];
  for (let i = 1; i <= 254; i += 1) hosts.push(`${base}.${i}`);

  const concurrency = TIMING.SUBNET_PROBE_CONCURRENCY;
  let cursor = 0;
  let found = null;

  const runner = async () => {
    while (!found) {
      const index = cursor;
      cursor += 1;
      if (index >= hosts.length) return;
      const result = await probeHost(hosts[index], port);
      if (result && !found) found = result;
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runner()));
  return found;
}

/**
 * A tracker on loopback or a private LAN range can dial this peer back later;
 * a public/hosted address cannot. Drives the automatic relay-only default.
 */
function isLanHost(url) {
  let host;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch (err) {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) return true;
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!quad) return false;
  const first = Number(quad[1]);
  const second = Number(quad[2]);
  return (
    first === 127 ||
    first === 10 ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 169 && second === 254)
  );
}

async function resolveTrackerUrl({ args, config, nic, virtual, log }) {
  const explicit = args.tracker || config.peer.trackerUrl || process.env.P2P_TRACKER_URL;
  if (explicit) {
    const url = String(explicit);
    return url.startsWith('http') ? url.replace(/\/$/, '') : `http://${url}:${PORTS.TRACKER}`;
  }
  if (virtual) return `http://127.0.0.1:${config.tracker.port || PORTS.TRACKER}`;

  log('info', 'Tier 1 discovery: mDNS browse (_p2p-v4._tcp) ...');
  const mdns = await discoverViaMdns();
  if (mdns) {
    log('info', `Tier 1 discovery hit: ${mdns}`);
    return mdns;
  }
  log('warn', 'mDNS timed out (multicast likely blocked) - falling back to /24 subnet probe');

  const probed = await probeSubnet(nic, config.tracker.port || PORTS.TRACKER);
  if (probed) {
    log('info', `Tier 2 discovery hit: ${probed}`);
    return probed;
  }
  throw new Error(
    'Tier 3 required: pass --tracker <host-ip> (and the 6-digit Room PIN) from the tracker banner.'
  );
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

async function startPeer(options = {}) {
  const args = options.args || {};
  const config = options.config || loadConfig();
  const virtual = Boolean(args.virtual) || (args.mode || config.mode) === 'virtual';
  const mode = virtual ? 'virtual' : 'physical';

  const log = (level, message) => {
    if (options.quiet) return;
    const stamp = new Date().toISOString().slice(11, 23);
    // eslint-disable-next-line no-console
    console.log(`[peer ${stamp}] ${level.toUpperCase()} ${message}`);
  };

  const nic = virtual
    ? { name: 'virtual-loopback', address: '127.0.0.1', netmask: '255.0.0.0', mac: null, score: 0 }
    : selectPhysicalNic();
  // --announce overrides only the address other peers dial (multi-NIC hosts,
  // NAT/tunnel setups, or two students on one machine). NIC selection itself
  // still drives the real vitals and the reported interface.
  const advertise = String(args.announce || nic.address || '127.0.0.1');
  // A peer behind NAT cannot accept inbound connections, so a tracker that is
  // not on this LAN means relay-only. `--allow-direct` overrides the guess.
  const forceRelay = Boolean(args['relay-only'] || args.relayOnly || options.relayOnly);
  const allowDirect = Boolean(args['allow-direct'] || args.direct);
  // Receiver-side consent: 'auto' accepts dashboard sends immediately, 'ask'
  // holds every incoming transfer until it is allowed in the room dashboard.
  let approvalPolicy =
    args['require-approval'] || args.requireApproval || options.requireApproval ? 'ask' : 'auto';
  /** Unanswered consent prompts, also surfaced in /api/status. */
  const consentInbox = new Map();
  const rememberConsent = (request) => {
    if (!request || !request.id) return;
    consentInbox.set(request.id, { ...request, receivedAt: request.receivedAt || Date.now() });
    if (consentInbox.size > 20) consentInbox.delete(consentInbox.keys().next().value);
  };
  let relayOnly = forceRelay;
  const port = Number(args.port) || options.port || (await findFreePort());
  const name = String(args.name || config.peer.name || `${os.hostname()}`);
  let peerId = sanitizeId(args.id || options.id || `peer-${name}-${port}`);
  const sandboxDir = resolvePath(
    args.sandbox || options.sandbox || (virtual ? `./virtual-lab/${peerId}` : `./workspace/peer-${port}`)
  );
  const storage = new ChunkStorage({ sandboxDir }).init();

  let sim = {
    ...SIM_DEFAULTS,
    powerProfile: virtual ? 'ac' : 'auto',
    ...(options.sim || {}),
  };
  try {
    if (args.sim) sim = { ...sim, ...JSON.parse(String(args.sim)) };
  } catch (err) {
    log('warn', `Ignoring malformed --sim JSON: ${err.message}`);
  }

  const pin = security.normalizePin(
    args.pin || options.pin || process.env.P2P_ROOM_PIN || config.peer.pin || ''
  );
  if (!security.isValidPin(pin)) {
    throw new Error('A 6-digit Room PIN is required (--pin 849210)');
  }

  const host = args.host || '0.0.0.0';
  let trackerUrl = null;
  let keys = null;
  let token = null;
  let socket = null;
  let scheduler = null;
  let registered = false;

  const totals = { uploadedBytes: 0, downloadedBytes: 0, chunksServed: 0, chunksFetched: 0 };
  const activeJobs = new Map();
  let lastVitals = null;
  let systeminformation = null;
  if (!virtual) {
    try {
      systeminformation = require('systeminformation');
    } catch (err) {
      systeminformation = null;
    }
  }

  /* ---------------- hardware / virtual vitals ---------------- */

  const seed = hashCode(peerId);

  async function collectVitals() {
    let cpuPercent = 12;
    let ramPercent = 38;
    let hasBattery = false;
    let batteryPercent = 100;
    let isCharging = true;

    if (virtual) {
      const t = Date.now() / 6000 + seed % 97;
      cpuPercent = Math.max(3, Math.min(70, 12 + (seed % 17) + Math.sin(t) * 6));
      ramPercent = Math.max(15, Math.min(85, 30 + (seed % 25)));
      hasBattery = sim.powerProfile === 'battery';
      batteryPercent = sim.batteryPercent;
      isCharging = !hasBattery;
    } else if (systeminformation) {
      try {
        const [battery, load, mem] = await Promise.all([
          systeminformation.battery().catch(() => ({})),
          systeminformation.currentLoad().catch(() => ({})),
          systeminformation.mem().catch(() => ({})),
        ]);
        if (battery && battery.hasBattery) {
          hasBattery = true;
          batteryPercent = Math.round(Number(battery.percent) || 0);
          isCharging = Boolean(battery.isCharging) || Boolean(battery.acConnected);
        }
        if (load && Number.isFinite(load.currentLoad)) cpuPercent = Math.round(load.currentLoad);
        if (mem && mem.total) ramPercent = Math.round(((mem.total - mem.available) / mem.total) * 100);
      } catch (err) {
        /* telemetry is best-effort */
      }
    }

    // Virtual overrides (also usable on real lab PCs for the viva demo).
    if (sim.powerProfile === 'ac') {
      hasBattery = false;
      batteryPercent = 100;
      isCharging = true;
    } else if (sim.powerProfile === 'battery') {
      hasBattery = true;
      batteryPercent = sim.batteryPercent;
      isCharging = false;
    }

    const power = computePowerScore({ hasBattery, batteryPercent, isCharging });
    const loadPenalty = Math.round((0.6 * cpuPercent + 0.4 * ramPercent) * 100) / 100;
    lastVitals = {
      hasBattery,
      batteryPercent: Math.round(batteryPercent),
      isCharging,
      cpuPercent,
      ramPercent,
      loadPenalty,
      powerScore: power.powerScore,
      powerRestricted: power.powerRestricted,
      reciprocityScore: computeReciprocity(totals.uploadedBytes, totals.downloadedBytes),
      source: virtual ? 'virtual' : 'systeminformation',
    };
    return lastVitals;
  }

  /* ---------------- HTTP server ---------------- */

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '8mb' }));

  function authorizeControl(req) {
    if (!keys) return false;
    const expected = security.deriveToken(keys.macKey, 'control', peerId);
    return security.constantTimeEqual(String(req.get('x-swarm-token') || ''), expected);
  }

  function authorizeChunk(req) {
    if (!keys) return false;
    const requester = String(req.get('x-peer-id') || '');
    const tokenValue = String(req.get('x-peer-token') || '');
    if (!requester || !tokenValue) return false;
    return security.constantTimeEqual(tokenValue, security.deriveToken(keys.macKey, 'chunk', requester));
  }

  /** Applies simulated link latency + corruption to a ciphertext buffer. */
  function applyLinkFaults(ciphertext) {
    if (sim.corruptPercent <= 0) return ciphertext;
    if (Math.random() * 100 >= sim.corruptPercent) return ciphertext;
    const copy = Buffer.from(ciphertext);
    const index = crypto.randomInt(0, copy.length);
    copy[index] ^= 0xff;
    return copy;
  }

  /** Paces ciphertext at the simulated bandwidth cap (KB/s). */
  async function sendPaced(res, buffer) {
    const bytesPerSecond = Math.max(32, Number(sim.bandwidthKBps) || 0) * 1024;
    if (bytesPerSecond >= 20 * 1024 * 1024 || buffer.length <= 64 * 1024) {
      res.end(buffer);
      return;
    }
    const piece = 64 * 1024;
    const delayMs = Math.max(0, (Math.min(piece, buffer.length) / bytesPerSecond) * 1000);
    let offset = 0;
    while (offset < buffer.length) {
      if (res.destroyed) return;
      const slice = buffer.subarray(offset, offset + piece);
      offset += slice.length;
      res.write(slice);
      if (offset < buffer.length) await sleep(delayMs);
    }
    res.end();
  }

  app.get('/health', (req, res) => {
    res.json({
      ok: true,
      service: DISCOVERY.PEER_SERVICE_ID,
      proto: PROTO_VERSION,
      peerId,
      name,
      port,
      mode,
      virtual,
      killed: Boolean(sim.killed),
      registered,
    });
  });

  app.get('/chunk/:hash', async (req, res) => {
    if (!authorizeChunk(req)) return res.status(401).json({ error: 'Unauthorized chunk request' });
    if (sim.killed) return res.status(503).json({ error: 'Node unplugged (simulated)' });
    const hash = String(req.params.hash || '');
    if (!/^[0-9a-f]{64}$/.test(hash)) return res.status(400).json({ error: 'Bad chunk hash' });
    if (!storage.has(hash)) return res.status(404).json({ error: 'Chunk not held' });

    if (sim.latencyMs > 0) await sleep(Math.min(sim.latencyMs, 3000));

    let buffer;
    try {
      buffer = storage.readChunk(hash);
    } catch (err) {
      return res.status(404).json({ error: 'Chunk unreadable' });
    }
    const encrypted = security.encryptChunk(keys.encKey, buffer);
    const data = applyLinkFaults(encrypted.data);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': data.length,
      'x-iv': encrypted.iv.toString('base64'),
      'x-tag': encrypted.tag.toString('base64'),
      'cache-control': 'no-store',
    });
    totals.uploadedBytes += buffer.length;
    totals.chunksServed += 1;
    await sendPaced(res, data);
  });

  app.get('/api/status', (req, res) => {
    if (!authorizeControl(req)) return res.status(401).json({ error: 'Unauthorized' });
    res.json({
      peerId,
      name,
      port,
      mode,
      virtual,
      sandbox: sandboxDir,
      sim,
      vitals: lastVitals,
      totals,
      files: storage.listManifests().map((m) => ({
        fileId: m.fileId,
        name: m.name,
        chunkCount: m.chunkCount,
        held: storage.bitfield(m).length,
      })),
      library: storage.listLibrary(),
      chunks: storage.have.size,
      approvalPolicy,
      pendingConsents: [...consentInbox.values()],
    });
  });

  /**
   * Drag & drop target: streams a browser upload straight into this peer's
   * library, then shares it. Body is raw bytes (application/octet-stream),
   * so nothing is buffered in memory.
   */
  app.post('/api/library/upload', (req, res) => {
    if (!authorizeControl(req)) return res.status(401).json({ error: 'Unauthorized' });
    const requested = String(req.query.name || '').trim();
    if (!requested) return res.status(400).json({ error: 'name query parameter required' });
    const share = String(req.query.share || 'true') !== 'false';
    let safeName;
    let finalPath;
    let tmpPath;
    try {
      safeName = security.sanitizeFileName(requested);
      finalPath = storage.libraryPath(safeName);
      tmpPath = `${finalPath}.part`;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const started = Date.now();
    let bytes = 0;
    let failed = false;
    const out = fs.createWriteStream(tmpPath);
    const cleanup = (message) => {
      if (failed) return;
      failed = true;
      log('warn', `Upload aborted for ${safeName}: ${message}`);
      out.destroy();
      try {
        fs.unlinkSync(tmpPath);
      } catch (cleanupErr) {
        /* already gone */
      }
    };

    req.on('data', (buf) => {
      bytes += buf.length;
    });
    req.on('aborted', () => cleanup('browser closed the connection'));
    req.on('error', (err) => cleanup(err.message));
    out.on('error', (err) => {
      cleanup(err.message);
      if (!res.headersSent) res.status(500).json({ error: err.message });
    });
    out.on('finish', async () => {
      if (failed) return;
      try {
        fs.renameSync(tmpPath, finalPath);
        const size = fs.statSync(finalPath).size;
        let shared = null;
        let shareError = null;
        if (share) {
          try {
            shared = await shareLibraryFile(safeName);
          } catch (err) {
            // The bytes are already safe in library/: a sharing problem must
            // not look like a failed upload to the dashboard.
            shareError = err.message;
            log('warn', `Stored ${safeName} but could not share it: ${err.message}`);
          }
        }
        await heartbeat();
        log(
          'info',
          `Upload complete: ${safeName} (${(size / 1048576).toFixed(2)} MB) in ${Date.now() - started} ms${
            share ? (shareError ? ' [share failed]' : ' [shared]') : ''
          }`
        );
        if (!res.headersSent) res.json({ ok: true, name: safeName, size, shared, shareError });
      } catch (err) {
        if (!res.headersSent) res.status(500).json({ error: err.message });
      }
    });
    req.pipe(out);
  });

  /**
   * One control implementation, two transports: HTTP for LAN peers and the
   * relay socket for peers behind NAT/tunnel (the tracker cannot dial them).
   */
  async function applyControl(body = {}) {
    try {
      if (body.action === 'share') {
        const result = await shareLibraryFile(body.file);
        return { ok: true, ...result };
      }
      if (body.action === 'seed') {
        const result = await seedDataset(body);
        return { ok: true, ...result };
      }
      if (body.action === 'consent') {
        approvalPolicy = body.policy === 'ask' ? 'ask' : 'auto';
        log('info', `Consent policy: ${approvalPolicy === 'ask' ? 'ask before receiving' : 'accept incoming files'}`);
        return { ok: true, approvalPolicy };
      }
      if (body.action === 'consent-request') {
        const request = body.request || {};
        rememberConsent(request);
        log(
          'warn',
          `Consent needed: ${request.fromPeerName || 'a peer'} wants to send ${request.fileName || 'a file'}` +
            ` (${request.newBytes || 0} B new) - allow it in the dashboard`
        );
        return { ok: true, pending: consentInbox.size };
      }
      if (body.action === 'reset') {
        let manifest = storage.getManifest(body.fileId);
        if (!manifest && body.manifest) manifest = storage.addManifest(body.manifest);
        if (!manifest) {
          // A fresh leecher has never seen this manifest: there is nothing
          // to wipe, which is exactly the state the chaos audit wants.
          log('info', 'Reset requested for a file this peer does not know yet (no-op)');
          return { ok: true, removed: 0, held: 0, known: false };
        }
        const removed = storage.clearFile(manifest, { keepShared: false });
        await heartbeat();
        log('info', `Cleared ${removed} chunks of ${manifest.name} (chaos reset)`);
        return { ok: true, removed, held: storage.bitfield(manifest).length, known: true };
      }

      if (body.batteryPercent !== undefined) sim.batteryPercent = Number(body.batteryPercent);
      if (body.latencyMs !== undefined) sim.latencyMs = Math.max(0, Number(body.latencyMs));
      if (body.bandwidthKBps !== undefined) sim.bandwidthKBps = Math.max(32, Number(body.bandwidthKBps));
      if (body.corruptPercent !== undefined) {
        sim.corruptPercent = Math.max(0, Math.min(100, Number(body.corruptPercent)));
      }
      if (body.powerProfile === 'ac' || body.powerProfile === 'battery' || body.powerProfile === 'auto') {
        sim.powerProfile = body.powerProfile;
      }
      if (body.killed !== undefined) sim.killed = Boolean(body.killed);
      if (sim.powerProfile === 'battery') {
        sim.batteryPercent = Math.max(0, Math.min(100, Number(sim.batteryPercent)));
      }
      log(
        'info',
        `Sim updated: ${JSON.stringify({
          battery: sim.batteryPercent,
          profile: sim.powerProfile,
          latency: sim.latencyMs,
          bw: sim.bandwidthKBps,
          corrupt: sim.corruptPercent,
          killed: sim.killed,
        })}`
      );
      return { ok: true, sim };
    } catch (err) {
      const error = new Error(err.message);
      error.statusCode = 500;
      throw error;
    }
  }

  app.post('/api/control', async (req, res) => {
    if (!authorizeControl(req)) return res.status(401).json({ error: 'Unauthorized' });
    try {
      return res.json(await applyControl(req.body || {}));
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  const server = http.createServer(app);
  // Large uploads (a 4 GB file over Wi-Fi can take many minutes) must not be
  // cut off by Node's default 5-minute request timeout.
  server.requestTimeout = 0;
  server.headersTimeout = 120000;
  server.keepAliveTimeout = 65000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  /* ---------------- file sharing / seeding ---------------- */

  /** Chunks a library file, ingests its chunks, signs + announces the manifest. */
  async function shareLibraryFile(fileName) {
    if (!keys) throw new Error('Peer is not registered yet');
    const safeName = security.sanitizeFileName(fileName);
    const filePath = storage.libraryPath(safeName);
    if (!fs.existsSync(filePath)) throw new Error(`File not found in library: ${safeName}`);

    const stat = fs.statSync(filePath);
    const started = Date.now();
    // Adaptive chunking: KB-sized files get KB-sized chunks, so a later
    // revision shares most chunks instead of invalidating one huge chunk.
    const { chunks, fileHash, chunker } = chunkFile(filePath, { adaptive: true });
    const core = buildManifest({ name: safeName, size: stat.size, fileHash, chunks, chunker });
    const manifest = {
      ...core,
      signature: security.signPayload(keys.macKey, core),
      ownerPeerId: peerId,
      createdAt: Date.now(),
    };

    // Ingest every chunk so this peer can seed immediately.
    const fd = fs.openSync(filePath, 'r');
    try {
      for (const chunk of manifest.chunks) {
        if (storage.has(chunk.hash)) continue;
        const buffer = Buffer.allocUnsafe(chunk.len);
        fs.readSync(fd, buffer, 0, chunk.len, chunk.off);
        await storage.writeChunk(chunk.hash, buffer);
      }
    } finally {
      fs.closeSync(fd);
    }

    storage.addManifest(manifest);
    const response = await requestJson(`${trackerUrl}/api/announce`, {
      method: 'POST',
      body: { peerId, token, manifest },
      timeoutMs: 30000,
    });
    await heartbeat();
    log(
      'info',
      `Shared ${safeName}: ${manifest.chunkCount} chunks, ${(manifest.size / 1048576).toFixed(2)} MB in ${Date.now() - started} ms`
    );
    return {
      fileId: manifest.fileId,
      name: manifest.name,
      chunkCount: manifest.chunkCount,
      size: manifest.size,
      announce: response,
    };
  }

  async function seedDataset(body) {
    const { ensureDatasets } = require('../scripts/make-datasets');
    const name = security.sanitizeFileName(body.name || 'Dataset_v1.bin');
    const sizeMB = Math.max(1, Math.min(512, Number(body.sizeMB) || 32));
    const isV2 = /v2/i.test(name);
    const datasets = ensureDatasets({ dir: path.join(sandboxDir, 'generated'), sizeMB });
    const source = isV2 ? datasets.v2 : datasets.v1;
    storage.importLibraryFile(source, name);
    log('info', `Seeded ${name} (${sizeMB} MB) into the library`);
    if (body.share === false) return { seeded: name };
    const shared = await shareLibraryFile(name);
    return { seeded: name, ...shared };
  }

  /* ---------------- registration + heartbeat ---------------- */

  async function register() {
    const vitals = await collectVitals();
    const response = await requestJson(`${trackerUrl}/api/register`, {
      method: 'POST',
      body: {
        pin,
        peerId,
        name,
        port,
        mode,
        isVirtual: virtual,
        address: advertise,
        relayOnly,
        approvalPolicy,
        sim,
        vitals,
        library: storage.listLibrary(),
      },
      timeoutMs: 8000,
    });
    token = response.token;
    if (response.peerId) peerId = response.peerId;
    keys = security.deriveSessionKeys(pin, response.swarmSalt);
    registered = true;
    return response;
  }

  function fileBitfield() {
    const files = {};
    for (const manifest of storage.listManifests()) {
      files[manifest.fileId] = storage.bitfield(manifest);
    }
    return files;
  }

  async function heartbeat() {
    if (!registered) return null;
    const vitals = lastVitals || (await collectVitals());
    try {
      return await requestJson(`${trackerUrl}/api/heartbeat`, {
        method: 'POST',
        body: {
          peerId,
          token,
          port,
          relayOnly,
          sim,
          vitals,
          totals,
          files: fileBitfield(),
          library: storage.listLibrary(),
        },
        timeoutMs: 6000,
      });
    } catch (err) {
      if (!options.quiet) log('warn', `Heartbeat failed: ${err.message}`);
      return null;
    }
  }

  /* ---------------- relay serving ---------------- */

  async function serveRelay(msg) {
    const { requestId, requesterId, hash } = msg || {};
    if (!socket || !requestId) return;
    try {
      if (sim.killed) throw new Error('node unplugged (simulated)');
      if (!storage.has(hash)) throw new Error('chunk not held');
      if (sim.latencyMs > 0) await sleep(Math.min(sim.latencyMs, 3000));
      const buffer = storage.readChunk(hash);
      const encrypted = security.encryptChunk(keys.encKey, buffer);
      const data = applyLinkFaults(encrypted.data);
      totals.uploadedBytes += buffer.length;
      totals.chunksServed += 1;
      socket.emit('relay:chunk', {
        requestId,
        requesterId,
        ok: true,
        iv: encrypted.iv,
        tag: encrypted.tag,
        data,
      });
    } catch (err) {
      socket.emit('relay:chunk', { requestId, requesterId, ok: false, error: err.message });
    }
  }

  /* ---------------- job execution ---------------- */

  async function handleJobStart(msg) {
    const { jobId, manifest } = msg || {};
    if (!jobId || !manifest) return;
    if (activeJobs.has(jobId)) return;
    // Enforcement lives on the receiver, not only in the sender's UI: while
    // this peer asks for approval, an unapproved dispatch is refused outright.
    if (approvalPolicy === 'ask' && !(msg.approval && msg.approval.mode)) {
      log('warn', `Refused ${manifest.name}: this peer did not approve the transfer`);
      if (socket) socket.emit('job:failed', { jobId, error: 'receiver did not approve this transfer' });
      return;
    }
    if (msg.approval && msg.approval.mode) {
      consentInbox.delete(msg.approval.requestId);
    }
    if (msg.peers) scheduler.setPeers(msg.peers);
    activeJobs.set(jobId, true);
    storage.addManifest(manifest);
    log('info', `Downloading ${manifest.name} (${manifest.chunkCount} chunks) [${jobId}]`);
    try {
      const summary = await scheduler.download({ jobId, manifest });
      totals.downloadedBytes += summary.bytesDownloaded;
      totals.chunksFetched += summary.chunksDownloaded;
      log(
        'info',
        `Completed ${manifest.name} in ${summary.durationMs} ms | ${summary.savingsPercent}% saved | SHA-256 ${summary.sha256Ok ? 'OK' : 'FAIL'}`
      );
    } catch (err) {
      log('warn', `Job ${jobId} failed: ${err.message}`);
      if (socket) socket.emit('job:failed', { jobId, error: err.message });
    } finally {
      activeJobs.delete(jobId);
      await heartbeat();
    }
  }

  /* ---------------- boot sequence ---------------- */

  trackerUrl = await resolveTrackerUrl({ args, config, nic, virtual, log });
  log(
    'info',
    `Peer "${name}" (${peerId}) on ${nic.address || '127.0.0.1'}:${port} (announcing ${advertise}) -> tracker ${trackerUrl}`
  );
  if (!forceRelay && !allowDirect && !isLanHost(trackerUrl)) {
    relayOnly = true;
    log(
      'info',
      'Tracker is on a different network: relay-only mode (this peer cannot accept inbound connections). Every chunk goes through the host relay.'
    );
  }

  // Registration retry loop: the tracker may still be booting.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await register();
      log('info', 'Registered with tracker (Room PIN accepted)');
      break;
    } catch (err) {
      if (attempt === 1) log('warn', `Registration failed: ${err.message} - retrying`);
      if (attempt >= 40) throw new Error(`Could not register with tracker: ${err.message}`);
      await sleep(1500);
    }
  }

  // Derive AES/HMAC keys cached above; build transports now that keys exist.
  const fetchDirect = createDirectFetcher({
    peerId,
    keys,
    timeoutMs: TIMING.DIRECT_TIMEOUT_MS,
    stallMs: TIMING.STALL_MS,
  });
  const ref = { socket: null };
  let relayFetcher = null;
  const fetchRelay = (peer, hash) => {
    // One relay fetcher per process: re-creating it would stack listeners
    // on the socket for every chunk request.
    if (!relayFetcher) relayFetcher = createRelayFetcher({ peerId, keys, socket: ref.socket });
    return relayFetcher(peer, hash);
  };

  scheduler = new SwarmScheduler({
    peerId,
    storage,
    workers: Number(config.scheduler.workers) || 4,
    stallMs: Number(config.scheduler.stallMs) || TIMING.STALL_MS,
    relayOnly,
    fetchDirect,
    fetchRelay,
    report: (event, payload) => {
      if (ref.socket && ref.socket.connected) ref.socket.emit(event, payload);
    },
    log,
  });

  socket = ioClient(trackerUrl, {
    auth: { pin, peerId, token },
    reconnection: true,
    reconnectionDelay: 800,
    reconnectionDelayMax: 5000,
    transports: ['websocket', 'polling'],
  });
  ref.socket = socket;

  socket.on('connect', () => {
    log('info', 'Relay socket connected');
  });
  socket.on('connect_error', (err) => {
    log('warn', `Relay socket error: ${err.message}`);
  });
  socket.on('swarm:peers', (msg) => {
    if (msg && msg.peers) scheduler.setPeers(msg.peers);
  });
  socket.on('relay:fetch', (msg) => {
    serveRelay(msg);
  });
  socket.on('transfer:request', (msg) => {
    rememberConsent(msg);
    log(
      'warn',
      `Consent needed: ${msg.fromPeerName || 'a peer'} wants to send ${msg.fileName || 'a file'}` +
        ` (${msg.newBytes || 0} B new) - allow it in the dashboard`
    );
  });
  socket.on('transfer:decision', (msg) => {
    const request = msg && msg.request;
    if (!request || !request.id) return;
    consentInbox.delete(request.id);
    log(
      'info',
      request.decision === 'deny'
        ? `Denied ${request.fileName} from ${request.fromPeerName}`
        : `Allowed ${request.fileName} from ${request.fromPeerName} (${request.decision})`
    );
  });
  socket.on('job:start', (msg) => {
    handleJobStart(msg);
  });
  socket.on('job:cancel', (msg) => {
    if (msg && msg.jobId) scheduler.cancel(msg.jobId);
  });
  // Control over the relay socket: the only path that works for a peer the
  // tracker cannot dial (NAT / tunnel / port-forward missing).
  socket.on('peer:control', async (msg, ack) => {
    try {
      const result = await applyControl((msg && msg.body) || {});
      if (typeof ack === 'function') ack({ ok: true, result });
    } catch (err) {
      log('warn', `Remote control failed: ${err.message}`);
      if (typeof ack === 'function') ack({ ok: false, error: err.message });
    }
  });
  socket.on('peer:ping', (msg, ack) => {
    if (typeof ack === 'function') ack({ ok: true, at: Date.now() });
  });
  // Drag & drop through the relay: the tracker slices the upload and we append
  // each slice to a .part file, then rename + share on eof. Works behind NAT.
  const relayUploads = new Map();
  socket.on('peer:upload', async (msg, ack) => {
    const reply = (payload) => {
      if (typeof ack === 'function') ack(payload);
    };
    try {
      const uploadId = msg && msg.uploadId;
      const name = msg && msg.name;
      if (!uploadId || !name) throw new Error('uploadId and name are required');
      let up = relayUploads.get(uploadId);
      if (!up) {
        const safeName = security.sanitizeFileName(name);
        const finalPath = storage.libraryPath(safeName);
        const tmpPath = `${finalPath}.part`;
        up = { safeName, finalPath, tmpPath, fd: fs.openSync(tmpPath, 'w'), bytes: 0 };
        relayUploads.set(uploadId, up);
      }
      if (msg.data) {
        const buf = Buffer.isBuffer(msg.data) ? msg.data : Buffer.from(msg.data);
        fs.writeSync(up.fd, buf);
        up.bytes += buf.length;
      }
      if (msg.eof) {
        try {
          fs.fsyncSync(up.fd);
        } finally {
          fs.closeSync(up.fd);
        }
        relayUploads.delete(uploadId);
        fs.renameSync(up.tmpPath, up.finalPath);
        let shared = null;
        let shareError = null;
        if (String(msg.share) !== 'false') {
          try {
            shared = await shareLibraryFile(up.safeName);
          } catch (err) {
            // The bytes are in library/: report the sharing problem without
            // turning a completed multi-GB upload into a failure.
            shareError = err.message;
            log('warn', `Stored ${up.safeName} but could not share it: ${err.message}`);
          }
        }
        await heartbeat();
        log('info', `Relay upload complete: ${up.safeName} (${up.bytes} bytes)`);
        reply({ ok: true, result: { ok: true, name: up.safeName, size: up.bytes, shared, shareError } });
        return;
      }
      reply({ ok: true, uploaded: up.bytes });
    } catch (err) {
      const failedId = msg && msg.uploadId;
      const pending = failedId ? relayUploads.get(failedId) : null;
      if (pending) {
        try {
          fs.closeSync(pending.fd);
        } catch (closeErr) {
          /* already closed */
        }
        try {
          fs.unlinkSync(pending.tmpPath);
        } catch (unlinkErr) {
          /* already gone */
        }
        relayUploads.delete(failedId);
      }
      log('warn', `Relay upload failed: ${err.message}`);
      reply({ ok: false, error: err.message });
    }
  });

  await collectVitals();
  await heartbeat();

  const vitalsTimer = setInterval(() => {
    collectVitals().catch(() => {});
  }, TIMING.VITALS_MS);
  const heartbeatTimer = setInterval(() => {
    heartbeat().catch(() => {});
  }, TIMING.HEARTBEAT_MS);

  // Optional: auto-share demo datasets once the swarm link is live.
  const autoShare = args['auto-share'] || options.autoShare;
  if (autoShare) {
    const names = String(autoShare) === 'true' ? storage.listLibrary().map((f) => f.name) : [String(autoShare)];
    setTimeout(async () => {
      for (const fileName of names) {
        try {
          if (!fs.existsSync(storage.libraryPath(security.sanitizeFileName(fileName)))) continue;
          await shareLibraryFile(fileName);
        } catch (err) {
          log('warn', `Auto-share failed for ${fileName}: ${err.message}`);
        }
      }
    }, 1200);
  }

  if (!options.quiet) {
    // eslint-disable-next-line no-console
    console.log('');
    // eslint-disable-next-line no-console
    console.log(
      `  PEER READY  |  ${peerId}  |  ${host}:${port}  |  ${mode} mode  |  announcing ${advertise}${relayOnly ? '  |  RELAY-ONLY' : ''}`
    );
    // eslint-disable-next-line no-console
    console.log(`  Sandbox     |  ${sandboxDir}`);
    // eslint-disable-next-line no-console
    console.log(`  Tracker     |  ${trackerUrl}`);
    // eslint-disable-next-line no-console
    console.log(`  Chunks      |  ${storage.have.size} held on disk`);
    // eslint-disable-next-line no-console
    console.log('');
  }

  async function close() {
    clearInterval(vitalsTimer);
    clearInterval(heartbeatTimer);
    if (socket) {
      try {
        socket.close();
      } catch (err) {
        /* ignore */
      }
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    peerId,
    name,
    port,
    trackerUrl,
    sandboxDir,
    storage,
    server,
    close,
    getSim: () => ({ ...sim }),
    getVitals: () => lastVitals,
    getApprovalPolicy: () => approvalPolicy,
    shareLibraryFile,
  };
}

/* ------------------------------------------------------------------ *
 * CLI entry
 * ------------------------------------------------------------------ */

async function mainFromCli() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const peer = await startPeer({ args, config });
  const shutdown = async (signal) => {
    // eslint-disable-next-line no-console
    console.log(`\n[peer] ${signal} received, leaving the swarm...`);
    await peer.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  mainFromCli().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[peer] Fatal:', err.message);
    process.exit(1);
  });
}

module.exports = {
  startPeer,
  selectPhysicalNic,
  probeSubnet,
  discoverViaMdns,
  resolveTrackerUrl,
  findFreePort,
  parseArgs,
};
