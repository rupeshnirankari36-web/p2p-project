'use strict';

/**
 * shared/config.js
 * ------------------------------------------------------------------
 * Loads config.json once and merges per-run CLI overrides. Every entry
 * point (tracker, peer, supervisor, benchmark) reads ports/paths here
 * so a single config.json drives the whole swarm.
 */

const fs = require('fs');
const path = require('path');

const { ROOT_DIR, PORTS } = require('./constants');

let cached = null;

function loadConfig(configPath) {
  if (cached && !configPath) return cached;
  const file = configPath || path.join(ROOT_DIR, 'config.json');
  let parsed = {};
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    parsed = {};
  }
  const config = {
    protoVersion: '4.0.0',
    mode: 'physical',
    tracker: {
      port: PORTS.TRACKER,
      host: '0.0.0.0',
      stateFile: './workspace/tracker/state.json',
      pin: null,
      ...(parsed.tracker || {}),
    },
    peer: {
      portBase: PORTS.PEER_BASE,
      trackerUrl: null,
      pin: null,
      sandbox: './workspace/peer',
      name: null,
      ...(parsed.peer || {}),
    },
    virtualLab: {
      nodes: 5,
      datasetMb: 24,
      supervisorPort: PORTS.SUPERVISOR,
      root: './virtual-lab',
      autoShare: true,
      ...(parsed.virtualLab || {}),
    },
    dashboard: {
      dist: './dashboard/dist',
      devPort: PORTS.DASHBOARD_DEV,
      ...(parsed.dashboard || {}),
    },
    scheduler: {
      workers: 4,
      stallMs: 2000,
      directTimeoutMs: 1500,
      ...(parsed.scheduler || {}),
    },
    ...parsed,
  };
  if (!configPath) cached = config;
  return config;
}

/** Resolves a possibly-relative config path against the project root. */
function resolvePath(p) {
  if (!p) return null;
  return path.isAbsolute(p) ? p : path.resolve(ROOT_DIR, p);
}

module.exports = { loadConfig, resolvePath };
