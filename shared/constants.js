'use strict';

/**
 * shared/constants.js
 * ------------------------------------------------------------------
 * Single source of truth for protocol constants, FastCDC thresholds,
 * S-Score weights, ports and timing budgets. Every other module pulls
 * its numbers from here so the physical lab build and the virtual
 * simulator stay byte-for-byte identical.
 */

const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');

const PROTO_VERSION = '4.0.0';

const KIB = 1024;
const MIB = 1024 * KIB;

/** User-space, unprivileged ports only (never below 1024). */
const PORTS = {
  TRACKER: 4000,
  PEER_BASE: 5001,
  PEER_LAST: 5099,
  SUPERVISOR: 4100,
  DASHBOARD_DEV: 3001,
};

/** FastCDC content-defined chunking thresholds (blueprint section 4.1). */
const FASTCDC = {
  MIN: 256 * KIB, // 262,144 bytes
  AVG: 1 * MIB, // 1,048,576 bytes
  MAX: 4 * MIB, // 4,194,304 bytes
  // Normalized chunking: stricter mask below C_avg, relaxed mask above it.
  // (20/19 bits yields a measured ~1.0 MB average chunk size and ~98%
  // chunk reuse after a 200-byte prepend on a 32 MB+ dataset.)
  MASK_SMALL_BITS: 20,
  MASK_LARGE_BITS: 19,
  GEAR_SEED: 0x1f3a5b7d,
};

/** Fixed-size chunker used only by the byte-shift benchmark. */
const FIXED_CHUNK_SIZE = 1 * MIB;

/** S-Score weights (blueprint section 4.2). */
const SCORE = {
  W_POWER: 0.4,
  W_LATENCY: 0.25,
  W_RECIPROCITY: 0.2,
  W_LOAD: 0.15,
  POWER_RESTRICTED: 25, // battery % below this == POWER_RESTRICTED
  MIN: -100,
  MAX: 100,
};

/** Health ring thresholds for the topology graph. */
const HEALTH = {
  GREEN: 70,
  AMBER: 40,
};

/** Timing budgets (blueprint sections 3.1 / 6). */
const TIMING = {
  DIRECT_TIMEOUT_MS: 1500,
  STALL_MS: 2000,
  DIRECT_RETRY_MS: 1000,
  HEARTBEAT_MS: 2000,
  VITALS_MS: 3000,
  OFFLINE_AFTER_MS: 8000,
  DISCOVERY_MDNS_MS: 3000,
  SUBNET_PROBE_TIMEOUT_MS: 400,
  SUBNET_PROBE_CONCURRENCY: 32,
  TRACKER_PROBE_MS: 5000,
  // How long a receiver has to allow an incoming transfer before it expires.
  APPROVAL_TTL_MS: 120000,
};

/** Discovery constants. */
const DISCOVERY = {
  MDNS_SERVICE: '_p2p-v4._tcp.local',
  SERVICE_NAME: 'p2p-v4-tracker',
  SERVICE_TYPE: 'p2p-v4',
  HEALTH_SERVICE_ID: 'p2p-swarm-tracker',
  PEER_SERVICE_ID: 'p2p-swarm-peer',
};

/** Cryptography parameters (blueprint section 2.3). */
const CRYPTO = {
  PBKDF2_ITERATIONS: Number(process.env.P2P_PBKDF2_ITERATIONS || 100000),
  PBKDF2_DIGEST: 'sha256',
  KEY_LEN: 64, // 32 bytes AES-256 key + 32 bytes HMAC-SHA256 key
  IV_BYTES: 12,
  TAG_BYTES: 16,
  SALT_BYTES: 16,
  TOKEN_BYTES: 24,
  PIN_LENGTH: 6,
};

/** Scheduler defaults. */
const SCHEDULER = {
  WORKERS: 4,
  STALL_MS: TIMING.STALL_MS,
  DIRECT_TIMEOUT_MS: TIMING.DIRECT_TIMEOUT_MS,
  PEER_RTT_CACHE_MS: 10000,
  PENALTY_DECAY_MS: 30000,
};

/** Simulator defaults for a freshly spawned virtual node. */
const SIM_DEFAULTS = {
  powerProfile: 'ac', // 'ac' | 'battery'
  batteryPercent: 100,
  latencyMs: 0,
  bandwidthKBps: 102400, // 100 MB/s = effectively unlimited on localhost
  corruptPercent: 0,
  killed: false,
};

/** Ring buffer size for animated packet beams sent to the dashboard. */
const PACKET_BUFFER = 250;

const STATE_VERSION = 1;

module.exports = {
  ROOT_DIR,
  PROTO_VERSION,
  KIB,
  MIB,
  PORTS,
  FASTCDC,
  FIXED_CHUNK_SIZE,
  SCORE,
  HEALTH,
  TIMING,
  DISCOVERY,
  CRYPTO,
  SCHEDULER,
  SIM_DEFAULTS,
  PACKET_BUFFER,
  STATE_VERSION,
};
