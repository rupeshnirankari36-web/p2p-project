'use strict';

/**
 * shared/versions.js
 * ------------------------------------------------------------------
 * Version lineage for files shared into a room.
 *
 * A room keeps every announced manifest forever, so "report_v1.pdf" and
 * "report_v2.pdf" are two independent files whose chunk hashes overlap.
 * This module works out that the second one is the next version of the
 * first, and how many bytes the swarm did *not* have to move again.
 *
 * Two things make that work for every size:
 *
 *  1. Accounting is per chunk, not a yes/no on the whole file. Byte
 *     counts come from `chunk.len`, so a KB-sized edit inside a KB-sized
 *     file still reports the exact bytes that stayed the same.
 *  2. A revision is also matched by CONTENT, not only by name. Renaming
 *     "budget_draft.xlsx" to "final_budget.xlsx" keeps the lineage as
 *     long as the two files still share enough chunks, so the room can
 *     say "this much is identical even though the name changed".
 *
 * Pure functions only: no filesystem, no clock, no network. The tracker
 * calls them when a manifest is announced and the dashboard renders the
 * result as a version history.
 */

/* ------------------------------------------------------------------ *
 * Name parsing
 * ------------------------------------------------------------------ */

// "_v2", "-v2", " v2", ".v2", "version 2" — anywhere a separate token,
// so "design_v2_final.pdf" and "Dataset_v2.bin" both resolve.
const VERSION_TOKEN_SOURCE =
  '(?:^|[ ._\\-])(?:v|ver|version|rev)[ ._\\-]?(\\d{1,3})(?=$|[ ._\\-])';

// "photo (2).png" / "photo(2).png"
const PAREN_SUFFIX = /[ ._\-]?\((\d{1,3})\)\s*$/;

function versionTokenRe() {
  return new RegExp(VERSION_TOKEN_SOURCE, 'gi');
}

function extensionOf(name) {
  const text = String(name || '').trim();
  const index = text.lastIndexOf('.');
  return index > 0 ? text.slice(index) : '';
}

function splitName(name) {
  const text = String(name || '').trim();
  const ext = extensionOf(text);
  return { stem: text.slice(0, text.length - ext.length), ext };
}

/**
 * Version encoded in a file name, or `fallback` when the name carries no
 * marker. Callers pass fallback 0 to ask "was a version written here?".
 */
function versionOf(name, fallback = 1) {
  const { stem } = splitName(name);
  let version = null;
  const token = versionTokenRe();
  let match = token.exec(stem);
  while (match) {
    version = Number(match[1]);
    match = token.exec(stem);
  }
  if (version === null) {
    const paren = PAREN_SUFFIX.exec(stem);
    if (paren) version = Number(paren[1]);
  }
  if (!version || version < 1) return fallback;
  return version;
}

/**
 * Name with every version marker removed, lower-cased. Two files share a
 * base name exactly when they are considered revisions of one document.
 */
function baseNameOf(name) {
  const { stem, ext } = splitName(name);
  let base = stem.replace(PAREN_SUFFIX, '');
  base = base.replace(versionTokenRe(), '');
  base = base.replace(/([ ._\-])[ ._\-]+/g, '$1');
  base = base.replace(/[ ._\-]+$/, '').trim();
  if (!base) base = stem.trim();
  return `${base.toLowerCase()}${ext.toLowerCase()}`;
}

/* ------------------------------------------------------------------ *
 * Reuse between two manifests
 * ------------------------------------------------------------------ */

/** A different name still counts as a revision when this much is shared. */
const CONTENT_MATCH_FRACTION = 0.5;
const CONTENT_MATCH_MIN_BYTES = 64;

/**
 * Two manifests are only byte-comparable when they were cut the same way.
 * A manifest from an older build (or a different profile) has no hash in
 * common with a re-chunked one, which is NOT the same thing as "0% shared".
 */
function sameChunkLayout(left, right) {
  const a = (left && left.chunker) || null;
  const b = (right && right.chunker) || null;
  return !a || !b || a === b;
}

function chunkBytes(chunk) {
  if (!chunk) return 0;
  const length = chunk.len !== undefined ? chunk.len : chunk.length;
  return Number(length) || 0;
}

function hashSet(file) {
  const set = new Set();
  for (const chunk of (file && Array.isArray(file.chunks) ? file.chunks : [])) {
    if (chunk && typeof chunk.hash === 'string') set.add(chunk.hash);
  }
  return set;
}

function totalChunksOf(file) {
  return (file && Array.isArray(file.chunks) ? file.chunks.length : 0);
}

function percentOf(part, total) {
  if (!total || total <= 0) return 0;
  const value = (part / total) * 100;
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1e4) / 1e4; // 4 decimal places, so 40 B of 1 MB is not 0
}

/**
 * How many chunks/bytes of `next` already exist in `previous` — i.e. what
 * the receiver can keep on disk instead of downloading again.
 *
 * Every chunk of `next` is checked (not a sample, not just the first one),
 * and the byte total is the real `len` of each matching chunk, so a KB or
 * even a byte-level edit is accounted for at that scale.
 */
function computeReuse(next, previous) {
  const previousHashes = hashSet(previous);
  const chunks = next && Array.isArray(next.chunks) ? next.chunks : [];
  const size = Number(next && next.size) || 0;
  const previousSize = Number(previous && previous.size) || 0;
  const previousChunks = totalChunksOf(previous);
  const smaller = size && previousSize ? Math.min(size, previousSize) : Math.max(size, previousSize);
  const identical = Boolean(
    next && previous && next.fileHash && previous.fileHash && next.fileHash === previous.fileHash
  );
  let reusedChunks = 0;
  let reusedBytes = 0;
  if (identical) {
    // Byte-for-byte the same file: every byte is already in the swarm, even
    // when the two manifests were produced by different chunk layouts.
    reusedChunks = chunks.length;
    reusedBytes = size;
  } else {
    for (const chunk of chunks) {
      if (!chunk || !previousHashes.has(chunk.hash)) continue;
      reusedChunks += 1;
      reusedBytes += chunkBytes(chunk);
    }
  }
  // The three numbers a person actually asks for: what stayed, what is new,
  // what is gone. Content-defined chunks let both directions be measured:
  // a chunk of `next` that the room already had is unchanged, everything else
  // is new; a chunk of `previous` that `next` no longer contains was removed.
  // Chunk boundaries shift, so these are byte-accurate but not a textual diff.
  const addedBytes = Math.max(0, size - reusedBytes);
  const removedBytes = Math.max(0, previousSize - reusedBytes);
  return {
    totalChunks: chunks.length,
    reusedChunks,
    reusedBytes,
    savedBytes: reusedBytes,
    savedPercent: percentOf(reusedBytes, size),
    sharedPercent: percentOf(reusedBytes, smaller),
    identical,
    previousSize,
    previousChunks,
    unchangedBytes: reusedBytes,
    addedBytes,
    removedBytes,
    addedChunks: Math.max(0, chunks.length - reusedChunks),
    removedChunks: identical ? 0 : Math.max(0, previousChunks - reusedChunks),
    addedPercent: percentOf(addedBytes, size),
    changedPercent: percentOf(addedBytes + removedBytes, Math.max(size, previousSize)),
  };
}

/** One row of a document's history, frozen at the moment it was announced. */
function revisionEntry(record, extra = {}) {
  const size = Number(record.size) || 0;
  const isFirst = !extra.changedFrom && !record.parentFileId;
  return {
    version: Number(record.version) || 1,
    name: record.name,
    size,
    fileHash: record.fileHash || null,
    chunkCount: Number(record.chunkCount) || 0,
    at: Number(extra.at) || Number(record.createdAt) || 0,
    // What this revision changed relative to the one before it.
    changedFrom: extra.changedFrom || null,
    identical: Boolean(record.identical) || Boolean(extra.changedFrom),
    // `unchangedBytes` is the authoritative field; fall back to `reusedBytes`
    // for manifests that only carry the older name (a rename of identical
    // bytes reports `unchangedBytes` but may not set `reusedBytes`).
    unchangedBytes:
      record.unchangedBytes !== undefined && record.unchangedBytes !== null
        ? Number(record.unchangedBytes) || 0
        : Number(record.reusedBytes) || 0,
    reusedBytes:
      record.reusedBytes !== undefined && record.reusedBytes !== null
        ? Number(record.reusedBytes) || 0
        : Number(record.unchangedBytes) || 0,
    reusedChunks: Number(record.reusedChunks) || 0,
    addedBytes: isFirst ? size : Number(record.addedBytes) || 0,
    removedBytes: isFirst ? 0 : Number(record.removedBytes) || 0,
    addedChunks: Number(record.addedChunks) || 0,
    removedChunks: Number(record.removedChunks) || 0,
    savedBytes: Number(record.savedBytes) || 0,
    savedPercent: Number(record.savedPercent) || 0,
  };
}

/**
 * Picks the predecessor of `next` among the room's known files.
 *
 *  - Same base name (after version markers are stripped) is a name lineage.
 *  - A different name still qualifies when the manifests share at least
 *    half of the smaller file's bytes (or are byte-identical), which is
 *    what a rename or a "final"/"draft" pair looks like.
 */
function findParent(next, files) {
  if (!next || !next.name) return null;
  const base = baseNameOf(next.name);
  const declared = versionOf(next.name, 0);
  const named = [];
  const content = [];

  for (const file of files || []) {
    if (!file || !file.name) continue;
    if (file.fileId === next.fileId) continue;
    const sameBase = baseNameOf(file.name) === base;
    const reuse = computeReuse(next, file);
    const fileVersion = Number(file.version) || versionOf(file.name, 1);
    const comparable = sameChunkLayout(next, file) || reuse.identical;
    const entry = { file, fileVersion, reuse, comparable, matchKind: sameBase ? 'name' : 'content' };

    if (sameBase) {
      // A shared name alone is not proof of lineage: two unrelated files that
      // happen to be called "report.pdf", or an old manifest chunked with a
      // different layout, must not be shown as "v2 · 0% same". A version is
      // only claimed when bytes are shared, the bytes are identical, the user
      // declared a version in the name, or the layouts differ (a real version
      // whose reuse simply cannot be measured).
      const evidence = reuse.identical || reuse.reusedBytes > 0;
      if (evidence || !comparable || declared >= 2) named.push(entry);
      continue;
    }
    const smaller =
      Math.min(Number(next.size) || 0, Number(file.size) || 0) ||
      Math.max(Number(next.size) || 0, Number(file.size) || 0);
    const enoughShared =
      reuse.reusedBytes >= CONTENT_MATCH_MIN_BYTES &&
      reuse.reusedBytes >= smaller * CONTENT_MATCH_FRACTION;
    if (reuse.identical || enoughShared) content.push(entry);
  }

  if (named.length) {
    // A later declared version prefers an earlier one; otherwise the
    // closest (most recent) revision wins.
    const lower = declared ? named.filter((entry) => entry.fileVersion < declared) : [];
    const pool = lower.length ? lower : named;
    pool.sort(
      (a, b) =>
        b.reuse.reusedBytes - a.reuse.reusedBytes ||
        b.fileVersion - a.fileVersion ||
        (Number(b.file.createdAt) || 0) - (Number(a.file.createdAt) || 0) ||
        String(a.file.fileId).localeCompare(String(b.file.fileId))
    );
    return pool[0];
  }

  if (!content.length) return null;
  content.sort(
    (a, b) =>
      b.reuse.reusedBytes - a.reuse.reusedBytes ||
      (Number(b.file.createdAt) || 0) - (Number(a.file.createdAt) || 0) ||
      String(a.file.fileId).localeCompare(String(b.file.fileId))
  );
  return content[0];
}

/**
 * Everything the tracker stores on a file record so the room can explain
 * "this is v2 of v1 and 1.4 MB were not sent again" — or, for a renamed
 * copy, "this much of it is the same file".
 */
function highestVersionIn(files, groupKey, exclude) {
  let highest = 0;
  for (const file of files || []) {
    if (!file || !file.name) continue;
    if (exclude && file.fileId === exclude.fileId) continue;
    const key = file.groupKey || file.baseName || baseNameOf(file.name);
    if (key !== groupKey) continue;
    const version = Number(file.version) || versionOf(file.name, 1);
    if (version > highest) highest = version;
  }
  return highest;
}

function describeVersion(next, files = []) {
  const ownBase = baseNameOf((next && next.name) || '');
  const parent = findParent(next, files);
  const declared = versionOf((next && next.name) || '', 0);
  const parentVersion = parent ? parent.fileVersion : 0;
  const parentBase = parent
    ? parent.file.groupKey || parent.file.baseName || baseNameOf(parent.file.name)
    : null;
  const groupKey = parentBase || ownBase;
  // Auto-numbered versions continue the group (a rename must not produce two
  // "v2" rows); an explicit "name_v5" keeps the number the user wrote.
  const version = declared || (parent ? Math.max(parentVersion, highestVersionIn(files, groupKey, next)) + 1 : 1);
  const totalChunks = totalChunksOf(next);
  const reuse = parent
    ? parent.reuse
    : { totalChunks, reusedChunks: 0, reusedBytes: 0, savedBytes: 0, savedPercent: 0, sharedPercent: 0, identical: false };
  const comparable = parent ? parent.comparable !== false : true;
  const reuseBasis = !parent
    ? 'none'
    : reuse.identical
      ? 'identical'
      : reuse.reusedBytes > 0
        ? 'chunks'
        : comparable
          ? 'no-shared-chunks'
          : 'layout-changed';
  const result = {
    baseName: ownBase,
    // A renamed revision joins the group it descends from.
    groupKey,
    version,
    parentFileId: parent ? parent.file.fileId : null,
    parentName: parent ? parent.file.name : null,
    parentVersion: parent ? parentVersion : null,
    matchKind: parent ? parent.matchKind : null,
    identical: Boolean(reuse.identical),
    comparable,
    reuseBasis,
    renamedFrom: null,
    totalChunks,
    reusedChunks: reuse.reusedChunks,
    reusedBytes: reuse.reusedBytes,
    savedBytes: reuse.savedBytes,
    savedPercent: reuse.savedPercent,
    sharedPercent: reuse.sharedPercent,
    previousSize: reuse.previousSize || 0,
    unchangedBytes: reuse.unchangedBytes === undefined ? reuse.reusedBytes : reuse.unchangedBytes,
    addedBytes: reuse.addedBytes === undefined ? Math.max(0, Number(next.size) - reuse.reusedBytes) : reuse.addedBytes,
    removedBytes: reuse.removedBytes || 0,
    addedChunks: reuse.addedChunks !== undefined ? (reuse.addedChunks || 0) : totalChunks,
    removedChunks: reuse.removedChunks || 0,
    addedPercent: reuse.addedPercent || 0,
    changedPercent: reuse.changedPercent || 0,
    previousNames: [],
  };
  // The first row of this document's history: everything in it was new to the room.
  result.revisions = [revisionEntry({ ...next, ...result }, { at: Number(next.createdAt) || 0 })];
  return result;
}

/**
 * Same bytes, new name. `fileId` is content addressed, so a rename arrives as
 * a re-announce of an existing id. It must not silently replace the old name
 * with no history: the file is the next revision of the document it already
 * is, so the version advances (v1 -> v2), the group stays, the previous name
 * is recorded as `renamedFrom`, and a history row is appended that says
 * "identical bytes, 0 B new, 0 B removed". Returns null when nothing changed.
 */
function describeRename(next, known, at, files = []) {
  if (!next || !known) return null;
  const from = String(known.name || '').trim();
  const to = String(next.name || '').trim();
  if (!from || !to || from === to) return null;
  const previousNames = Array.isArray(known.previousNames) ? known.previousNames.slice() : [];
  if (!previousNames.includes(from)) previousNames.push(from);
  const size = Number(next.size) || Number(known.size) || 0;
  const chunks = Array.isArray(next.chunks) ? next.chunks : Array.isArray(known.chunks) ? known.chunks : [];
  const previousVersion = Number(known.version) || versionOf(from, 1);
  const groupKey = known.groupKey || known.baseName || baseNameOf(from);
  // A rename of the CURRENT revision is the next version (v1 -> v2). Renaming
  // an older revision that newer content already replaced must not jump ahead
  // of it (that would claim the renamed copy supersedes a newer file), so it
  // keeps its number and only records the new name.
  const tip = highestVersionIn(files, groupKey, known);
  const isTip = previousVersion >= tip;
  const version = isTip ? previousVersion + 1 : previousVersion;
  const history = Array.isArray(known.revisions) && known.revisions.length
    ? known.revisions.slice()
    : [
        revisionEntry(
          {
            ...known,
            version: previousVersion,
            unchangedBytes: size,
            reusedBytes: 0,
            reusedChunks: 0,
            addedBytes: size,
            addedChunks: chunks.length,
            removedBytes: 0,
            removedChunks: 0,
            savedBytes: size,
            savedPercent: size > 0 ? 100 : 0,
          },
          { at: Number(known.createdAt) || 0 }
        ),
      ];
  const stamp = Number(at) || Date.now();
  history.push(
    revisionEntry(
      {
        version,
        name: to,
        size,
        fileHash: next.fileHash || known.fileHash || null,
        chunkCount: chunks.length,
        createdAt: stamp,
        identical: true,
        unchangedBytes: size,
        reusedBytes: size,
        reusedChunks: chunks.length,
        addedBytes: 0,
        addedChunks: 0,
        removedBytes: 0,
        removedChunks: 0,
        savedBytes: size,
        savedPercent: size > 0 ? 100 : 0,
      },
      { at: stamp, changedFrom: from }
    )
  );
  return {
    baseName: baseNameOf(to),
    groupKey,
    version,
    renamedFrom: from,
    previousNames: previousNames.slice(-20),
    revisions: history.slice(-50),
    parentFileId: known.parentFileId || null,
    parentName: known.parentName || null,
    parentVersion: known.parentVersion || null,
    matchKind: known.matchKind || null,
    identical: true,
    comparable: true,
    reuseBasis: 'identical',
    totalChunks: chunks.length,
    reusedChunks: chunks.length,
    reusedBytes: size,
    savedBytes: size,
    savedPercent: size > 0 ? 100 : 0,
    sharedPercent: size > 0 ? 100 : 0,
    previousSize: size,
    unchangedBytes: size,
    addedBytes: 0,
    removedBytes: 0,
    addedChunks: 0,
    removedChunks: 0,
    addedPercent: 0,
    changedPercent: 0,
  };
}

/**
 * Files grouped into one history (by lineage key, so a renamed revision
 * stays with the document it came from), newest version last. Only groups
 * with more than one revision are returned; the dashboard renders them.
 */
function groupVersions(files = []) {
  const groups = new Map();
  for (const file of files) {
    if (!file || !file.name) continue;
    const key = file.groupKey || file.baseName || baseNameOf(file.name);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }

  const out = [];
  for (const [groupKey, list] of groups) {
    const versions = [];
    for (const file of list) {
      // A rename keeps one content id but two names, so its history rows live
      // on the record itself. A content change is a separate record (one per
      // fileId) that already carries its own single revision.
      const revisions =
        Array.isArray(file.revisions) && file.revisions.length ? file.revisions : [null];
      revisions.forEach((revision, index) => {
        const rev = revision || {};
        const isTip = index === revisions.length - 1;
        const name = rev.name || file.name;
        versions.push({
          fileId: file.fileId,
          name,
          version: Number(rev.version) || Number(file.version) || versionOf(name, 1),
          size: Number(rev.size) || Number(file.size) || 0,
          chunkCount: Number(rev.chunkCount) || Number(file.chunkCount) || 0,
          totalChunks: Number(file.totalChunks) || Number(file.chunkCount) || 0,
          savedBytes: Number(rev.savedBytes) || 0,
          savedPercent: Number(rev.savedPercent) || 0,
          reusedBytes: Number(rev.unchangedBytes) || 0,
          reusedChunks:
            rev.reusedChunks !== undefined && rev.reusedChunks !== null
              ? Number(rev.reusedChunks) || 0
              : Number(file.reusedChunks) || 0,
          addedBytes: Number(rev.addedBytes) || 0,
          removedBytes: Number(rev.removedBytes) || 0,
          addedChunks: Number(rev.addedChunks) || 0,
          removedChunks: Number(rev.removedChunks) || 0,
          unchangedBytes: Number(rev.unchangedBytes) || 0,
          parentFileId: isTip ? file.parentFileId || null : null,
          parentName: isTip ? file.parentName || null : null,
          matchKind: isTip ? file.matchKind || null : null,
          identical: rev.identical !== undefined ? Boolean(rev.identical) : Boolean(file.identical),
          comparable: file.comparable !== false,
          reuseBasis: file.reuseBasis || null,
          renamedFrom: rev.changedFrom || (isTip ? file.renamedFrom || null : null),
          createdAt: Number(rev.at) || Number(file.createdAt) || 0,
        });
      });
    }
    if (versions.length < 2) continue;
    versions.sort((a, b) => a.version - b.version || a.createdAt - b.createdAt);
    out.push({
      baseName: groupKey,
      groupKey,
      versions,
      latestFileId: versions[versions.length - 1]?.fileId || null,
    });
  }
  return out.sort((a, b) => a.baseName.localeCompare(b.baseName));
}

/** Marks the newest revision of one lineage group; older ones are superseded. */
function markSuperseded(files = [], groupKey) {
  const group = (files || []).filter(
    (file) => (file.groupKey || file.baseName || baseNameOf(file.name)) === groupKey
  );
  if (!group.length) return group;
  let latest = group[0];
  for (const file of group) {
    const version = Number(file.version) || versionOf(file.name, 1);
    const latestVersion = Number(latest.version) || versionOf(latest.name, 1);
    if (version >= latestVersion) latest = file;
  }
  for (const file of group) file.superseded = file.fileId !== latest.fileId;
  return group;
}

module.exports = {
  CONTENT_MATCH_FRACTION,
  CONTENT_MATCH_MIN_BYTES,
  versionOf,
  baseNameOf,
  sameChunkLayout,
  computeReuse,
  findParent,
  describeVersion,
  describeRename,
  groupVersions,
  markSuperseded,
};
