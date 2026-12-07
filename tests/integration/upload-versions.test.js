'use strict';

require('../helpers/env');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  tmpDir,
  getFreePort,
  startTracker,
  startPeer,
  stopProcess,
  trackerState,
} = require('../helpers/harness');
const { generateBuffer } = require('../../scripts/benchmark-runner');

const PIN = '760004';

/**
 * The version panel is only worth anything if it agrees with the real upload
 * path: browser drop -> tracker -> peer library -> chunk -> sign -> announce.
 * This drives exactly that path (no hand-written manifests) for a KB-sized
 * document, its edit under the same name, a rename of unchanged bytes, and a
 * rename combined with an edit.
 */
describe('version panel through the real upload path', () => {
  let tracker;
  let peer;
  let trackerPort;
  let base;

  const upload = async (name, bytes) => {
    const response = await fetch(
      `${base}/api/peers/uploader/upload?name=${encodeURIComponent(name)}&share=true`,
      {
        method: 'POST',
        headers: { 'x-room-pin': PIN, 'content-type': 'application/octet-stream' },
        body: bytes,
      }
    );
    const reply = await response.json().catch(() => null);
    assert.equal(response.status, 200, JSON.stringify(reply));
    assert.ok(reply.shared && reply.shared.fileId, 'the peer chunked and announced the file');
    return reply.shared;
  };

  const fileById = async (fileId) => {
    const state = await trackerState(trackerPort, PIN);
    return state.files.find((file) => file.fileId === fileId);
  };

  before(async () => {
    trackerPort = await getFreePort();
    const peerPort = await getFreePort();
    tracker = await startTracker({
      port: trackerPort,
      pin: PIN,
      stateFile: path.join(tmpDir('p2p-upload-versions-'), 'state.json'),
    });
    peer = await startPeer({
      port: peerPort,
      pin: PIN,
      trackerPort,
      id: 'uploader',
      name: 'Uploader',
      sandbox: path.join(tmpDir('p2p-upload-versions-peer-'), 'peer'),
    });
    base = `http://127.0.0.1:${trackerPort}`;
  });

  after(async () => {
    await stopProcess(peer);
    await stopProcess(tracker);
  });

  it('shows v2 reuse for an edited KB file and 100% for a rename of the same bytes', async () => {
    const original = generateBuffer(40 * 1024, 91);
    const v1 = await upload('chapter_notes.txt', original);

    const first = await fileById(v1.fileId);
    assert.equal(first.version, 1);
    assert.ok(first.chunkCount > 4, `expected small chunks, got ${first.chunkCount}`);
    assert.equal(first.chunker, 'fastcdc-v4b');
    assert.equal(first.totalChunks, first.chunkCount);

    const edited = Buffer.from(original);
    edited.write('a rewritten paragraph with new figures', 12 * 1024);
    const v2 = await upload('chapter_notes.txt', edited);

    const second = await fileById(v2.fileId);
    assert.equal(second.version, 2);
    assert.equal(second.parentFileId, v1.fileId);
    assert.equal(second.parentName, 'chapter_notes.txt');
    assert.equal(second.matchKind, 'name');
    assert.equal(second.comparable, true);
    assert.equal(second.reuseBasis, 'chunks');
    assert.ok(second.savedBytes > 30 * 1024, `only ${second.savedBytes} B counted as reused`);
    assert.ok(second.savedPercent > 60, `saved ${second.savedPercent}%`);

    // Rename unchanged bytes: the content id cannot change, so the room must
    // report "same file, renamed" instead of losing the old name and history.
    const renamed = await upload('final_chapter_notes.txt', original);
    assert.equal(renamed.fileId, v1.fileId, 'identical bytes keep their content id');

    const renamedRecord = await fileById(v1.fileId);
    assert.equal(renamedRecord.name, 'final_chapter_notes.txt');
    assert.equal(renamedRecord.renamedFrom, 'chapter_notes.txt');
    assert.deepEqual(renamedRecord.previousNames, ['chapter_notes.txt']);
    assert.equal(
      renamedRecord.version,
      1,
      'renaming an older revision must not jump ahead of the newer v2'
    );
    assert.equal(renamedRecord.savedBytes, original.length);
    assert.equal(renamedRecord.savedPercent, 100);
    assert.equal(renamedRecord.addedBytes, 0, 'identical bytes mean nothing new to send');
    assert.equal(renamedRecord.removedBytes, 0);
    assert.equal(renamedRecord.unchangedBytes, original.length);
    assert.equal(renamedRecord.revisions.length, 2, 'both names are kept in the history');
    assert.equal(renamedRecord.parentFileId, null);

    // Rename + edit, under a name with no version token: lineage by content,
    // numbered after the versions the group already has (no duplicate v2).
    const renamedEdited = Buffer.from(original);
    renamedEdited.write('an appendix added after renaming', 30 * 1024);
    const v3 = await upload('appendix_added.txt', renamedEdited);

    const third = await fileById(v3.fileId);
    assert.equal(third.version, 3);
    assert.equal(third.parentFileId, v1.fileId);
    assert.equal(third.matchKind, 'content');
    // The chunk holding the edit (and the tail) is re-sent; the rest is reused.
    assert.ok(third.savedBytes > 25 * 1024, `only ${third.savedBytes} B reused after the rename`);
    assert.ok(third.savedPercent > 60 && third.savedPercent < 100, `reused ${third.savedPercent}%`);

    const state = await trackerState(trackerPort, PIN);
    const group = state.versions.find((entry) =>
      entry.versions.some((version) => version.fileId === v3.fileId)
    );
    assert.ok(group, 'every renamed revision stays in one history');
    assert.deepEqual(
      [...new Set(group.versions.map((entry) => entry.name))].sort(),
      ['appendix_added.txt', 'chapter_notes.txt', 'final_chapter_notes.txt'].sort()
    );
    assert.equal(group.latestFileId, v3.fileId);
    assert.equal(
      group.versions.filter((entry) => entry.fileId === v1.fileId).length,
      2,
      'the original name and the rename are both history rows'
    );
    assert.equal(
      group.versions.some(
        (entry) => entry.fileId === v1.fileId && entry.renamedFrom === 'chapter_notes.txt'
      ),
      true
    );
  });

  it('turns a rename of the only revision into v2 with 0 B new and 0 B removed', async () => {
    const bytes = generateBuffer(30 * 1024, 93);
    const first = await upload('solo_report.txt', bytes);
    const renamed = await upload('solo_report_final.txt', bytes);
    assert.equal(renamed.fileId, first.fileId, 'a rename keeps the same content id');

    const record = await fileById(first.fileId);
    assert.equal(record.version, 2, 'the renamed file is v2 of the original');
    assert.equal(record.renamedFrom, 'solo_report.txt');
    assert.equal(record.unchangedBytes, bytes.length);
    assert.equal(record.addedBytes, 0);
    assert.equal(record.removedBytes, 0);
    assert.equal(record.savedPercent, 100);
    assert.deepEqual(
      record.revisions.map((entry) => entry.name),
      ['solo_report.txt', 'solo_report_final.txt']
    );

    const state = await trackerState(trackerPort, PIN);
    const group = state.versions.find((entry) =>
      entry.versions.some((version) => version.fileId === first.fileId)
    );
    assert.ok(group, 'the rename shows up in the version panel');
    assert.deepEqual(group.versions.map((entry) => entry.version), [1, 2]);
    assert.equal(group.versions[1].addedBytes, 0);
  });

  it('re-uploading the identical file is a no-op, not a fake v2', async () => {
    const bytes = generateBuffer(24 * 1024, 92);
    const first = await upload('memo.txt', bytes);
    const again = await upload('memo.txt', bytes);
    assert.equal(again.fileId, first.fileId);

    const state = await trackerState(trackerPort, PIN);
    const record = state.files.find((file) => file.fileId === first.fileId);
    assert.equal(record.version, 1, 'same bytes are the same revision');
    assert.equal(record.parentFileId, null);
    assert.equal(
      state.files.filter((file) => file.name === 'memo.txt').length,
      1,
      'the room holds one record, not two'
    );
  });
});
