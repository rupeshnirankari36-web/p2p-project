'use strict';

require('../helpers/env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  chunkBuffer,
  fixedChunkBuffer,
  chunkFile,
  buildManifest,
  validateManifest,
  sha256Hex,
  countSharedChunks,
  makeFileId,
  chunkProfileFor,
  CHUNKER_ADAPTIVE,
  GEAR_LO,
  GEAR_HI,
} = require('../../shared/fastcdc');
const { FASTCDC, FIXED_CHUNK_SIZE } = require('../../shared/constants');
const { generateBuffer } = require('../../scripts/benchmark-runner');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-cdc-'));

test('gear table is a real 256-entry 64-bit table', () => {
  assert.equal(GEAR_LO.length, 256);
  assert.equal(GEAR_HI.length, 256);
  const unique = new Set();
  for (let i = 0; i < 256; i += 1) unique.add(`${GEAR_HI[i]}:${GEAR_LO[i]}`);
  assert.ok(unique.size > 250, 'gear entries should be effectively unique');
});

test('chunks tile the buffer exactly and respect C_min / C_max', () => {
  const buffer = generateBuffer(3 * 1024 * 1024, 1);
  const chunks = chunkBuffer(buffer);
  assert.ok(chunks.length >= 2);

  let cursor = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    assert.equal(chunk.index, i);
    assert.equal(chunk.offset, cursor);
    assert.ok(chunk.length <= FASTCDC.MAX, `chunk ${i} exceeds C_max`);
    if (i < chunks.length - 1) assert.ok(chunk.length >= FASTCDC.MIN, `chunk ${i} below C_min`);
    assert.match(chunk.hash, /^[0-9a-f]{64}$/);
    cursor += chunk.length;
  }
  assert.equal(cursor, buffer.length);
});

test('chunk hashes are the real SHA-256 of the slice', () => {
  const buffer = generateBuffer(600 * 1024, 2);
  const chunks = chunkBuffer(buffer);
  for (const chunk of chunks) {
    assert.equal(chunk.hash, sha256Hex(buffer, chunk.offset, chunk.length));
  }
});

test('0-byte file produces a valid empty manifest', () => {
  const chunks = chunkBuffer(Buffer.alloc(0));
  assert.deepEqual(chunks, []);
  const manifest = buildManifest({
    name: 'empty.bin',
    size: 0,
    fileHash: sha256Hex(Buffer.alloc(0)),
    chunks: [],
  });
  assert.equal(manifest.chunkCount, 0);
  assert.equal(validateManifest(manifest).ok, true);
});

test('tiny file (< C_min) is a single chunk', () => {
  const buffer = generateBuffer(1000, 3);
  const chunks = chunkBuffer(buffer);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].offset, 0);
  assert.equal(chunks[0].length, buffer.length);
  assert.equal(chunks[0].hash, sha256Hex(buffer));
});

test('file of exactly C_min is a single chunk', () => {
  const buffer = generateBuffer(FASTCDC.MIN, 4);
  const chunks = chunkBuffer(buffer);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].length, FASTCDC.MIN);
});

test('chunking is deterministic', () => {
  const buffer = generateBuffer(2 * 1024 * 1024, 5);
  assert.deepEqual(chunkBuffer(buffer), chunkBuffer(buffer));
});

test('streaming chunkFile matches in-memory chunkBuffer', () => {
  const dir = tmp();
  const file = path.join(dir, 'sample.bin');
  const buffer = generateBuffer(2 * 1024 * 1024 + 333, 6);
  fs.writeFileSync(file, buffer);

  const streamed = chunkFile(file);
  const inMemory = chunkBuffer(buffer);
  assert.equal(streamed.size, buffer.length);
  assert.equal(streamed.fileHash, sha256Hex(buffer));
  assert.deepEqual(streamed.chunks, inMemory);
  assert.equal(streamed.chunks.reduce((sum, c) => sum + c.length, 0), buffer.length);
});

test('FastCDC preserves >= 95% of chunk hashes after prepending 200 bytes', () => {
  const size = 32 * 1024 * 1024;
  const base = generateBuffer(size, 7);
  const shifted = Buffer.concat([generateBuffer(200, 99), base]);

  const baseChunks = chunkBuffer(base);
  const shiftedChunks = chunkBuffer(shifted);
  assert.ok(baseChunks.length >= 20, `expected >= 20 chunks, got ${baseChunks.length}`);

  const share = countSharedChunks(shiftedChunks, baseChunks);
  const reusePercent = (share.shared / share.total) * 100;
  assert.ok(reusePercent >= 95, `reuse ${reusePercent.toFixed(2)}% is below the 95% contract`);

  const bytesReused = (share.sharedBytes / shifted.length) * 100;
  assert.ok(bytesReused >= 95, `byte reuse ${bytesReused.toFixed(2)}% is below 95%`);
});

test('FastCDC re-synchronises after a mid-file insertion', () => {
  const base = generateBuffer(16 * 1024 * 1024, 8);
  const inserted = Buffer.concat([
    base.subarray(0, 5 * 1024 * 1024),
    generateBuffer(411, 11),
    base.subarray(5 * 1024 * 1024),
  ]);
  const share = countSharedChunks(chunkBuffer(inserted), chunkBuffer(base));
  const reusePercent = (share.shared / share.total) * 100;
  assert.ok(reusePercent >= 85, `mid-file reuse ${reusePercent.toFixed(2)}% too low`);
});

test('average chunk size stays near the 1 MB target', () => {
  const buffer = generateBuffer(16 * 1024 * 1024, 12);
  const chunks = chunkBuffer(buffer);
  const average = buffer.length / chunks.length;
  assert.ok(average > 512 * 1024, `average ${average} too small`);
  assert.ok(average < 2 * 1024 * 1024, `average ${average} too large`);
});

test('fixed chunker cuts rigid 1 MB blocks', () => {
  const buffer = generateBuffer(2 * 1024 * 1024 + 512 * 1024, 13);
  const chunks = fixedChunkBuffer(buffer, FIXED_CHUNK_SIZE);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, FIXED_CHUNK_SIZE);
  assert.equal(chunks[1].length, FIXED_CHUNK_SIZE);
  assert.equal(chunks[2].length, 512 * 1024);
});

test('fixed chunker reuses nothing after a byte shift (why CDC wins)', () => {
  const base = generateBuffer(4 * 1024 * 1024, 14);
  const shifted = Buffer.concat([generateBuffer(200, 15), base]);
  const share = countSharedChunks(fixedChunkBuffer(shifted), fixedChunkBuffer(base));
  assert.equal(share.shared, 0);
});

test('manifest validation rejects gaps, bad hashes and wrong sizes', () => {
  const buffer = generateBuffer(2 * 1024 * 1024, 16);
  const chunks = chunkBuffer(buffer);
  const manifest = buildManifest({
    name: 'ok.bin',
    size: buffer.length,
    fileHash: sha256Hex(buffer),
    chunks,
  });
  assert.equal(validateManifest(manifest).ok, true);

  const gap = JSON.parse(JSON.stringify(manifest));
  gap.chunks[1].off += 10;
  assert.equal(validateManifest(gap).ok, false);

  const badHash = JSON.parse(JSON.stringify(manifest));
  badHash.chunks[0].hash = 'not-a-hash';
  assert.equal(validateManifest(badHash).ok, false);

  const wrongSize = JSON.parse(JSON.stringify(manifest));
  wrongSize.size += 1;
  assert.equal(validateManifest(wrongSize).ok, false);

  assert.equal(validateManifest(null).ok, false);
});

test('adaptive profile gives small files small chunks that stay reusable', () => {
  const base = generateBuffer(48 * 1024, 18);
  const edited = Buffer.from(base);
  edited.write('a revised sentence with new numbers', 20 * 1024);

  const profile = chunkProfileFor(base.length);
  assert.equal(profile.adaptive, true);
  assert.ok(profile.avg <= 4096, `small-file average ${profile.avg} is too big`);

  const baseChunks = chunkBuffer(base, { adaptive: true });
  const editedChunks = chunkBuffer(edited, { adaptive: true });
  assert.ok(baseChunks.length >= 8, `expected many small chunks, got ${baseChunks.length}`);
  assert.equal(baseChunks.reduce((sum, c) => sum + c.length, 0), base.length, 'chunks tile the file');

  const share = countSharedChunks(editedChunks, baseChunks);
  const reusePercent = (share.sharedBytes / edited.length) * 100;
  assert.ok(reusePercent > 80, `small-file reuse ${reusePercent.toFixed(2)}% is too low`);
});

test('streaming adaptive chunkFile matches in-memory and names the scheme', () => {
  const dir = tmp();
  const file = path.join(dir, 'small.bin');
  const buffer = generateBuffer(300 * 1024, 19);
  fs.writeFileSync(file, buffer);

  const streamed = chunkFile(file, { adaptive: true });
  assert.equal(streamed.chunker, CHUNKER_ADAPTIVE);
  assert.deepEqual(streamed.chunks, chunkBuffer(buffer, { adaptive: true }));
  assert.equal(streamed.fileHash, sha256Hex(buffer));
});

test('chunking is continuous across the old 16 MB boundary', () => {
  // One profile for every file >= 1 MiB: growth never re-chunks the file, so
  // the earlier chunks stay reusable (this used to flip to 1 MB chunks and
  // report 0% the moment a document passed 16 MB).
  const at12mb = chunkProfileFor(12 * 1024 * 1024);
  const at24mb = chunkProfileFor(40 * 1024 * 1024);
  assert.equal(at12mb.tag, at24mb.tag);
  assert.deepEqual(
    [at12mb.min, at12mb.avg, at12mb.max, at12mb.bitsSmall, at12mb.bitsLarge],
    [at24mb.min, at24mb.avg, at24mb.max, at24mb.bitsSmall, at24mb.bitsLarge]
  );

  const base = generateBuffer(16 * 1024 * 1024 - 8192, 61);
  const grown = Buffer.concat([base, generateBuffer(64 * 1024, 62)]);
  assert.ok(grown.length > 16 * 1024 * 1024, 'the grown file crosses the old boundary');

  const baseChunks = chunkBuffer(base, { adaptive: true });
  const grownChunks = chunkBuffer(grown, { adaptive: true });
  const share = countSharedChunks(grownChunks, baseChunks);
  const reusedPercent = (share.sharedBytes / base.length) * 100;

  assert.ok(reusedPercent >= 99, `only ${reusedPercent.toFixed(2)}% of the earlier chunks were reused`);
  // Only the old tail chunk has to be re-cut: every complete chunk carries over.
  assert.equal(baseChunks.length - share.shared, 1, 'all but the tail chunk carry over');
});

test('fileId is deterministic and content addressed', () => {
  const buffer = generateBuffer(1024, 17);
  const hash = sha256Hex(buffer);
  const a = makeFileId(hash, buffer.length);
  const b = makeFileId(hash, buffer.length);
  const c = makeFileId(hash, buffer.length + 1);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 32);
});
