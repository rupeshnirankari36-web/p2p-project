'use strict';

require('../helpers/env');

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  generateRoomPin,
  normalizePin,
  formatPin,
  isValidPin,
  verifyPin,
  constantTimeEqual,
  deriveSessionKeys,
  generateSalt,
  encryptChunk,
  decryptChunk,
  signPayload,
  verifySignature,
  canonicalize,
  safeResolve,
  isInsideSandbox,
  sanitizeFileName,
  SecurityError,
} = require('../../shared/security');

const SALT_A = 'a'.repeat(32);
const SALT_B = 'b'.repeat(32);

test('room PIN generation and formatting', () => {
  const pin = generateRoomPin();
  assert.match(pin, /^[0-9]{6}$/);
  assert.equal(formatPin(pin), `${pin.slice(0, 3)}-${pin.slice(3)}`);
  assert.equal(normalizePin('849-210'), '849210');
  assert.equal(normalizePin(' 849 210 '), '849210');
  assert.equal(isValidPin('849-210'), true);
  assert.equal(isValidPin('84921'), false);
  assert.equal(isValidPin('abcdef'), false);
  assert.equal(verifyPin('849-210', '849210'), true);
  assert.equal(verifyPin('849211', '849210'), false);
  assert.equal(verifyPin('', '849210'), false);
  assert.equal(constantTimeEqual('abc', 'abc'), true);
  assert.equal(constantTimeEqual('abc', 'abd'), false);
  assert.equal(constantTimeEqual('abc', 'abcd'), false);
});

test('PBKDF2 session keys are deterministic, cached and PIN bound', () => {
  const keys1 = deriveSessionKeys('849210', SALT_A);
  const keys2 = deriveSessionKeys('849-210', SALT_A);
  assert.equal(keys1, keys2, 'derived keys must be memoized');
  assert.equal(keys1.encKey.length, 32);
  assert.equal(keys1.macKey.length, 32);
  assert.notDeepEqual(keys1.encKey, keys1.macKey);

  const otherPin = deriveSessionKeys('111111', SALT_A);
  assert.notDeepEqual(otherPin.encKey, keys1.encKey);

  const otherSalt = deriveSessionKeys('849210', SALT_B);
  assert.notDeepEqual(otherSalt.encKey, keys1.encKey);

  assert.throws(() => deriveSessionKeys('12345', SALT_A), SecurityError);
  assert.throws(() => deriveSessionKeys('849210', 'zz'), SecurityError);
  assert.match(generateSalt(), /^[0-9a-f]{32}$/);
});

test('AES-256-GCM round-trips arbitrary chunk payloads', () => {
  const { encKey } = deriveSessionKeys('849210', SALT_A);
  const payload = Buffer.from('chunk payload '.repeat(5000));
  const sealed = encryptChunk(encKey, payload);
  assert.equal(sealed.iv.length, 12);
  assert.equal(sealed.tag.length, 16);
  assert.equal(sealed.data.length, payload.length);
  assert.notDeepEqual(sealed.data.subarray(0, 32), payload.subarray(0, 32));

  const opened = decryptChunk(encKey, sealed);
  assert.deepEqual(opened, payload);
});

test('every chunk gets a unique 12-byte IV (no ECB-style repeats)', () => {
  const { encKey } = deriveSessionKeys('849210', SALT_A);
  const payload = Buffer.alloc(4096, 7);
  const first = encryptChunk(encKey, payload);
  const second = encryptChunk(encKey, payload);
  assert.notDeepEqual(first.iv, second.iv);
  assert.notDeepEqual(first.data, second.data);
  assert.deepEqual(decryptChunk(encKey, first), payload);
  assert.deepEqual(decryptChunk(encKey, second), payload);
});

test('tampered ciphertext and tampered tags are rejected', () => {
  const { encKey } = deriveSessionKeys('849210', SALT_A);
  const payload = Buffer.from('sensitive chunk bytes');
  const sealed = encryptChunk(encKey, payload);

  const flipData = { ...sealed, data: Buffer.from(sealed.data) };
  flipData.data[3] ^= 0xff;
  assert.throws(() => decryptChunk(encKey, flipData), /authentication failed/);

  const flipTag = { ...sealed, tag: Buffer.from(sealed.tag) };
  flipTag.tag[0] ^= 0xff;
  assert.throws(() => decryptChunk(encKey, flipTag), /authentication failed/);

  const wrongKey = deriveSessionKeys('222222', SALT_A);
  assert.throws(() => decryptChunk(wrongKey.encKey, sealed), /authentication failed/);
});

test('HMAC-SHA256 manifest signing is order independent and tamper evident', () => {
  const { macKey } = deriveSessionKeys('849210', SALT_A);
  const core = { fileId: 'abc', name: 'Dataset_v1.bin', size: 1024, chunks: [{ i: 0, len: 1024 }] };
  assert.equal(canonicalize({ a: 1, b: 2 }), canonicalize({ b: 2, a: 1 }));

  const signature = signPayload(macKey, core);
  assert.match(signature, /^[0-9a-f]{64}$/);
  assert.equal(verifySignature(macKey, core, signature), true);
  assert.equal(verifySignature(macKey, { ...core, size: 2048 }, signature), false);
  assert.equal(verifySignature(macKey, core, 'deadbeef'), false);
  assert.equal(verifySignature(macKey, core, null), false);
});

test('sandbox path jail blocks directory traversal', () => {
  const root = path.resolve('/tmp/p2p-sandbox-test');
  assert.equal(safeResolve(root, 'library/a.bin'), path.join(root, 'library', 'a.bin'));
  assert.equal(safeResolve(root, 'a/../b.bin'), path.join(root, 'b.bin'));

  assert.throws(() => safeResolve(root, '../evil.bin'), SecurityError);
  assert.throws(() => safeResolve(root, `..${path.sep}..${path.sep}evil.bin`), SecurityError);
  assert.throws(() => safeResolve(root, 'library/../../evil.bin'), SecurityError);
  assert.throws(() => safeResolve(root, path.join(path.parse(root).root, 'etc', 'passwd')), SecurityError);
  assert.throws(() => safeResolve(root, 'bad\0name'), SecurityError);

  assert.equal(isInsideSandbox(root, 'library/x.bin'), true);
  assert.equal(isInsideSandbox(root, '../x.bin'), false);
});

test('file names are sanitized into flat, safe names', () => {
  const a = sanitizeFileName('../../etc/passwd');
  assert.ok(!a.includes('/'));
  assert.ok(!a.includes('\\'));
  const b = sanitizeFileName('C:\\Windows\\System32\\evil.exe');
  assert.ok(!b.includes('\\'));
  assert.ok(!b.includes('/'));
  assert.equal(sanitizeFileName(''), 'file.bin');
  assert.equal(sanitizeFileName('..'), 'file.bin');
  assert.equal(sanitizeFileName('ok-name.bin'), 'ok-name.bin');
  assert.ok(sanitizeFileName('x'.repeat(500)).length <= 180);
});
