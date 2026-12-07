'use strict';

require('../helpers/env');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const versions = require('../../shared/versions');
const { chunkBuffer, buildManifest, sha256Hex, chunkProfileFor } = require('../../shared/fastcdc');
const { generateBuffer } = require('../../scripts/benchmark-runner');

function manifest(name, buffer) {
  return buildManifest({
    name,
    size: buffer.length,
    fileHash: sha256Hex(buffer),
    chunks: chunkBuffer(buffer),
  });
}

/** Same path the peer uses for a real upload: chunks scaled to the file size. */
function adaptiveManifest(name, buffer) {
  const profile = chunkProfileFor(buffer.length);
  return buildManifest({
    name,
    size: buffer.length,
    fileHash: sha256Hex(buffer),
    chunks: chunkBuffer(buffer, { adaptive: true }),
    chunker: profile.tag,
  });
}

const BASE = generateBuffer(8 * 1024 * 1024, 11);
const EDITED = Buffer.concat([Buffer.from('EDITED HEADER 2026\n'), BASE]);

// A KB-sized document with one paragraph changed — the case that used to be
// a single chunk, so every edit looked like 100% new data.
const SMALL = generateBuffer(48 * 1024, 21);
const SMALL_EDITED = (() => {
  const copy = Buffer.from(SMALL);
  copy.write('revised paragraph with new numbers and dates', 22 * 1024);
  return copy;
})();
const SMALL_RENAMED = (() => {
  const copy = Buffer.from(SMALL);
  copy.write('a short changed sentence', 40 * 1024);
  return copy;
})();

describe('version lineage', () => {
  it('reads version markers from names, without inventing them', () => {
    assert.equal(versions.versionOf('Dataset_v1.bin'), 1);
    assert.equal(versions.versionOf('Dataset_v2.bin'), 2);
    assert.equal(versions.versionOf('report-v3.pdf'), 3);
    assert.equal(versions.versionOf('notes version 4.txt'), 4);
    assert.equal(versions.versionOf('photo (2).png'), 2);
    assert.equal(versions.versionOf('plain.pdf'), 1);
    assert.equal(versions.versionOf('plain.pdf', 0), 0);
    assert.equal(versions.versionOf('myvideo.mp4', 0), 0);
  });

  it('reduces every revision to the same base name', () => {
    assert.equal(versions.baseNameOf('Dataset_v2.bin'), versions.baseNameOf('Dataset_v1.bin'));
    assert.equal(versions.baseNameOf('design_v2_final.pdf'), versions.baseNameOf('design_v3_final.pdf'));
    assert.equal(versions.baseNameOf('photo (1).png'), versions.baseNameOf('photo (2).png'));
    assert.notEqual(versions.baseNameOf('report_v2.pdf'), versions.baseNameOf('invoice_v2.pdf'));
  });

  it('measures the bytes a new version reuses instead of re-sending', () => {
    const v1 = manifest('report_v1.bin', BASE);
    const v2 = manifest('report_v2.bin', EDITED);
    const reuse = versions.computeReuse(v2, v1);
    assert.ok(reuse.reusedChunks >= 1);
    assert.ok(reuse.reusedBytes > v2.size * 0.5, `reused ${reuse.reusedBytes} of ${v2.size}`);
    assert.equal(reuse.savedBytes, reuse.reusedBytes);
    assert.ok(reuse.savedPercent > 50);
  });

  it('links v2 to v1 and reports how much was saved', () => {
    const v1 = manifest('report_v1.bin', BASE);
    const v2 = manifest('report_v2.bin', EDITED);
    const info = versions.describeVersion(v2, [{ ...v1, version: 1, createdAt: 1 }]);
    assert.equal(info.version, 2);
    assert.equal(info.parentFileId, v1.fileId);
    assert.equal(info.parentName, 'report_v1.bin');
    assert.equal(info.parentVersion, 1);
    assert.equal(info.baseName, versions.baseNameOf('report_v2.bin'));
    assert.ok(info.savedBytes > 0);
    assert.ok(info.savedPercent > 50);
  });

  it('leaves a first upload version 1 with nothing reused', () => {
    const lone = versions.describeVersion(manifest('budget_v1.xlsx', BASE), []);
    assert.equal(lone.version, 1);
    assert.equal(lone.parentFileId, null);
    assert.equal(lone.savedBytes, 0);
    assert.equal(lone.savedPercent, 0);
  });

  it('advances the version when the re-upload has no marker in its name', () => {
    const v1 = { ...manifest('notes.bin', BASE), version: 1, createdAt: 1 };
    const v2 = manifest('notes.bin', EDITED);
    const info = versions.describeVersion(v2, [v1]);
    assert.equal(info.version, 2);
    assert.equal(info.parentFileId, v1.fileId);
    assert.ok(info.savedPercent > 50);
  });

  it('groups revisions into the history shown in the room', () => {
    const v1 = { ...manifest('report_v1.bin', BASE), version: 1, createdAt: 1 };
    const v2 = {
      ...manifest('report_v2.bin', EDITED),
      version: 2,
      createdAt: 2,
      parentFileId: v1.fileId,
      parentName: 'report_v1.bin',
      savedBytes: 1234,
      savedPercent: 90,
    };
    const groups = versions.groupVersions([v2, v1]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].latestFileId, v2.fileId);
    assert.deepEqual(groups[0].versions.map((entry) => entry.version), [1, 2]);
    assert.equal(groups[0].versions[1].parentFileId, v1.fileId);
    assert.deepEqual(versions.groupVersions([v1]), [], 'single files need no history');
  });

  it('marks older revisions as superseded', () => {
    const v1 = { ...manifest('report_v1.bin', BASE), version: 1, fileId: 'file-v1' };
    const v2 = { ...manifest('report_v2.bin', EDITED), version: 2, fileId: 'file-v2' };
    const records = [v1, v2];
    versions.markSuperseded(records, versions.baseNameOf('report_v2.bin'));
    assert.equal(v1.superseded, true);
    assert.equal(v2.superseded, false);
  });

  /* ---- the same accounting, at KB and byte scale ---- */

  it('splits a KB-sized file into many chunks so an edit is partly reusable', () => {
    const chunks = adaptiveManifest('notes_v1.txt', SMALL).chunks;
    assert.ok(chunks.length >= 8, `expected many chunks, got ${chunks.length}`);
    assert.equal(chunks.reduce((sum, chunk) => sum + chunk.len, 0), SMALL.length);
  });

  it('counts the exact bytes a small file keeps, not just "same or not"', () => {
    const v1 = adaptiveManifest('notes_v1.txt', SMALL);
    const v2 = adaptiveManifest('notes_v2.txt', SMALL_EDITED);
    const reuse = versions.computeReuse(v2, v1);

    assert.equal(reuse.totalChunks, v2.chunks.length, 'every chunk of v2 is checked');
    assert.ok(reuse.savedBytes > SMALL.length * 0.8, `saved only ${reuse.savedBytes} B`);
    assert.ok(reuse.savedBytes < SMALL.length, 'the edited chunk is not counted as saved');
    assert.equal(reuse.savedBytes, reuse.reusedBytes);
    assert.ok(reuse.savedPercent > 80 && reuse.savedPercent < 100, `saved ${reuse.savedPercent}%`);
    assert.equal(
      reuse.savedPercent,
      Math.round((reuse.savedBytes / v2.size) * 1000000) / 10000,
      'the percentage is the measured bytes over the file size'
    );
  });

  it('still reports reuse when only a single byte changed in a tiny file', () => {
    const tiny = generateBuffer(900, 31);
    const tinyEdited = Buffer.from(tiny);
    tinyEdited[500] ^= 0xff;
    const reuse = versions.computeReuse(adaptiveManifest('log_v2.txt', tinyEdited), adaptiveManifest('log_v1.txt', tiny));

    assert.ok(reuse.reusedChunks >= 1, 'the untouched chunks are still reused');
    assert.ok(reuse.savedBytes > 0, 'byte-scale savings are not rounded to zero');
    assert.ok(reuse.savedPercent > 25, `saved ${reuse.savedPercent}%`);
  });

  it('does not invent a relationship between unrelated files', () => {
    const left = adaptiveManifest('alpha.bin', generateBuffer(20 * 1024, 41));
    const right = adaptiveManifest('beta.bin', generateBuffer(20 * 1024, 42));
    assert.equal(versions.findParent(left, [right]), null);
    assert.equal(versions.computeReuse(left, right).savedBytes, 0);
  });

  it('links a revision whose file name changed completely', () => {
    const v1 = { ...adaptiveManifest('budget_draft.xlsx', SMALL), version: 1, createdAt: 1 };
    const renamed = adaptiveManifest('final_budget_2026.xlsx', SMALL_EDITED);
    const info = versions.describeVersion(renamed, [v1]);

    assert.equal(info.matchKind, 'content', 'matched by content, not by name');
    assert.equal(info.parentFileId, v1.fileId);
    assert.equal(info.parentName, 'budget_draft.xlsx');
    assert.equal(info.version, 2);
    assert.ok(info.savedBytes > SMALL.length * 0.8, `saved only ${info.savedBytes} B`);
    assert.equal(info.groupKey, versions.baseNameOf('budget_draft.xlsx'));
  });

  it('keeps a renamed revision in the same history as its original', () => {
    const v1 = { ...adaptiveManifest('budget_draft.xlsx', SMALL), version: 1, createdAt: 1 };
    const renamedCore = adaptiveManifest('final_budget_2026.xlsx', SMALL_RENAMED);
    const renamed = {
      ...renamedCore,
      ...versions.describeVersion(renamedCore, [v1]),
      createdAt: 2,
    };
    const groups = versions.groupVersions([renamed, v1]);

    assert.equal(groups.length, 1, 'one history, two names');
    assert.deepEqual(groups[0].versions.map((entry) => entry.name), [
      'budget_draft.xlsx',
      'final_budget_2026.xlsx',
    ]);
    assert.equal(groups[0].versions[1].matchKind, 'content');
    assert.ok(groups[0].versions[1].savedBytes > 0);

    versions.markSuperseded([v1, renamed], groups[0].baseName);
    assert.equal(v1.superseded, true);
    assert.equal(renamed.superseded, false);
  });

  /* ---- evidence rules: no invented versions, no fake 0% ---- */

  it('counts identical bytes as 100% reused even across a chunk-layout change', () => {
    const bytes = generateBuffer(200 * 1024, 71);
    // `manifest()` uses the old protocol profile; `adaptiveManifest` the new one.
    const oldLayout = manifest('policy_v1.pdf', bytes);
    const newLayout = adaptiveManifest('policy_v1.pdf', bytes);
    const reuse = versions.computeReuse(newLayout, oldLayout);

    assert.equal(reuse.identical, true);
    assert.equal(reuse.savedBytes, bytes.length);
    assert.equal(reuse.savedPercent, 100);
  });

  it('does not chain two unrelated files that happen to share a name', () => {
    const left = { ...adaptiveManifest('report.pdf', generateBuffer(30 * 1024, 72)), version: 1, createdAt: 1 };
    const right = adaptiveManifest('report.pdf', generateBuffer(30 * 1024, 73));
    const info = versions.describeVersion(right, [left]);

    assert.equal(info.parentFileId, null, 'a shared name is not proof of lineage');
    assert.equal(info.version, 1);
    assert.equal(info.reuseBasis, 'none');
  });

  it('links a version the name declares, and says the reuse is really zero', () => {
    const left = { ...adaptiveManifest('report_v1.pdf', generateBuffer(30 * 1024, 74)), version: 1, createdAt: 1 };
    const right = adaptiveManifest('report_v2.pdf', generateBuffer(30 * 1024, 75));
    const info = versions.describeVersion(right, [left]);

    assert.equal(info.version, 2);
    assert.equal(info.parentFileId, left.fileId);
    assert.equal(info.comparable, true);
    assert.equal(info.reuseBasis, 'no-shared-chunks');
    assert.equal(info.savedBytes, 0);
  });

  it('records a rename as the next version, with nothing new and nothing removed', () => {
    const core = adaptiveManifest('budget_draft.xlsx', SMALL);
    const known = {
      ...core,
      version: 1,
      groupKey: versions.baseNameOf('budget_draft.xlsx'),
      createdAt: 1,
      parentFileId: null,
    };
    const renamed = { ...core, name: 'final_budget_2026.xlsx' };
    const info = versions.describeRename(renamed, known, 2, [known]);

    assert.equal(info.renamedFrom, 'budget_draft.xlsx');
    assert.deepEqual(info.previousNames, ['budget_draft.xlsx']);
    assert.equal(info.version, 2, 'a rename of the current revision is v2');
    assert.equal(info.groupKey, known.groupKey);
    assert.equal(info.savedBytes, SMALL.length);
    assert.equal(info.savedPercent, 100);
    assert.equal(info.reuseBasis, 'identical');
    assert.equal(info.addedBytes, 0, 'nothing is new');
    assert.equal(info.removedBytes, 0, 'nothing was removed');
    assert.equal(info.unchangedBytes, SMALL.length);
    assert.equal(info.revisions.length, 2);
    assert.deepEqual(
      info.revisions.map((entry) => entry.name),
      ['budget_draft.xlsx', 'final_budget_2026.xlsx']
    );
    assert.equal(info.revisions[1].changedFrom, 'budget_draft.xlsx');

    assert.equal(
      versions.describeRename(renamed, { ...known, name: 'final_budget_2026.xlsx' }, 3, [known]),
      null
    );
  });

  it('does not let renaming an older revision leapfrog newer content', () => {
    const v1 = { ...adaptiveManifest('draft.docx', SMALL), version: 1, createdAt: 1 };
    const v2 = { ...adaptiveManifest('draft.docx', SMALL_EDITED), version: 2, createdAt: 2 };
    const renamed = versions.describeRename({ ...v1, name: 'draft_old.docx' }, v1, 3, [v1, v2]);
    assert.equal(renamed.version, 1, 'the renamed old revision stays v1');
    assert.equal(renamed.renamedFrom, 'draft.docx');
    assert.equal(renamed.addedBytes, 0);
  });

  it('reports unchanged, new and removed bytes for an edited file', () => {
    const v1 = adaptiveManifest('minutes.txt', SMALL);
    const v2 = adaptiveManifest('minutes.txt', SMALL_EDITED);
    const info = versions.describeVersion(v2, [{ ...v1, version: 1, createdAt: 1 }]);

    assert.equal(info.unchangedBytes, info.savedBytes);
    assert.equal(info.addedBytes + info.unchangedBytes, v2.size, 'new + unchanged tile the file');
    assert.equal(info.removedBytes, Math.max(0, v1.size - info.unchangedBytes));
    assert.ok(info.addedBytes > 0 && info.addedBytes < v2.size * 0.2, `new ${info.addedBytes} B`);
    assert.ok(info.addedChunks > 0);
    assert.equal(info.changedPercent, Math.round(((info.addedBytes + info.removedBytes) / Math.max(v1.size, v2.size)) * 1e6) / 1e4);
  });

  it('shows a rename as v1 then v2 in one history, both 100% identical', () => {
    const core = adaptiveManifest('draft.docx', SMALL);
    const v1 = { ...core, ...versions.describeVersion(core, []), createdAt: 1 };
    const renamedCore = { ...core, name: 'final.docx' };
    const v2 = {
      ...v1,
      ...versions.describeRename(renamedCore, v1, 2, [v1]),
      name: 'final.docx',
      createdAt: 2,
    };

    const groups = versions.groupVersions([v2]);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].versions.map((entry) => entry.version), [1, 2]);
    assert.deepEqual(groups[0].versions.map((entry) => entry.name), ['draft.docx', 'final.docx']);
    assert.equal(groups[0].versions[1].renamedFrom, 'draft.docx');
    assert.equal(groups[0].versions[1].addedBytes, 0);
    assert.equal(groups[0].versions[1].removedBytes, 0);
    assert.equal(groups[0].versions[1].savedPercent, 100);
  });

  it('flags a parent chunked with another layout instead of reporting 0%', () => {
    const bytes = generateBuffer(120 * 1024, 76);
    const oldLayout = { ...manifest('plan.txt', bytes), version: 1, createdAt: 1 };
    const edited = Buffer.from(bytes);
    edited.write('changed paragraph', 1000);
    const info = versions.describeVersion(adaptiveManifest('plan.txt', edited), [oldLayout]);

    assert.equal(info.version, 2, 'it is still a new version of that document');
    assert.equal(info.comparable, false);
    assert.equal(info.reuseBasis, 'layout-changed');
    assert.equal(info.savedBytes, 0);
  });

  it('never repeats a version number inside one history group', () => {
    const v1 = { ...adaptiveManifest('chapter.txt', SMALL), version: 1, createdAt: 1 };
    const v2 = { ...adaptiveManifest('chapter.txt', SMALL_EDITED), version: 2, createdAt: 2 };
    const renamed = { ...adaptiveManifest('appendix.txt', SMALL_RENAMED), version: 1, createdAt: 3 };
    const info = versions.describeVersion(renamed, [v1, v2]);

    assert.equal(info.version, 3, 'auto numbering continues the group');
  });
});
