'use strict';

/**
 * shared/httpUtils.js
 * ------------------------------------------------------------------
 * Small JSON-over-HTTP + monotonic RTT helpers shared by the tracker
 * and the peer daemon. RTT is always measured with
 * `process.hrtime.bigint()` on the *sender* side, which makes latency
 * readings immune to clock skew between lab PCs.
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');

function requestJson(url, { method = 'GET', body = null, headers = {}, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      reject(new Error(`Invalid URL: ${url}`));
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (err) {
            json = null;
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(json);
          } else {
            const error = new Error((json && json.error) || `HTTP ${res.statusCode}`);
            error.statusCode = res.statusCode;
            error.body = json;
            reject(error);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Sender-side monotonic round-trip ping. Returns milliseconds, or
 * `null` when the peer is unreachable.
 */
function pingRtt(url, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(url);
    } catch (err) {
      resolve(null);
      return;
    }
    const start = process.hrtime.bigint();
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname || '/health',
        method: 'GET',
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          const ns = Number(process.hrtime.bigint() - start);
          done(ns / 1e6);
        });
        res.on('error', () => done(null));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done(null);
    });
    req.on('error', () => done(null));
    req.end();
  });
}

module.exports = { requestJson, pingRtt };
