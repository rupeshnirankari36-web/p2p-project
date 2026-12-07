'use strict';

require('../helpers/env');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { ChunkStorage } = require('../../peer/storage');
const { buildManifest, chunkBuffer, sha256Hex } = require('../../shared/fastcdc');
const { tmpDir } = require('../helpers/harness');
const { generateBuffer } = require('../../scripts/benchmark-runner');

function lab() {
  const dir = tmpDir('p2p-storage-');
  const storage = new ChunkStorage({ sandboxDir: dir }).init();
  const buffer = generateBuffer(1400 * 1024, 21);
  // Smaller CDC window than production: keeps the unit fixtures fast while
  // still exercising the exact same chunker code path.
  const chunks = chunkBuffer(buffer, { min: 64 * 1024, avg: 256 * 1024, max: 512 * 1024 });
  if (chunks.length < 3) throw new Error(`fixture needs >= 3 chunks, got ${chunks.length}`);
  const manifest = buildManifest({
    name: 'sample.bin',
    size: buffer.length,
    fileHash: sha256Hex(buffer),
    chunks,
  });
  return { dir, storage, buffer, chunks, manifest };
}

test('init creates sandbox layout and sweeps orphan .tmp files', () => {
  const dir = tmpDir('p2p-sweep-');
  fs.writeFileSync(path.join(dir, 'orphan.chk.tmp'), 'partial');
  const storage = new ChunkStorage({ sandboxDir: dir }).init();
  assert.equal(fs.existsSync(path.join(dir, 'chunks')), true);
  assert.equal(fs.existsSync(path.join(dir, 'downloads')), true);
  assert.equal(fs.existsSync(path.join(dir, 'library')), true);
  assert.equal(fs.existsSync(path.join(dir, 'orphan.chk.tmp')), false);
  assert.ok(storage instanceof ChunkStorage);
});

test('writeChunk verifies SHA-256 before the atomic rename', async () => {
  const { storage, buffer, chunks } = lab();
  const chunk = chunks[0];
  const slice = buffer.subarray(chunk.offset, chunk.offset + chunk.length);

  await storage.writeChunk(chunk.hash, slice);
  assert.equal(storage.has(chunk.hash), true);
  assert.deepEqual(storage.readChunk(chunk.hash), slice);
  assert.equal(fs.existsSync(storage.chunkPath(chunk.hash)), true);

  const wrongHash = sha256Hex(Buffer.from('different'));
  await assert.rejects(() => storage.writeChunk(wrongHash, slice), /hash mismatch/);
  assert.equal(storage.has(wrongHash), false);
  assert.equal(fs.existsSync(storage.chunkPath(wrongHash)), false);
});

test('writeChunk rejects illegal hashes (path jail)', async () => {
  const { storage } = lab();
  await assert.rejects(() => storage.writeChunk('../../evil', Buffer.alloc(4)), /Illegal chunk hash/);
  assert.throws(() => storage.readChunk('../../evil'), /Illegal chunk hash/);
});

test('bitfield reports exactly the chunks present on disk', async () => {
  const { storage, buffer, chunks, manifest } = lab();
  assert.deepEqual(storage.bitfield(manifest), []);

  await storage.writeChunk(chunks[0].hash, buffer.subarray(chunks[0].offset, chunks[0].offset + chunks[0].length));
  await storage.writeChunk(chunks[2].hash, buffer.subarray(chunks[2].offset, chunks[2].offset + chunks[2].length));
  assert.deepEqual(storage.bitfield(manifest), [0, 2]);
});

test('assemble builds a byte-identical verified file', async () => {
  const { storage, buffer, chunks, manifest } = lab();
  for (const chunk of chunks) {
    await storage.writeChunk(chunk.hash, buffer.subarray(chunk.offset, chunk.offset + chunk.length));
  }
  const result = storage.assemble(manifest);
  assert.equal(result.verified, true);
  assert.equal(result.bytes, buffer.length);
  assert.equal(result.sha256, sha256Hex(buffer));
  assert.deepEqual(fs.readFileSync(result.path), buffer);
  assert.equal(fs.existsSync(`${result.path}.${process.pid}.tmp`), false);
});

test('assemble refuses to run with a missing chunk', async () => {
  const { storage, buffer, chunks, manifest } = lab();
  for (const chunk of chunks.slice(1)) {
    await storage.writeChunk(chunk.hash, buffer.subarray(chunk.offset, chunk.offset + chunk.length));
  }
  assert.throws(() => storage.assemble(manifest), /missing chunk/);
  assert.equal(fs.existsSync(path.join(storage.downloadsDir, 'sample.bin')), false);
});

test('assemble enforces the whole-file SHA-256 and cleans up', async () => {
  const { storage, buffer, chunks, manifest } = lab();
  for (const chunk of chunks) {
    await storage.writeChunk(chunk.hash, buffer.subarray(chunk.offset, chunk.offset + chunk.length));
  }
  const tampered = { ...manifest, fileHash: sha256Hex(Buffer.from('something else')) };
  assert.throws(() => storage.assemble(tampered), /SHA-256/);
  const leftovers = fs.readdirSync(storage.downloadsDir);
  assert.deepEqual(leftovers, []);
});

test('0-byte files assemble cleanly', () => {
  const dir = tmpDir('p2p-empty-');
  const storage = new ChunkStorage({ sandboxDir: dir }).init();
  const manifest = buildManifest({
    name: 'empty.bin',
    size: 0,
    fileHash: sha256Hex(Buffer.alloc(0)),
    chunks: [],
  });
  const result = storage.assemble(manifest);
  assert.equal(result.verified, true);
  assert.equal(result.bytes, 0);
  assert.equal(fs.readFileSync(result.path).length, 0);
});

test('concurrent writes of the same chunk are coalesced and safe', async () => {
  const { storage, buffer, chunks } = lab();
  const chunk = chunks[0];
  const slice = buffer.subarray(chunk.offset, chunk.offset + chunk.length);
  const results = await Promise.all([
    storage.writeChunk(chunk.hash, slice),
    storage.writeChunk(chunk.hash, slice),
    storage.writeChunk(chunk.hash, slice),
  ]);
  assert.equal(results.length, 3);
  assert.deepEqual(storage.readChunk(chunk.hash), slice);
});

test('clearFile drops a file\'s chunks (chaos reset)', async () => {
  const { storage, buffer, chunks, manifest } = lab();
  for (const chunk of chunks) {
    await storage.writeChunk(chunk.hash, buffer.subarray(chunk.offset, chunk.offset + chunk.length));
  }
  const removed = storage.clearFile(manifest, { keepShared: false });
  assert.equal(removed, chunks.length);
  assert.deepEqual(storage.bitfield(manifest), []);
});

test('manifests persist across restarts', () => {
  const { dir, storage, manifest } = lab();
  storage.addManifest(manifest);
  const reopened = new ChunkStorage({ sandboxDir: dir }).init();
  const loaded = reopened.getManifest(manifest.fileId);
  assert.ok(loaded);
  assert.equal(loaded.fileId, manifest.fileId);
  assert.equal(loaded.chunks.length, manifest.chunks.length);
});

test('library import + listing works inside the sandbox', () => {
  const { dir, storage } = lab();
  const source = path.join(dir, 'source.bin');
  fs.writeFileSync(source, generateBuffer(2048, 3));
  const imported = storage.importLibraryFile(source, 'Imported.bin');
  assert.equal(fs.existsSync(imported), true);
  const listed = storage.listLibrary();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'Imported.bin');
  assert.equal(listed[0].size, 2048);
});
