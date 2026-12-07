# Security & trust — what the swarm has, what it lacks, and how to close each gap

Audience: whoever operates a room. Every claim below names the code and the test that
proves it. Items marked **GAP** are not implemented; each has a concrete fix.

## 1. Trust model (be explicit about it)

This is a **LAN room tool**, not an account system:

* A 6-digit room code is the only credential. Whoever has it is a member.
* The tracker is the room's authority: it admits peers, stores manifests, and now
  records who was allowed to send what.
* The threat model is: other students on the same switch, a curious tunnel visitor, a
  peer that lies about its chunks, a crash mid-transfer. It is **not** an Internet-facing
  multi-tenant service (see the gaps).

## 2. Are the shared and the received file the same? Yes — four independent checks

| Step | Mechanism | Failure behaviour | Evidence |
| :--- | :--- | :--- | :--- |
| Chunk on the wire | AES-256-GCM, fresh 12-byte IV, 16-byte tag, per room | tampered ciphertext throws, chunk is refetched elsewhere | `tests/unit/security.test.js`; 25 % corruption live test |
| Chunk on disk | SHA-256 of the plaintext computed **before** write, `.chk.tmp → verify → rename` | mismatch → discarded, peer penalised, retried (3 attempts) | `tests/unit/storage.test.js`, `tests/unit/scheduler.test.js` |
| Assembled file | whole-file SHA-256 compared with `manifest.fileHash` | mismatch → `EINTEGRITY`, temp file deleted, job fails loudly | `ChunkStorage.assemble`, `tests/unit/storage.test.js` |
| Manifest | HMAC-SHA256 over the canonical core, timing-safe verify | tracker answers 400 and logs the rejection | `tests/unit/security.test.js`, `tests/integration/tracker.test.js` |

The dashboard shows `SHA-256 OK` per completed job. A receiver never gets a file under a
real name unless all four checks passed. `docs/VERSIONING.md` has the arithmetic.

## 3. Implemented controls

| Control | Where | Notes |
| :--- | :--- | :--- |
| Per-room salt + PBKDF2-SHA256 (100k) → AES key + HMAC key | `shared/security.js` | memoized per process; PIN never stored |
| Room isolation | `tracker/server.js` | separate salt, files, jobs, keys per room code |
| PIN on every dashboard API + Socket.io handshake | `requirePin`, `io.use` | 401 without it; no PIN in logs or `/api/session` |
| **Brute-force lockout (new)** | `requirePin`, `authRateLimit` | 10 wrong codes / 60 s from one address → 429 + `Retry-After` for 30 s, even for the correct code. `tests/integration/auth-guard.test.js` |
| Strict path jail + filename sanitising | `security.safeResolve`, `sanitizeFileName` | traversal, NUL, absolute paths, 180-char cap |
| **Receiver consent (new)** | tracker `requests` + `peer.handleJobStart` | policy per peer (`auto`/`ask`), decisions: allow once / allow this sender / allow this room / deny; 120 s TTL; enforced by the **receiver**, not only the UI; every decision audited. `tests/integration/consent.test.js` |
| **Security audit trail (new)** | `state.audit` | registrations, wrong codes, lockouts, requests, decisions, rejections |
| Transfer capability in the dispatch | `job:start.approval` | a peer with policy `ask` refuses an unapproved dispatch outright |
| Chunk fetch requires a room-derived peer token | `authorizeChunk` | bound to the requesting peer id |
| Unprivileged ports, no native modules, no admin rights | `shared/constants.js` | 4000 / 5001-5099 / 4100 |
| Hardened response headers (new) | tracker middleware | `nosniff`, `no-referrer`, `SAMEORIGIN`, no `X-Powered-By` |

## 4. Gaps — the honest checklist

Severity is about a hostile student on the same network, not a nation state.

| # | Gap | Risk | Fix | Effort |
| :-: | :--- | :--- | :--- | :--- |
| S1 | **No TLS.** The room code, tokens and manifest metadata travel in clear HTTP headers. Chunk bodies are AEAD-encrypted, but a sniffer can read the code and derive the key. | **High** — confidentiality collapses against a passive sniffer | Terminate the dashboard + peer ports on HTTPS/WSS with a per-room self-signed cert whose fingerprint the join link carries; long term use SPAKE2/SRP so the code is never transmitted. Interim: tunnel-only mode over an untrusted network. | 2-3 days |
| S2 | **Shared room key = no per-peer identity.** Every member can derive another peer's token and HMAC key, so a member could impersonate a seeder or sign a manifest as someone else. | **High** — "who sent this?" is not provable between members | Ed25519 keypair per peer at first run; register the public key; manifests signed by the owner and verified against it; tokens replaced by signed nonce challenges. | 2-3 days |
| S3 | Room code is a bearer credential; no revocation, no per-member removal. | Medium | Membership list with `remove member`; re-key the room (epoch + salt rotation) when someone leaves. | 1-2 days (depends on S2) |
| S4 | No replay/rollback protection. A captured signed manifest could be re-announced, or an old version replayed as current. | Medium | `issuedAt` + monotonic `nonce` + room `epoch` in the manifest core; tracker rejects stale/duplicate nonces. | 1 day |
| S5 | Chunk authorisation is broad: any member may fetch any chunk hash it knows. | Medium (a member can already decrypt with the room key) | Short-lived capability `HMAC(peer, fileId, expiry)` minted on approval and required by `/chunk/:hash`. | 1 day |
| S6 | No acceptance quota or size policy. A member can fill a receiver's disk. | Medium | Per-peer quota (`--max-accept-mb`), free-space check before dispatch, size shown in the consent prompt (already included). | 0.5 day |
| S7 | No malware/type policy. A received `.exe`/`.js` lands in `downloads/` unfiltered. | Medium | Extension deny/warn list, quarantine folder, optional Defender/ClamAV hook, Mark-of-the-Web on Windows. | 1 day |
| S8 | Audit trail is in memory, last 200 entries. | Low | Append-only `audit.jsonl` with rotation next to the state file. | 0.5 day |
| S9 | Dashboard has no login: anyone holding the code can approve on a receiver's behalf. | Low (matches the room model) | Per-peer approval secret printed on that peer's console; approvals require it. | 1 day |
| S10 | No CSRF/Origin check on mutating APIs (the PIN is the barrier). | Low | Reject mutations whose `Origin` is not the serving origin. | 0.5 day |
| S11 | No forward secrecy / key rotation inside a long room. | Low | Per-epoch keys; rotate every N minutes or N GB. | 1 day (depends on S3) |

**Not a gap, on purpose:** chunk-level random IVs (no nonce reuse), timing-safe
comparisons, no secrets in logs, and no `eval`/dynamic `require` of remote content.

## 5. Operator checklist (what to do today)

1. Share the code over a channel that is not the network you are transferring on.
2. On a managed/locked-down switch, prefer the relay over a tunnel: only ciphertext
   leaves the machine, but the tunnel gives you TLS for the metadata too.
3. Set `--require-approval` on receivers you do not fully trust; watch the audit panel.
4. Check `SHA-256 OK` on every completed job before using the file.
5. Use a fresh room code per session; a code is a password, not an identity.
6. Point `--sandbox` at local disk, not a synced folder (OneDrive/Dropbox) — sync tools
   fight atomic renames.

## 6. What to do next, in order

S1 → S2 → S5 → S3/S4 → S6/S7 → S8/S9/S10. S1 and S2 are the two that turn "encrypted
chunks" into "a trusted transfer": everything else is hardening around them.
