'use strict';

/**
 * shared/security.js
 * ------------------------------------------------------------------
 * Zero-trust swarm security primitives:
 *   - 6-digit Room PIN generation / validation / formatting
 *   - PBKDF2-SHA256 session key derivation (AES-256-GCM + HMAC-SHA256)
 *   - AES-256-GCM chunk encryption with a unique 12-byte IV + 16-byte tag
 *   - HMAC-SHA256 manifest / token signing with timing-safe verification
 *   - Strict path.resolve() sandbox jail (directory traversal defence)
 *
 * No native addons are used - everything rides on Node's built-in
 * `crypto` module so the app runs on a portable signed node.exe.
 */

const crypto = require('crypto');
const path = require('path');

const { CRYPTO } = require('./constants');

class SecurityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SecurityError';
    this.code = 'ESECURITY';
  }
}

/* ------------------------------------------------------------------ *
 * Room PIN
 * ------------------------------------------------------------------ */

/** Strips formatting so "849-210" and "849 210" are the same PIN. */
function normalizePin(pin) {
  if (pin === null || pin === undefined) return '';
  return String(pin).replace(/[^0-9]/g, '');
}

function isValidPin(pin) {
  return normalizePin(pin).length === CRYPTO.PIN_LENGTH;
}

/** Human friendly form used on launcher banners: 849-210 */
function formatPin(pin) {
  const p = normalizePin(pin);
  if (p.length !== CRYPTO.PIN_LENGTH) return p;
  return `${p.slice(0, 3)}-${p.slice(3)}`;
}

/** Cryptographically random 6-digit PIN (100000-999999). */
function generateRoomPin() {
  return String(crypto.randomInt(100000, 1000000));
}

/** Timing-safe comparison for PINs, tokens and signatures. */
function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a === null || a === undefined ? '' : a));
  const bufB = Buffer.from(String(b === null || b === undefined ? '' : b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPin(candidate, expected) {
  const norm = normalizePin(candidate);
  if (!isValidPin(norm)) return false;
  return constantTimeEqual(norm, normalizePin(expected));
}

/* ------------------------------------------------------------------ *
 * Key derivation
 * ------------------------------------------------------------------ */

const keyCache = new Map();

/**
 * PBKDF2-SHA256(Room PIN, Swarm Salt) -> 64 bytes, split into an
 * AES-256 key and an HMAC-SHA256 key. Derived once per process and
 * memoized because PBKDF2 is intentionally expensive.
 */
function deriveSessionKeys(pin, saltHex) {
  const norm = normalizePin(pin);
  if (!isValidPin(norm)) throw new SecurityError('Room PIN must be 6 digits');
  if (typeof saltHex !== 'string' || !/^[0-9a-f]{16,128}$/i.test(saltHex)) {
    throw new SecurityError('Invalid swarm salt');
  }
  const cacheKey = `${norm}:${saltHex.toLowerCase()}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;

  const material = crypto.pbkdf2Sync(
    norm,
    Buffer.from(saltHex, 'hex'),
    CRYPTO.PBKDF2_ITERATIONS,
    CRYPTO.KEY_LEN,
    CRYPTO.PBKDF2_DIGEST
  );

  const keys = Object.freeze({
    pin: norm,
    salt: saltHex.toLowerCase(),
    encKey: material.subarray(0, 32),
    macKey: material.subarray(32, 64),
  });
  keyCache.set(cacheKey, keys);
  return keys;
}

function generateSalt() {
  return crypto.randomBytes(CRYPTO.SALT_BYTES).toString('hex');
}

/* ------------------------------------------------------------------ *
 * AES-256-GCM chunk encryption
 * ------------------------------------------------------------------ */

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  throw new SecurityError('Invalid binary payload');
}

/**
 * Encrypts a chunk payload. Every chunk gets a fresh random 12-byte IV,
 * so identical chunks never produce identical ciphertext on the wire.
 */
function encryptChunk(encKey, plaintext) {
  const plain = asBuffer(plaintext);
  const iv = crypto.randomBytes(CRYPTO.IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv, tag, data };
}

/** Decrypts + authenticates. Tampered ciphertext throws SecurityError. */
function decryptChunk(encKey, payload) {
  try {
    const iv = asBuffer(payload.iv);
    const tag = asBuffer(payload.tag);
    const data = asBuffer(payload.data);
    if (iv.length !== CRYPTO.IV_BYTES || tag.length !== CRYPTO.TAG_BYTES) {
      throw new SecurityError('Malformed encrypted chunk envelope');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    throw new SecurityError('Chunk authentication failed (AES-256-GCM)');
  }
}

/* ------------------------------------------------------------------ *
 * HMAC-SHA256 signing
 * ------------------------------------------------------------------ */

/** Deterministic JSON so signatures survive key reordering. */
function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
}

function hmacHex(macKey, payload) {
  const text = typeof payload === 'string' ? payload : canonicalize(payload);
  return crypto.createHmac('sha256', macKey).update(text).digest('hex');
}

function signPayload(macKey, payload) {
  return hmacHex(macKey, payload);
}

function verifySignature(macKey, payload, signature) {
  if (!signature || typeof signature !== 'string') return false;
  return constantTimeEqual(hmacHex(macKey, payload), signature);
}

/** Short deterministic token used for peer authentication. */
function deriveToken(macKey, ...parts) {
  return crypto
    .createHmac('sha256', macKey)
    .update(parts.join('|'))
    .digest('hex')
    .slice(0, CRYPTO.TOKEN_BYTES * 2);
}

/* ------------------------------------------------------------------ *
 * Sandbox path jail
 * ------------------------------------------------------------------ */

/**
 * Resolves `requested` inside `sandboxDir`, refusing anything that
 * escapes it ("../", absolute paths outside, NUL bytes).
 */
function safeResolve(sandboxDir, requested) {
  if (requested === null || requested === undefined) {
    throw new SecurityError('Path is required');
  }
  const raw = String(requested);
  if (raw.includes('\0')) throw new SecurityError('Illegal path character');
  const root = path.resolve(sandboxDir);
  const target = path.resolve(root, raw);
  const rel = path.relative(root, target);
  if (rel === '') return target;
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SecurityError(`Path escapes sandbox jail: ${raw}`);
  }
  return target;
}

/** True when `candidate` is inside `sandboxDir` (no throw). */
function isInsideSandbox(sandboxDir, candidate) {
  try {
    safeResolve(sandboxDir, candidate);
    return true;
  } catch (err) {
    return false;
  }
}

/** Strips directories / control chars from a user supplied file name. */
function sanitizeFileName(name, fallback = 'file.bin') {
  let out = String(name === null || name === undefined ? '' : name)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .trim();
  if (out === '' || out === '.' || out === '..') out = fallback;
  if (out.length > 180) out = out.slice(0, 180);
  return out;
}

module.exports = {
  SecurityError,
  normalizePin,
  isValidPin,
  formatPin,
  generateRoomPin,
  verifyPin,
  constantTimeEqual,
  deriveSessionKeys,
  generateSalt,
  encryptChunk,
  decryptChunk,
  canonicalize,
  hmacHex,
  signPayload,
  verifySignature,
  deriveToken,
  safeResolve,
  isInsideSandbox,
  sanitizeFileName,
};
