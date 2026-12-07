'use strict';

/**
 * shared/fastcdc.js
 * ------------------------------------------------------------------
 * Content-defined chunking with a 64-bit Gear rolling hash.
 *
 *   C_min = 256 KB   C_avg = 1 MB   C_max = 4 MB
 *
 * JavaScript has no native u64, so the 64-bit Gear hash is emulated
 * exactly with two 32-bit words (`hHi`, `hLo`): a logical right shift
 * by one bit then a full 64-bit addition of the per-byte Gear entry.
 * This keeps the rolling hash genuinely 64-bit (as specified) while
 * staying fast enough to chunk a 250 MB dataset in a few seconds.
 *
 * Normalized chunking: below C_avg a 21-bit mask is required (harder
 * to cut -> longer chunks), above C_avg a 19-bit mask is used (easier
 * to cut -> shorter chunks). After a byte insertion at offset 0 the
 * rolling window re-synchronises within one chunk, so >= 95% of chunk
 * SHA-256 hashes stay identical (anti-byte-shift delta sync).
 */

const crypto = require('crypto');
const fs = require('fs');

const { FASTCDC } = require('./constants');

/* ------------------------------------------------------------------ *
 * Gear table (deterministic xorshift32 seeded generator)
 * ------------------------------------------------------------------ */

const GEAR_HI = new Uint32Array(256);
const GEAR_LO = new Uint32Array(256);

function buildGearTable(seed) {
  let s = (seed >>> 0) || 0x1f3a5b7d;
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s >>> 0;
  };
  for (let i = 0; i < 256; i += 1) {
    GEAR_HI[i] = next();
    GEAR_LO[i] = next();
  }
}

buildGearTable(FASTCDC.GEAR_SEED);

const MASK_SMALL = (1 << FASTCDC.MASK_SMALL_BITS) - 1; // 21 bits
const MASK_LARGE = (1 << FASTCDC.MASK_LARGE_BITS) - 1; // 19 bits

/* ------------------------------------------------------------------ *
 * Adaptive profile: small files get small chunks
 * ------------------------------------------------------------------ *
 * A 50 KB document under the 256 KB C_min is ONE chunk, so editing a
 * single byte changes that chunk's hash and the swarm re-sends 100% of
 * the file — the version panel then honestly (but uselessly) says
 * "0 B reused". Small files therefore get a scaled profile: the chunk
 * size follows the file size, so a few changed bytes only invalidate a
 * few small chunks and the rest is still recognised byte-for-byte.
 *
 * Boundaries are coarse (8x steps) so ordinary edits keep the same
 * profile: v1 and v2 of one document chunk the same way and their
 * hashes line up.
 */

const CHUNKER_ADAPTIVE = 'fastcdc-v4b';

// Tiers are geometric (4x each) and sized so a file always lands in roughly
// 2-32 chunks: enough granularity for a KB-scale edit to leave the rest of
// the file reusable, without turning a 4 MB transfer into hundreds of
// per-chunk round trips.
//
// The last tier is OPEN ENDED on purpose. Cut points depend on min/avg/mask,
// so any boundary in the ladder re-chunks the whole file: a 15.9 MB document
// that grows past 16 MB used to switch from 512 KB to 1 MB chunks and report
// 0% reuse. Every file from 1 MiB up therefore shares exactly one profile
// (64 KiB/256 KiB/1 MiB), so growing a document — to 16 MB, 100 MB, a few GB —
// keeps every earlier chunk. Only the sub-MiB range is scaled, where a
// boundary crossing re-sends a few KB at most.
const ADAPTIVE_TIERS = [
  { upTo: 16 * 1024, min: 128, avg: 512, max: 2 * 1024, bits: 9 },
  { upTo: 64 * 1024, min: 1024, avg: 4 * 1024, max: 16 * 1024, bits: 12 },
  { upTo: 256 * 1024, min: 4 * 1024, avg: 16 * 1024, max: 64 * 1024, bits: 14 },
  { upTo: 1024 * 1024, min: 16 * 1024, avg: 64 * 1024, max: 256 * 1024, bits: 16 },
  { upTo: Infinity, min: 64 * 1024, avg: 256 * 1024, max: 1024 * 1024, bits: 18 },
];

function bitsToMask(bits) {
  const clamped = Math.min(30, Math.max(1, Number(bits) || FASTCDC.MASK_LARGE_BITS));
  return (1 << clamped) - 1;
}

/**
 * Chunk parameters for a file of `size` bytes. Files below 1 MB use a scaled
 * C_min/C_avg/C_max (KB-sized chunks for KB-sized files); every file of 1 MB
 * or more shares one profile, so growth never re-chunks it. The returned
 * `tag` names the scheme and becomes the manifest's `chunker`, so a manifest
 * can never be confused with one produced by different parameters.
 */
function chunkProfileFor(size) {
  const n = Math.max(0, Number(size) || 0);
  for (const tier of ADAPTIVE_TIERS) {
    if (n <= tier.upTo) {
      return {
        min: tier.min,
        avg: tier.avg,
        max: tier.max,
        bitsSmall: tier.bits,
        bitsLarge: Math.max(2, tier.bits - 1),
        tag: CHUNKER_ADAPTIVE,
        adaptive: true,
      };
    }
  }
  // Unreachable (the last tier is open ended); kept as a defensive default.
  const last = ADAPTIVE_TIERS[ADAPTIVE_TIERS.length - 1];
  return {
    min: last.min,
    avg: last.avg,
    max: last.max,
    bitsSmall: last.bits,
    bitsLarge: Math.max(2, last.bits - 1),
    tag: CHUNKER_ADAPTIVE,
    adaptive: true,
  };
}

/* ------------------------------------------------------------------ *
 * Hashing helpers
 * ------------------------------------------------------------------ */

function sha256Hex(buffer, offset = 0, length = buffer.length - offset) {
  const hash = crypto.createHash('sha256');
  hash.update(buffer.subarray(offset, offset + length));
  return hash.digest('hex');
}

/* ------------------------------------------------------------------ *
 * Cut-point search
 * ------------------------------------------------------------------ */

/**
 * Scans [start, limit) and returns the exclusive end offset of the next
 * chunk, or -1 when no cut point exists inside the window.
 */
function findCutPoint(
  buf,
  start,
  limit,
  min,
  avg,
  bitsSmall = FASTCDC.MASK_SMALL_BITS,
  bitsLarge = FASTCDC.MASK_LARGE_BITS
) {
  const gearLo = GEAR_LO;
  const gearHi = GEAR_HI;
  const maskSmall = bitsToMask(bitsSmall);
  const maskLarge = bitsToMask(bitsLarge);
  let hHi = 0;
  let hLo = 0;
  const avgCut = start + avg;
  for (let i = start; i < limit; i += 1) {
    const g = buf[i];
    // 64-bit logical shift right by 1
    const carryToLo = (hHi & 1) << 31;
    hHi >>>= 1;
    hLo = ((hLo >>> 1) | carryToLo) >>> 0;
    // 64-bit addition of the Gear entry
    const sum = hLo + gearLo[g];
    hLo = sum >>> 0;
    hHi = (hHi + gearHi[g] + (sum > 0xffffffff ? 1 : 0)) >>> 0;

    if (i + 1 - start <= min) continue; // C_min: never cut inside the minimum window
    const mask = i >= avgCut ? maskLarge : maskSmall;
    if (((hLo ^ hHi) & mask) === 0) return i + 1;
  }
  return -1;
}

function normaliseParams(opts = {}, size = null) {
  // `adaptive: true` scales the chunk size to the file size (see
  // chunkProfileFor). Explicit min/avg/max still win, which is what the
  // benchmark and the chunker unit tests rely on.
  if (opts.adaptive) {
    const profile = chunkProfileFor(size === null ? opts.size : size);
    if (opts.min || opts.avg || opts.max) {
      return { ...profile, min: Number(opts.min) || profile.min, avg: Number(opts.avg) || profile.avg, max: Number(opts.max) || profile.max };
    }
    return profile;
  }
  const min = Math.max(1, Number(opts.min || FASTCDC.MIN));
  const avg = Math.max(min, Number(opts.avg || FASTCDC.AVG));
  const max = Math.max(avg, Number(opts.max || FASTCDC.MAX));
  return {
    min,
    avg,
    max,
    bitsSmall: Number(opts.bitsSmall) || FASTCDC.MASK_SMALL_BITS,
    bitsLarge: Number(opts.bitsLarge) || FASTCDC.MASK_LARGE_BITS,
    tag: opts.chunker || 'fastcdc-v4',
    adaptive: false,
  };
}

/* ------------------------------------------------------------------ *
 * In-memory chunking
 * ------------------------------------------------------------------ */

/**
 * Chunks an in-memory buffer with FastCDC.
 * @returns {Array<{index:number, offset:number, length:number, hash:string}>}
 */
function chunkBuffer(buffer, opts = {}) {
  const { min, avg, max, bitsSmall, bitsLarge } = normaliseParams(opts, buffer ? buffer.length : 0);
  const chunks = [];
  if (!buffer || buffer.length === 0) return chunks;

  let pos = 0;
  while (pos < buffer.length) {
    const remaining = buffer.length - pos;
    let cut;
    if (remaining <= min) {
      cut = buffer.length;
    } else {
      const limit = Math.min(pos + max, buffer.length);
      const found = findCutPoint(buffer, pos, limit, min, avg, bitsSmall, bitsLarge);
      cut = found < 0 ? limit : found;
    }
    const length = cut - pos;
    chunks.push({
      index: chunks.length,
      offset: pos,
      length,
      hash: sha256Hex(buffer, pos, length),
    });
    pos = cut;
  }
  return chunks;
}

/**
 * Fixed-size chunker (only used by the byte-shift benchmark, never for
 * real transfers) so we can prove why CDC beats fixed blocks.
 */
function fixedChunkBuffer(buffer, blockSize = 1048576) {
  const size = Math.max(1, Number(blockSize) || 1048576);
  const chunks = [];
  for (let offset = 0; offset < buffer.length; offset += size) {
    const length = Math.min(size, buffer.length - offset);
    chunks.push({
      index: chunks.length,
      offset,
      length,
      hash: sha256Hex(buffer, offset, length),
    });
  }
  return chunks;
}

/* ------------------------------------------------------------------ *
 * Streaming chunker
 * ------------------------------------------------------------------ */

/**
 * Streaming FastCDC over a file on disk. Reads in 8 MB blocks and keeps
 * only the un-chunked tail in memory, so a 250 MB file never needs a
 * 250 MB buffer (important when five virtual peers run on one laptop).
 *
 * @returns {{chunks: Array, fileHash: string, size: number}}
 */
function chunkFile(filePath, opts = {}) {
  const blockSize = 8 * 1024 * 1024;
  const stat = fs.statSync(filePath);
  const size = stat.size;
  const { min, avg, max, bitsSmall, bitsLarge, tag } = normaliseParams(opts, size);
  const fd = fs.openSync(filePath, 'r');

  const fileHash = crypto.createHash('sha256');
  const chunks = [];
  let pending = Buffer.alloc(0);
  let pendingOffset = 0;
  const readBuf = Buffer.allocUnsafe(blockSize);

  try {
    if (size === 0) {
      // 0-byte edge case: valid manifest with zero chunks.
      fileHash.update(Buffer.alloc(0));
      return { chunks, fileHash: fileHash.digest('hex'), size: 0, chunker: tag };
    }

    let final = false;
    while (!final) {
      const read = fs.readSync(fd, readBuf, 0, blockSize, null);
      if (read > 0) {
        const block = readBuf.subarray(0, read);
        fileHash.update(block);
        pending = pending.length
          ? Buffer.concat([pending, block])
          : Buffer.from(block);
      } else {
        final = true;
      }

      let pos = 0;
      while (pos < pending.length) {
        const remaining = pending.length - pos;
        if (remaining <= min) {
          if (!final) break; // wait for more bytes before closing the chunk
          pos = pending.length;
          const length = pending.length;
          chunks.push({
            index: chunks.length,
            offset: pendingOffset,
            length,
            hash: sha256Hex(pending, 0, length),
          });
          break;
        }
        const limit = Math.min(pos + max, pending.length);
        const found = findCutPoint(pending, pos, limit, min, avg, bitsSmall, bitsLarge);
        let cut;
        if (found < 0) {
          if (remaining < max && !final) break; // incomplete tail
          cut = limit;
        } else {
          cut = found;
        }
        const length = cut - pos;
        chunks.push({
          index: chunks.length,
          offset: pendingOffset + pos,
          length,
          hash: sha256Hex(pending, pos, length),
        });
        pos = cut;
      }

      if (!final) {
        if (pos > 0) {
          pendingOffset += pos;
          pending = Buffer.from(pending.subarray(pos));
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  return { chunks, fileHash: fileHash.digest('hex'), size, chunker: tag };
}

/* ------------------------------------------------------------------ *
 * Manifest helpers
 * ------------------------------------------------------------------ */

/**
 * Deterministic content id: identical bytes chunked the same way always
 * yield the same fileId, which is what makes cross-file de-duplication
 * work (Dataset_v1 vs Dataset_v2 share ~99% of chunks).
 */
function makeFileId(fileHash, size, chunker = 'fastcdc-v4') {
  return crypto
    .createHash('sha256')
    .update(`${fileHash}:${size}:${chunker}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Builds the signed-ready manifest core for a chunked file.
 */
function buildManifest({ name, size, fileHash, chunks, chunker = 'fastcdc-v4' }) {
  const fileId = makeFileId(fileHash, size, chunker);
  return {
    fileId,
    name,
    size,
    fileHash,
    chunker,
    chunkCount: chunks.length,
    chunks: chunks.map((c, i) => ({
      i,
      off: c.offset,
      len: c.length,
      hash: c.hash,
    })),
  };
}

/** Verifies that chunk offsets/lengths tile the file exactly. */
function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return { ok: false, reason: 'manifest missing' };
  const { chunks, size, chunkCount } = manifest;
  if (!Array.isArray(chunks)) return { ok: false, reason: 'chunks must be an array' };
  if (typeof size !== 'number' || size < 0) return { ok: false, reason: 'invalid size' };
  if (chunkCount !== undefined && chunkCount !== chunks.length) {
    return { ok: false, reason: 'chunkCount mismatch' };
  }
  let cursor = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const c = chunks[i];
    if (!c || typeof c.hash !== 'string' || !/^[0-9a-f]{64}$/.test(c.hash)) {
      return { ok: false, reason: `chunk ${i} has invalid hash` };
    }
    if (c.off !== cursor) return { ok: false, reason: `chunk ${i} offset gap` };
    if (!Number.isInteger(c.len) || c.len <= 0) return { ok: false, reason: `chunk ${i} bad length` };
    cursor += c.len;
  }
  if (cursor !== size) return { ok: false, reason: 'chunks do not tile file size' };
  return { ok: true };
}

/** Counts how many chunks of `a` also exist in `b` (dedupe proof). */
function countSharedChunks(a, b) {
  const set = new Set((b || []).map((c) => c.hash));
  let shared = 0;
  let sharedBytes = 0;
  for (const chunk of a || []) {
    if (set.has(chunk.hash)) {
      shared += 1;
      sharedBytes += chunk.length !== undefined ? chunk.length : chunk.len;
    }
  }
  return { shared, sharedBytes, total: (a || []).length };
}

module.exports = {
  MASK_SMALL,
  MASK_LARGE,
  CHUNKER_ADAPTIVE,
  ADAPTIVE_TIERS,
  GEAR_LO,
  GEAR_HI,
  buildGearTable,
  chunkProfileFor,
  sha256Hex,
  findCutPoint,
  chunkBuffer,
  fixedChunkBuffer,
  chunkFile,
  makeFileId,
  buildManifest,
  validateManifest,
  countSharedChunks,
};
