'use strict';

/**
 * scripts/make-datasets.js
 * ------------------------------------------------------------------
 * Generates the two deterministic demo datasets:
 *
 *   Dataset_v1.bin : N MB of reproducible pseudo-random bytes
 *   Dataset_v2.bin : the exact same bytes with 200 bytes PREPENDED
 *
 * Because v2 is v1 shifted by 200 bytes, FastCDC produces ~99% identical
 * chunk hashes, which is the byte-shift / delta-sync proof used in the
 * viva and in Benchmark A.
 *
 * Usage: node scripts/make-datasets.js --dir ./test-datasets --size 24
 */

const fs = require('fs');
const path = require('path');

const { ROOT_DIR, MIB } = require('../shared/constants');

function makePrng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s >>> 0;
  };
}

const BLOCK = 4 * MIB;

/** Streams deterministic bytes into `filePath` without buffering the file. */
function writeDatasetBlock(filePath, sizeBytes, seed, prefix = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'w');
  const rand = makePrng(seed);
  let written = 0;
  try {
    if (prefix) {
      fs.writeFileSync(fd, prefix);
      written += prefix.length;
    }
    let remaining = sizeBytes;
    while (remaining > 0) {
      const blockSize = Math.min(BLOCK, remaining);
      const buffer = Buffer.allocUnsafe(blockSize);
      let i = 0;
      while (i + 4 <= blockSize) {
        const v = rand();
        buffer[i] = v & 0xff;
        buffer[i + 1] = (v >>> 8) & 0xff;
        buffer[i + 2] = (v >>> 16) & 0xff;
        buffer[i + 3] = (v >>> 24) & 0xff;
        i += 4;
      }
      while (i < blockSize) {
        buffer[i] = rand() & 0xff;
        i += 1;
      }
      fs.writeFileSync(fd, buffer);
      remaining -= blockSize;
      written += blockSize;
    }
  } finally {
    fs.closeSync(fd);
  }
  return written;
}

/**
 * Ensures Dataset_v1.bin / Dataset_v2.bin exist at the requested size.
 * @returns {{v1:string, v2:string, sizeBytes:number, insertBytes:number, created:boolean}}
 */
function ensureDatasets(options = {}) {
  const dir = path.resolve(options.dir || path.join(ROOT_DIR, 'test-datasets'));
  const sizeMB = Math.max(1, Number(options.sizeMB || 24));
  const insertBytes = Math.max(1, Number(options.insertBytes || 200));
  const sizeBytes = sizeMB * MIB;
  const v1 = path.join(dir, 'Dataset_v1.bin');
  const v2 = path.join(dir, 'Dataset_v2.bin');

  const upToDate = (file, expected) => {
    try {
      return fs.statSync(file).size === expected;
    } catch (err) {
      return false;
    }
  };

  let created = false;
  if (!upToDate(v1, sizeBytes)) {
    writeDatasetBlock(v1, sizeBytes, 424242);
    created = true;
  }
  if (!upToDate(v2, sizeBytes + insertBytes)) {
    // 200 deterministic bytes prepended -> "bytes inserted at offset 0"
    const prefixFile = path.join(dir, `.prefix-${insertBytes}.bin`);
    writeDatasetBlock(prefixFile, insertBytes, 999331);
    const prefix = fs.readFileSync(prefixFile);
    fs.unlinkSync(prefixFile);
    writeDatasetBlock(v2, sizeBytes, 424242, prefix);
    created = true;
  }

  return { v1, v2, sizeBytes, insertBytes, created, dir };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (flag, fallback) => {
    const hit = args.find((a) => a.startsWith(`--${flag}=`));
    return hit ? hit.split('=')[1] : fallback;
  };
  const result = ensureDatasets({
    dir: get('dir', path.join(ROOT_DIR, 'test-datasets')),
    sizeMB: Number(get('size', 24)),
  });
  // eslint-disable-next-line no-console
  console.log('[datasets] ready');
  // eslint-disable-next-line no-console
  console.log(`  ${result.v1} (${(result.sizeBytes / MIB).toFixed(1)} MB)`);
  // eslint-disable-next-line no-console
  console.log(`  ${result.v2} (${((result.sizeBytes + result.insertBytes) / MIB).toFixed(1)} MB, ${result.insertBytes} bytes prepended)`);
}

module.exports = { ensureDatasets, writeDatasetBlock, makePrng };
