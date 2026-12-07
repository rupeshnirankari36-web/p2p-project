# How the room knows two files are the same (and what the numbers mean)

This is the answer to "how are you getting that both files before and after are the same?".
It is deliberately mechanical — nothing is guessed from the file name alone.

## 1. Identity is content, not a name

Three fingerprints are computed by `shared/fastcdc.js` on the peer that shares a file:

| Fingerprint | What it is | Used for |
| :--- | :--- | :--- |
| `hash` per chunk | SHA-256 of the chunk bytes | de-duplication and byte accounting |
| `fileHash` | SHA-256 of the whole file | "is this literally the same file?" |
| `fileId` | `sha256(fileHash + size + chunker)`, truncated | the room's primary key for one *content* |

`fileId` contains **no file name**. That is why renaming a file and sending it again
arrives as the *same* `fileId`: the bytes did not change, so the identity did not change.
The tracker then has to decide what that *means* — rename, new version, or unrelated file —
and it does that with evidence, not with the name:

| Evidence | Result |
| :--- | :--- |
| Same `fileId`, different name | **rename** — same content, recorded as the next revision |
| Same base name **and** shared chunks (or a declared `v2`) | **new version** of that document |
| Different name **and** ≥ 50 % of the smaller file's bytes shared | **same content**, renamed document |
| Same base name, **zero** shared bytes, same chunk layout | **unrelated file** (two people saved `report.pdf`) |
| Chunker tag differs (old protocol manifest) | version link kept, but reuse is reported as **not measurable** |

Two files are only compared byte-for-byte when they were cut with the same chunker
(`fastcdc-v4b`). A manifest from an older build has no chunk hash in common with a
re-chunked one, which is *not* the same thing as "0 % shared".

## 2. The three numbers

For every revision the tracker stores, relative to its parent (`shared/versions.js`):

```
unchangedBytes = sum of len(chunk) for every chunk of the new file the room already had
addedBytes     = new.size  - unchangedBytes        // had to be transferred
removedBytes   = prev.size - unchangedBytes        // was there, is not any more
savedPercent   = unchangedBytes / new.size * 100
changedPercent = (addedBytes + removedBytes) / max(new.size, prev.size) * 100
```

`addedBytes + unchangedBytes == new.size` always holds, so the UI can never show
"97 % same" next to a number larger than the file.

Because chunks are content-defined (FastCDC), these numbers survive insertions and
deletions in the middle of a file: the cut points re-synchronise, so the untouched
regions are found again instead of every later chunk being invalidated by a byte shift.

**They are byte-accurate, not a textual diff.** A changed chunk counts as fully new even
if only one byte inside it differs; the chunk size (a few KB for a small document,
256 KiB for a large one) bounds that imprecision. The panel says "new"/"removed", never
"line 42 changed".

## 3. Why "v2 · 0 % same" used to appear

Two independent causes, both fixed:

1. **Chunk-layout cliff (16 MB).** The chunker used to switch profile at 16 MB, so a
   document that grew past the boundary was re-cut from scratch: zero hash overlap even
   though almost all bytes were identical. Every file ≥ 1 MiB now shares one profile
   (`64 KiB / 256 KiB / 1 MiB`, tag `fastcdc-v4b`).
2. **Name-only lineage.** Any two files with the same base name were linked as v1 → v2.
   Two unrelated `report.pdf` files, and an old manifest compared against a re-chunked
   one, produced a real "0 %" that looked like data loss. Lineage now needs evidence, and
   an incomparable pair is shown as "chunk layout changed · reuse not measurable".

## 4. Renames: the rules

`fileId` is stable across a rename, so the tracker stores one record per content and a
history of names on it (`revisions[]`).

* **Rename of the current revision** → it becomes the next version. `report.txt` then
  `report_final.txt` is `v1` then `v2`, 100 % same, **0 B new, 0 B removed**.
* **Rename of an older revision** (newer content already exists in the group) → keeps its
  number. It must not jump ahead of a newer file and claim to supersede it.
* **Renaming back** → another revision row; the history shows every name the content had.
* **Same name, same bytes, sent again** → a no-op. One record, no version bump, no fake v2.
* **Rename + edit** → new content, new `fileId`, linked by content, numbered after the
  highest version in the group (no duplicate `v2` rows).

The panel renders `v1 draft.docx` → `v2 final.docx · renamed from draft.docx · identical
bytes · 0 B new`, and for real edits `v2 · 98.2 % same · 600 B new · 0 B removed`.

## 5. Integrity: the received file is the sent file

1. Every chunk is SHA-256 checked **before** it is written (`peer/storage.js`), after
   AES-256-GCM authentication — a corrupted or substituted chunk is discarded and retried
   from another peer.
2. The assembled file is hashed again and compared with `manifest.fileHash`
   (`ChunkStorage.assemble`); a mismatch throws `EINTEGRITY` and the temp file is deleted,
   so a half-correct file never appears under a real name.
3. The job reports `sha256Ok` to the tracker and the dashboard.
4. The manifest itself is HMAC-SHA256 signed over its canonical core and verified by the
   tracker before it is accepted (`shared/security.js`).

## 6. Tests that pin this behaviour

* `tests/unit/versions.test.js` — evidence rules, rename rules, byte arithmetic.
* `tests/unit/fastcdc.test.js` — continuity across 16 MB, ≥ 95 % stability after a prepend.
* `tests/integration/upload-versions.test.js` — the **real** drop → chunk → sign →
  announce path: edited KB file, rename of the only revision, rename of an older
  revision, rename + edit, identical re-send.
