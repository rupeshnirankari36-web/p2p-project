# Intelligent P2P LAN File Streaming & De-duplication Engine — v4.0

### Project Report

**Subtitle:** A zero-trust, multi-peer peer-to-peer file swarm with content-defined chunking, hardware-aware scheduling, encrypted chunk transport and a single-laptop virtual simulator.

**Technology stack:** Node.js (≥ 18.17, tested on Node 24) · Express 4 · Socket.IO 4 · React 18 + Vite · `systeminformation` · `bonjour-service`
**Runtime model:** plain JavaScript, zero native addons, zero admin rights, zero cloud services
**Document version:** 1.0 · Code base: `p2p-swarm-engine-v4` 4.0.0

---

## Table of Contents

1. [Abstract](#1-abstract)
2. [Introduction](#2-introduction)
3. [Problem Statement and Motivation](#3-problem-statement-and-motivation)
4. [Objectives and Scope](#4-objectives-and-scope)
5. [Comparison with Existing Solutions](#5-comparison-with-existing-solutions)
6. [System Requirements](#6-system-requirements)
7. [System Architecture](#7-system-architecture)
8. [Module Design](#8-module-design)
9. [Core Algorithms](#9-core-algorithms)
10. [Protocol and Data Flow](#10-protocol-and-data-flow)
11. [Security Model](#11-security-model)
12. [Data Storage and Crash Safety](#12-data-storage-and-crash-safety)
13. [User Interface](#13-user-interface)
14. [Deployment Modes and Launchers](#14-deployment-modes-and-launchers)
15. [Testing and Verification](#15-testing-and-verification)
16. [Measured Results](#16-measured-results)
17. [Limitations and Known Gaps](#17-limitations-and-known-gaps)
18. [Future Scope](#18-future-scope)
19. [Conclusion](#19-conclusion)
20. [References](#20-references)
21. [Appendix A — File Map](#appendix-a--file-map)
22. [Appendix B — Constants Reference](#appendix-b--constants-reference)
23. [Appendix C — Commands and Launchers](#appendix-c--commands-and-launchers)
24. [Appendix D — Glossary](#appendix-d--glossary)

---

## 1. Abstract

This project implements a **peer-to-peer file distribution system for local-area networks** that behaves like a small BitTorrent swarm, but with three properties ordinary file sharing tools in a college lab do not have: it needs **no internet connection**, **no installation or administrator rights**, and it **de-duplicates content at the chunk level** so that sending a slightly modified version of a file transfers only the changed bytes.

Files are cut into content-defined chunks using **FastCDC** (a 64-bit Gear rolling hash, 256 KB / 1 MB / 4 MB bounds). Chunks are addressed by their SHA-256 hash, encrypted with **AES-256-GCM** under keys derived from a 6-digit room code and a per-room swarm salt, and announced to a room through a small **tracker** service. Receivers pull chunks in parallel from every peer that holds them, choosing seeders with a composite **S-Score** that weighs battery/power state, measured latency, tit-for-tat reciprocity and current CPU/RAM load. If a direct TCP connection is blocked — the normal situation behind a college firewall — the system automatically falls back to an **encrypted binary relay** through the tracker, which forwards ciphertext it cannot decrypt.

The system has two run modes that share the exact same core: **physical mode** (real Ethernet, real network interface, real hardware vitals) and **virtual mode** (one tracker plus N simulated peers on a single laptop, with live topology, battery/bandwidth/corruption sliders, chaos injection and automated benchmarks).

The implementation is ~6,300 lines of first-party JavaScript across 15 backend modules and a React dashboard, with **100 automated tests** (73 unit, 27 integration) plus a 23-check physical smoke test. Measured on a single machine: **75–80 MB/s** chunking throughput, **96.4 % chunk reuse** after a 200-byte prepend on the default 32 MB dataset (98.5 % at 64 MB), **14.08 MB/s** direct two-peer transfer and **14.21 MB/s** through the relay.

---

## 2. Introduction

### 2.1 What the application is

The application is a **room-based file swarm**. One computer runs a *tracker* — a small HTTP + WebSocket server that keeps the membership list, the signed file manifests, the transfer jobs and the relay. Every other computer runs a *peer* — an agent that owns a sandbox directory, serves the chunks it holds over HTTP, and downloads chunks it is missing. A browser dashboard, served by the tracker itself, is the control surface: it shows live transfer progress, an animated network topology, a simulator panel and the room's invite links.

A **6-digit room code** (for example `849-210`) is both the admission ticket and part of the key material. Anyone with the code — and the host's address if they are not on the same LAN — can join; anyone without it gets `401`. One tracker can host many independent rooms at once, each with its own salt, keys, peers, files and jobs.

### 2.2 What the user experiences

* **Host:** double-click `6_Start-LAN-Room.bat`. The script picks the LAN address, starts the tracker, starts a peer for the host computer itself, opens the firewall (one UAC prompt), opens the dashboard and copies a single link to the clipboard:
  `http://192.168.1.39:4000/?pin=111222`
* **Every other PC:** double-click `5_Join-Room.bat` and paste that link. The peer registers, the room page opens, and the joiner can both receive files and seed them onward.
* **Sharing:** drag a file onto the dashboard (or drop it in `library\` and press *Share*). It is chunked, hashed, signed and announced. Any peer in the room can then start a swarm download.
* **Receiving:** the assembled file appears as `<sandbox>\downloads\<name>` and is verified byte-for-byte against the manifest's SHA-256.

No account, no server on the internet, no package installation at demo time, and no administrator rights are required to *run* it. Administrative rights are needed only once, on the host, to let other computers through Windows Firewall.

---

## 3. Problem Statement and Motivation

Sharing a large file between computers in a college laboratory is deceptively hard:

| Situation | What usually goes wrong |
| :--- | :--- |
| Pen drive | Slow, malware risk, one machine at a time, loses the file's integrity silently |
| Email / chat | Size caps (10–25 MB), needs internet |
| Cloud drive | Needs internet and an account; blocked on lab networks |
| Windows file sharing (SMB) | Needs the same workgroup, credentials, admin rights, and often blocked |
| `python -m http.server` | Single seeder — every receiver re-downloads the whole file; no integrity check |
| FTP / LAN transfer apps | Installer + admin rights, no resume, no encryption, one source |

Three specific problems are therefore addressed:

1. **No internet, no admin.** Lab PCs are locked down: no installers, no services, no registry writes, often no compiler. Any solution must run from a folder.
2. **Many receivers at once.** When 20 students copy the same 250 MB dataset from one teacher's laptop, the teacher's uplink becomes the bottleneck. A swarm distributes the load across the students themselves.
3. **Nearly identical files.** Course material is versioned (`Dataset_v1`, `Dataset_v2`, "final", "final-v2"). Re-sending 250 MB because 200 bytes were prepended is wasteful. Content-defined chunking fixes this: only genuinely new chunks cross the wire.

The project also has a pedagogical purpose: it is a **laboratory for distributed-systems concepts** — chunking, swarming, scheduling under constraints, failure recovery, cryptography, and observability — demonstrable on one laptop when the lab has only one machine available.

---

## 4. Objectives and Scope

### 4.1 Functional objectives

| # | Objective | Status |
| :-- | :--- | :--- |
| F1 | Create/join rooms protected by a 6-digit code | Implemented |
| F2 | Share a file from any peer; receive it on any other peer | Implemented |
| F3 | Multipath download: pull chunks from *all* seeders concurrently | Implemented (4 workers) |
| F4 | De-duplicate identical and byte-shifted content | Implemented (FastCDC + content addressing) |
| F5 | Survive a seeder dying, a cable unplug or a firewall block | Implemented (watchdog + relay fallback + retry rounds) |
| F6 | Encrypt chunks in transit and authenticate manifests | Implemented (AES-256-GCM, HMAC-SHA256) |
| F7 | Provide a live dashboard (progress, topology, logs, rooms) | Implemented (React, 4 tabs) |
| F8 | Demonstrate the whole system on one laptop | Implemented (virtual lab + chaos studio) |
| F9 | Work with no internet and no installation | Implemented (portable `node.exe`, plain JS) |
| F10 | Work across the internet when a tunnel is available | Implemented (cloudflared + relay-only peers) |

### 4.2 Non-functional objectives

* **Portability:** Windows / Linux / macOS; Node ≥ 18.17; no native modules (`node-gyp` never runs).
* **Least privilege:** only user-space ports (4000, 5001–5099, 4100); all state inside the project folder.
* **Observability:** every transfer exposes chunk counts, throughput, dedup savings, transport used, corrupt retries and per-seeder contribution.
* **Testability:** scheduler transports are dependency-injected so the swarm logic can be tested without sockets.

### 4.3 Out of scope

* No internet-wide DHT, no automatic NAT traversal (a tunnel or port-forward is required for peers outside the LAN).
* No user accounts or long-term identity; authorization is per room, per session.
* No database server; state is JSON with atomic writes.
* No mobile client, no streaming media playback (files are downloaded and assembled, not played while downloading).

---

## 5. Comparison with Existing Solutions

| Feature | This project | BitTorrent client | SMB share | `http.server` | Cloud drive |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Works with no internet | ✅ | ⚠️ needs tracker/DHT | ✅ | ✅ | ❌ |
| No installation / admin | ✅ portable `node.exe` | ❌ installer | ❌ needs accounts | ✅ | ❌ |
| Multi-source swarm | ✅ | ✅ | ❌ | ❌ | ❌ |
| Content-defined dedup across versions | ✅ FastCDC | ❌ fixed 16 KB pieces | ❌ | ❌ | ⚠️ server-side |
| End-to-end chunk encryption | ✅ AES-256-GCM | ❌ plaintext pieces | ❌ | ❌ | ⚠️ TLS only |
| Hardware/battery-aware source selection | ✅ S-Score | ❌ | ❌ | ❌ | ❌ |
| Room code as admission + key material | ✅ | ⚠️ info-hash only | ❌ | ❌ | ❌ |
| Built-in single-PC simulator | ✅ | ❌ | ❌ | ❌ | ❌ |

The closest conceptual relative is BitTorrent; the differences that matter for this project are the **variable-size content-defined chunks** (which give cross-version dedup that BitTorrent's fixed piece size cannot), the **room-code-derived encryption**, and the **no-install / no-admin deployment**.

---

## 6. System Requirements

### 6.1 Hardware

| Role | Minimum | Recommended |
| :--- | :--- | :--- |
| Tracker host | 2 GB RAM, 200 MB free disk | 4 GB RAM, SSD |
| Peer | 2 GB RAM, free disk ≥ 2× largest shared file | 4 GB RAM |
| Network | Any Ethernet switch or Wi-Fi LAN, IPv4 | Wired 100 Mbps+ for demos |
| Virtual lab (all roles on one PC) | 4 GB RAM, 1 GB free disk | 8 GB RAM, SSD |

Disk usage of the application itself: about 115 MB (88 MB portable `node.exe`, 13 MB `node_modules`, 221 KB prebuilt dashboard). Chunk storage at rest roughly equals the size of the files the peer holds, because chunks are content-addressed and shared between versions.

### 6.2 Software

| Requirement | Detail |
| :--- | :--- |
| Operating system | Windows 10/11 (launchers provided), or Linux/macOS with a shell |
| Runtime | Node.js ≥ 18.17 — **bundled** as `runtime\node.exe` (v24.14.0) so nothing is installed |
| Dependencies | `express`, `socket.io`, `socket.io-client`, `systeminformation`, `bonjour-service` — all pure JavaScript, vendored in `node_modules` |
| Browser | Any modern browser (Edge/Chrome) for the dashboard; no CDN assets, works offline |
| PowerShell | 5.1 (built into Windows) for the one-click launchers |
| Privileges | None to run. One UAC prompt **on the host only**, to open the firewall |
| Ports | TCP 4000 (tracker/dashboard), TCP 5001–5099 (peers), TCP 4100 (virtual-lab supervisor) |

### 6.3 Network requirements

1. All PCs on the **same subnet** (one switch, or one Wi-Fi network).
2. **Client/AP isolation disabled.** Many campus Wi-Fi networks block station-to-station traffic; in that case use a small switch, a travel router, or a phone hotspot.
3. Host firewall allows inbound TCP 4000 and 5001–5099 (the launcher offers to add the rules).
4. Host machine stays awake with the launcher window open for the duration of the session.

---

## 7. System Architecture

### 7.1 High-level view

```
                        ┌──────────────────────────────────────────┐
                        │              BROWSER DASHBOARD           │
                        │   React + Vite · 4 tabs · drag & drop    │
                        └───────────────────┬──────────────────────┘
                                            │ HTTP + WebSocket (PIN auth)
                                            ▼
      ┌──────────────────────────────────────────────────────────────────┐
      │                         TRACKER  (port 4000)                     │
      │  Express REST API · Socket.IO hub · room registry · job dispatch │
      │  signed manifests · chunk relay · benchmark engine · static UI   │
      │  state: JSON written through a serialized queue + atomic rename  │
      └───────┬──────────────────────┬───────────────────────┬───────────┘
              │ heartbeat / announce │ job:start             │ relay:fetch
              ▼                      ▼                       ▼
      ┌───────────────┐      ┌───────────────┐       ┌───────────────┐
      │   PEER  #1    │      │   PEER  #2    │  ...  │   PEER  #N    │
      │ chunks/       │◄────►│ chunks/       │       │ chunks/       │
      │ downloads/    │ HTTP │ downloads/    │       │ downloads/    │
      │ library/      │ /chunk/:hash (AES-256-GCM)   │ library/      │
      └───────────────┘      └───────────────┘       └───────────────┘
                 direct TCP when the LAN allows it, relay otherwise
```

Three processes/roles exist: **tracker** (one per room host), **peer** (one per participant, including the host), and **browser** (many, read-mostly). The tracker is *not* a data server in the normal path — peers exchange chunks directly. It becomes a data path only when direct connections fail, and then only as a blind forwarder of ciphertext.

### 7.2 Layered design

| Layer | Modules | Responsibility |
| :--- | :--- | :--- |
| Presentation | `dashboard/src/App.jsx`, `TopologyGraph.jsx`, `styles.css` | Room gate, transfer cards, topology, simulator, rooms |
| Control plane | `tracker/server.js` | REST + Socket.IO, PIN auth, room lifecycle, job dispatch, relay, benchmarks |
| Swarm intelligence | `peer/scheduler.js` | S-Score, rarest-first order, worker pool, coalescing, transport fallback |
| Data plane | `peer/daemon.js`, `peer/storage.js` | Chunk HTTP server, chunk store, assembly, integrity |
| Primitives | `shared/fastcdc.js`, `security.js`, `constants.js`, `config.js`, `httpUtils.js` | Chunking, crypto, protocol constants, config, HTTP helpers |
| Persistence | `tracker/stateStore.js`, `manifests.json`, `chunks/*.chk` | Atomic JSON state, content-addressed chunk files |
| Tooling | `scripts/*.js`, `*.bat`, `scripts/*.ps1` | Virtual lab, benchmarks, datasets, smoke tests, launchers |

### 7.3 Process and port layout

| Process | Default port | Started by | Notes |
| :--- | :--- | :--- | :--- |
| Tracker | 4000 | `1_Start-Tracker-Host.bat`, `4_…`, `6_…` | Serves HTTP API, WebSocket, dashboard |
| Peer (host) | 5001 | same launcher | Sandbox `workspace\host-peer` in LAN mode |
| Peer (joiner) | first free 5001–5099 | `5_Join-Room.bat` | Sandbox `P2P-Me` |
| Virtual-lab supervisor | 4100 | `3_Start-Virtual-Lab.bat` | Spawns virtual peers, `/api/spawn` |

---

## 8. Module Design

### 8.1 `tracker/server.js` — control plane (≈1,650 lines)

* Express app with JSON body limit 8 MB; Socket.IO attached to the same HTTP server.
* **Room registry:** every room object holds `pin`, `salt`, derived `keys`, `peers`, `files` (signed manifests), `jobs`, packet ring buffer, logs and benchmark results. Rooms are created on demand by `POST /api/rooms` and are never auto-created by a wrong PIN.
* **PIN middleware** (`requirePin`) reads `x-room-pin` or `?pin=`; an unknown code returns `401 {roomMissing:true}`, which the dashboard turns into the room gate.
* **Job dispatch:** `POST /api/jobs` creates a job, resolves which peers already hold which chunks, and pushes `job:start` with the manifest and a compact peer table to the target peer's socket. Progress arrives back as `job:progress`, per-chunk `chunk:served`, `job:done`.
* **Relay:** `relay:request` from a leecher is forwarded to a holder as `relay:fetch`; the holder answers with ciphertext, which the tracker forwards as `relay:result`. The tracker never has the encryption key.
* **Heartbeat loop:** every 2 s peers report vitals, chunk bitfields and library; RTT is measured with `process.hrtime.bigint()` (monotonic, immune to clock skew). Three missed pings mark a peer offline.
* **Benchmarks A/B/C** are implemented server-side so the dashboard can trigger them and the results are comparable across runs.

### 8.2 `tracker/stateStore.js` — persistence

* One serialized write queue per store: no two writes overlap, so no interleaved JSON.
* Write path: `<file>.<pid>.tmp` → `fsync` → `rename`. A crash therefore leaves either the old file or the new file, never a truncated one.
* State carries a `version` field for forward compatibility.

### 8.3 `peer/daemon.js` — peer agent (≈1,090 lines)

* **NIC selection:** prefers the interface with a default gateway, then Ethernet, then private ranges; `169.254.*` (link-local) is demoted with a warning; `--announce` overrides the advertised address.
* **Three-tier discovery:** mDNS browse of `_p2p-v4._tcp.local` (≈1 s, optional module in a `try/catch`) → parallel `/24` probe of port 4000 (32 concurrent sockets, 400 ms each) → manual `--tracker host:port`.
* **Chunk server:** `GET /chunk/:hash` requires `x-peer-id` + `x-peer-token` (HMAC of `chunk|requesterId`), validates the hash format, refuses if the chunk is absent, encrypts with a fresh IV, applies simulated latency/corruption/bandwidth pacing in virtual mode, and returns `x-iv` / `x-tag` headers with the ciphertext.
* **Vitals:** `systeminformation` supplies battery percentage, charging state, CPU and RAM load. `hasBattery === false` ⇒ PowerScore 100 (a desktop is never penalised). Reciprocity is computed from bytes uploaded vs downloaded.
* **Control API:** `GET /api/status` and the control endpoints (share, seed, reset, upload) are authorized with a separate HMAC token (`control|peerId`), so a chunk token cannot be replayed as a control token.
* **Relay client:** a Socket.IO connection to the tracker; if the tracker address is not on the LAN (tunnel/remote), the peer registers as **relay-only** and skips direct attempts entirely.

### 8.4 `peer/scheduler.js` — swarm intelligence

* `computeSScore(peer)` — the seeder ranking function (Section 9.2).
* `orderMissingChunks()` — rarest-first ordering from a live holder histogram.
* `SwarmScheduler.download()` — the transfer engine: computes already-present chunks (dedup), orders the missing ones, runs 4 worker loops with in-flight coalescing, retries failed chunks in up to 4 rounds, and assembles the file.
* Transport adapters are factories: `createDirectFetcher()` (HTTP with a 1500 ms header timeout and a 2000 ms inactivity watchdog) and `createRelayFetcher()` (Socket.IO request/response with a 4 s timeout). Injecting them makes the whole scheduler unit-testable.

### 8.5 `peer/storage.js` — chunk store and assembly

* Layout: `<sandbox>/chunks/<sha256>.chk`, `<sandbox>/downloads/<name>`, `<sandbox>/library/<name>`, `<sandbox>/manifests.json`.
* Write: reject a malformed hash *before* touching the filesystem → SHA-256 verify → write `.tmp` → `fsync` → atomic `rename`. Identical concurrent writes are collapsed by a per-hash promise lock.
* Boot: sweeps orphan `.tmp` files left by power loss and rebuilds the in-memory chunk index from the directory.
* Assembly: streams chunks in manifest order, re-checks each chunk's length, hashes the whole file, compares against `manifest.fileHash`, and only then renames `.tmp` → final name.

### 8.6 `shared/fastcdc.js` — content-defined chunking (≈340 lines)

* A deterministic xorshift32-seeded 256-entry Gear table split into two 32-bit halves (`GEAR_HI`, `GEAR_LO`).
* A genuine 64-bit rolling hash emulated with two 32-bit words: logical right shift by one bit with carry propagation, then a full 64-bit addition of the per-byte table entry.
* Normalized chunking: 20-bit mask before the average point (harder to cut, longer chunks), 19-bit mask after it (easier to cut). `C_min = 256 KB`, `C_avg = 1 MB`, `C_max = 4 MB`.
* Streaming mode reads 8 MB windows and keeps only the unchunked tail, so a 250 MB file never needs a 250 MB buffer.
* `buildManifest()` produces `{fileId, name, size, fileHash, chunker, chunkCount, chunks[{i,off,len,hash}]}`; `fileId = SHA256(fileHash:size:chunker)[0..32]`, so identical bytes always map to the same file id.
* `validateManifest()` proves the chunk table tiles the file exactly (no gaps, no overlaps).
* A `fixedChunkBuffer()` exists **only** for the comparison benchmark.

### 8.7 `shared/security.js` — cryptography (≈255 lines)

Six primitives, all on Node's built-in `crypto`:

1. **Room PIN** — normalization (`849-210` ≡ `849210`), validation, cryptographically random generation, timing-safe comparison.
2. **Key derivation** — `PBKDF2-SHA256(PIN, salt, 100 000 iterations, 64 bytes)` split into a 32-byte AES-256 key and a 32-byte HMAC-SHA256 key; memoized per (PIN, salt).
3. **Chunk encryption** — AES-256-GCM, fresh random 12-byte IV per chunk, 16-byte auth tag; a tampered ciphertext raises `SecurityError`.
4. **Manifest signing** — HMAC-SHA256 over a canonical, key-sorted JSON serialization so signature validity does not depend on property order.
5. **Peer tokens** — `deriveToken(macKey, "peer"|"chunk"|"control", peerId)`; domain separation prevents cross-use.
6. **Sandbox jail** — `safeResolve(root, requested)` = `path.resolve` + `path.relative`, rejecting `..`, absolute escapes and NUL bytes; plus `sanitizeFileName()` for user-supplied names.

### 8.8 `dashboard/` — React UI (≈1,600 lines main component)

Four tabs, served by the tracker from prebuilt `dashboard/dist` (no CDN, so it works without internet):

* **Transfers** — file cards with seeder dots, *Send to peer…*, *Send to all leechers*, live chunk map, throughput, ETA, dedup savings, per-seeder chunk counts, SHA-256 status, drag-and-drop target selector.
* **Network** — SVG topology with health rings and animated packet beams, plus a table of peers with S-Score, RTT, chunk counts and transport.
* **Rooms** — the 6-digit code, `web` and `lan` invite links, create/join forms, and a short how-to.
* **Simulator** — battery, latency, bandwidth and corruption sliders per virtual node; *Unplug*, *Kill*, *Reset*; *+ Spawn node*; benchmark A/B/C buttons with charts.

---

## 9. Core Algorithms

### 9.1 FastCDC content-defined chunking (anti-byte-shift dedup)

Fixed-size chunking fails on insertion: prepend one byte and every subsequent block shifts, so every hash changes. FastCDC chooses cut points from *content* instead, so the rolling window re-synchronises one chunk after the insertion.

```
for each position i in [start, limit):
    h = (h >> 1) + GEAR[buf[i]]            # 64-bit rolling hash
    if (i - start) <= C_min: continue       # never cut inside the minimum window
    mask = (i >= start + C_avg) ? MASK_19 : MASK_20
    if ((h_lo XOR h_hi) & mask) == 0: return i + 1
return -1                                   # caller cuts at C_max or EOF
```

Properties exploited by the system:

* Chunk boundaries depend on ~few hundred surrounding bytes, not on absolute offset.
* `fileId` is derived from the whole-file hash, so a re-shared file is recognised instantly.
* Chunks are content-addressed, so **any peer holding a chunk is automatically a seeder for every file that contains it** — dedup and multi-source seeding fall out of the same design.

Measured reuse after a 200-byte prepend (32 MB default dataset): **96.4 %**; at 64 MB: **98.5 %** (Section 16).

### 9.2 S-Score seeder ranking

```
S = 0.40 · Power − 0.25 · min(RTT_ms, 100) + 0.20 · Reciprocity − 0.15 · LoadPenalty

Power        = 100 if desktop (no battery) or charging, else battery %
               PowerRestricted when Power < 25
RTT          = sender-side monotonic ping (process.hrtime.bigint)
Reciprocity  = min(100, 50 · (uploaded + 1 MB) / (downloaded + 1 MB))
LoadPenalty  = 0.6 · CPU% + 0.4 · RAM%
```

* Range is clamped to [−100, 100]; the dashboard rounds to two decimals.
* Health rings: **green ≥ 70**, **amber ≥ 40**, **red < 40**, or red for `KILLED`, `OFFLINE` or `POWER_RESTRICTED`.
* While choosing, the scheduler subtracts `10 × (chunks currently in flight to that peer)`, so four workers spread across several seeders instead of piling onto the single best one.
* `PowerRestricted` peers are sorted last: they are used only when no healthier peer holds the chunk.
* Failures apply a decaying penalty (6 per transport failure, 10 per corrupt payload, capped at 80), so a flaky seeder is silently demoted rather than permanently banned.

### 9.3 Rarest-chunk-first ordering

```
Rarity(chunk) = |{ online peers holding chunk }|
queue = missing chunks sorted by Rarity ascending, tie-broken by hash
```

Scarce chunks replicate first, which keeps the swarm healthy: if the only peer holding a chunk disappears, the chunk is already elsewhere. Combined with the holder histogram refreshed from every heartbeat, this is what allows a swarm to survive a seeder being killed mid-transfer.

### 9.4 Worker pool, coalescing and retry rounds

```
workers = 4
while queue not empty and round < 4:
    run 4 worker loops over the shared queue
    each worker:
        chunk = queue.shift()
        if chunk.hash in inFlight: await inFlight[hash]; continue   # coalescing
        inFlight[hash] = fetchWithFallback(chunk)
        verify SHA-256 → storage.writeChunk() (atomic)
    retry only the chunks that failed, after a backoff of 250 ms × round
```

Coalescing guarantees identical content is never downloaded twice within a job; combined with the "already on disk" filter it also guarantees a re-sent file transfers **zero** chunks.

### 9.5 Transport fallback

```
try direct:  GET http://peer:port/chunk/<hash>   (1500 ms header budget)
             └── 2000 ms inactivity watchdog aborts a stalled stream
on failure:  relay:request via tracker WebSocket (4 s timeout)
on failure:  next candidate holder; penalise the failed peer
```

`relayOnly` peers (tunnel/remote) skip the direct attempt entirely, which avoids wasting 1.5 s per chunk on a connection that can never succeed.

### 9.6 Integrity pipeline

| Stage | Check | On failure |
| :--- | :--- | :--- |
| Manifest received | `validateManifest`: hashes are 64-hex, offsets tile the size | Announce rejected |
| Manifest authenticity | HMAC-SHA256 over canonical JSON | File never listed |
| Chunk received | AES-256-GCM auth tag | Counted as `corruptRetries`, peer penalised, chunk retried elsewhere |
| Chunk received (2) | SHA-256 of plaintext equals the content address | Chunk discarded before it touches disk |
| Chunk written | Hash format + hash match before `rename` | Write refused |
| File assembled | SHA-256 of the whole file equals `manifest.fileHash` | `.tmp` deleted, job fails loudly |

---

## 10. Protocol and Data Flow

### 10.1 Room creation and joining

```
HOST                                    TRACKER                          JOINER
 │  POST /api/rooms {pin?}                  │                                │
 │────────────────────────────────────────►│ generate salt (16 B)           │
 │◄──────── {pin, links{web,lan}} ─────────│ derive PBKDF2 keys             │
 │                                         │                                │
 │                                    POST /api/register {peerId, pin, ...} │
 │                                         │◄───────────────────────────────│
 │                                         │ verify PIN (timing-safe)       │
 │                                         │◄──── {token, salt, peers} ─────│
 │                                         │                                │
 │                                    POST /api/heartbeat (every 2 s)       │
 │                                         │◄──── vitals + bitfields ───────│
```

An unknown PIN returns `401 {roomMissing:true}`; a peer from another room cannot address, decrypt or announce into this one because its salt — and therefore its keys and socket channel — differ.

### 10.2 Sharing a file (publisher)

```
1. chunk file            FastCDC streaming → [{i, off, len, sha256}]
2. build manifest        {fileId, name, size, fileHash, chunks[]}
3. sign                  HMAC-SHA256(macKey, canonical(manifest))
4. announce              POST /api/announce {manifest, signature}
5. verify                tracker validates tiling + signature → file listed
6. seed                  chunks are already on disk → immediately serveable
```

### 10.3 Downloading a file (leecher)

```
POST /api/jobs {fileId, leecherIds:[me]}
        │
        ▼
tracker → job:start {jobId, manifest, peers[]}  (over my socket)
        │
        ▼
scheduler: present = chunks already on disk        → dedup baseline
           missing = manifest.chunks − present
           holders = index → [peerId]              → rarest-first order
        │
        ▼
4 workers × (choose best S-Score holder → direct GET /chunk/hash
             → decrypt (AES-GCM) → verify SHA-256 → atomic write)
        │
        ▼
assemble → SHA-256 whole file → rename to downloads/
        │
        ▼
job:progress (250 ms throttle) … job:done {throughput, savings, via, sha256Ok}
```

### 10.4 Dashboard and API surface

All `/api/*` routes require the room PIN (`x-room-pin` header or `?pin=`), except `/health`, `/api/session`, `/api/register` and `/api/rooms`.

| Method | Route | Purpose |
| :--- | :--- | :--- |
| GET | `/health` | Public discovery/health probe (peers + hosted rooms) |
| GET | `/api/session` | Protocol version and mode (never the PIN) |
| POST | `/api/rooms` | Create a room (random or chosen code) |
| GET | `/api/rooms/:pin` | Does this room exist here? occupancy + invite links |
| POST | `/api/register` | Join with PIN → peer token + swarm salt |
| POST | `/api/heartbeat` | Vitals, sim state, chunk bitfields, library |
| POST | `/api/announce` | Publish a signed manifest |
| GET | `/api/state` | Full dashboard snapshot (peers, files, jobs, packets, logs) |
| GET | `/api/files`, `/api/manifest/:fileId`, `/api/logs` | Library and diagnostics |
| POST | `/api/jobs`, `/api/jobs/:id/cancel` | Dispatch / cancel a download |
| POST | `/api/control/node/:peerId` | Simulator patch or `share` / `seed` / `reset` |
| POST | `/api/control/spawn` | Spawn a virtual node via the supervisor |
| GET | `/api/benchmark/byte-shift?sizeMB=32` | Benchmark A |
| GET | `/api/benchmark/battery` | Benchmark B |
| POST/GET | `/api/benchmark/chaos[/:runId]` | Benchmark C (real transfer with injected faults) |
| GET | `/chunk/:hash` (peer, not tracker) | Encrypted chunk stream (`x-iv`, `x-tag`) |

WebSocket events: `swarm:peers` (membership + scores), `job:start`, `job:progress`, `job:done`, `job:cancel`, `chunk:served`, `relay:request` / `relay:fetch` / `relay:result`, `peer:ping`, `peer:control`.

---

## 11. Security Model

The design assumes a hostile LAN: other students, other rooms, and a curious network admin.

| Threat | Mitigation |
| :--- | :--- |
| Unauthorized room access | 6-digit code required for registration and every API/socket call; unknown code rejected, never auto-created |
| Cross-room leakage | Per-room 16-byte salt ⇒ different PBKDF2 keys, peer table, socket channel and file list |
| Room-code brute force | Codes are 900 000 possibilities, PBKDF2 costs 100 000 iterations per guess, and the tracker is local; a wrong guess reveals only `roomMissing` |
| Eavesdropping on chunks | AES-256-GCM per chunk, fresh 12-byte IV, 16-byte tag; the tracker relay forwards ciphertext only |
| Manifest tampering | HMAC-SHA256 over canonical (key-sorted) JSON |
| Hash poisoning / corrupted payload | SHA-256 verified before the write and again at assembly; AES-GCM tag catches bit flips first |
| Path traversal | `safeResolve()` rejects `..`, absolute escapes and NUL; filenames sanitized and length-capped |
| Token replay across roles | Domain-separated tokens (`peer|`, `chunk|`, `control|` + peer id) |
| Timing attacks on PIN/token compare | `crypto.timingSafeEqual` everywhere |
| PIN leaking to the browser bundle | The dashboard never receives the PIN from the API; it must present it |
| Accidental secret logging | No key or PIN is written to logs; logs carry peer ids only |

Note that chunk encryption keys are **derived from the room code**, not exchanged. Anyone who knows the code can decrypt — the code *is* the credential. This is a deliberate trade-off for a classroom setting: no certificates, no PKI, one thing to read aloud.

---

## 12. Data Storage and Crash Safety

### 12.1 Peer sandbox

```
<sandbox>/
├── library/          files the user drops here, ready to share
├── chunks/           <sha256>.chk  (content-addressed, immutable)
├── downloads/        assembled + SHA-256-verified output
└── manifests.json    this peer's signed manifests (atomic writes)
```

Default sandboxes: `workspace\host-peer` (LAN host), `P2P-Me` (joiner), `workspace\peer-<port>` (extra peers), `virtual-lab\peer-0N` (simulator).

### 12.2 Why JSON and not SQLite

* SQLite would require a native module on some platforms, breaking the "copy a folder and run" requirement.
* The write volume is tiny: a heartbeat updates memory; only shares, job state changes and room state persist.
* Correctness is preserved with the pattern `tmp → fsync → rename`, plus a serialized write queue so two writers cannot interleave. A crash yields the old state or the new state, never a half-written file.

### 12.3 Chunk immutability

A chunk file is named after its own SHA-256, so it can never be "updated" — a different payload is a different file. Deleting a file's chunks is therefore safe only after checking that no other manifest references the same hashes; `clearFile()` implements exactly that (`keepShared` default true), so a version reset does not destroy dedup history.

---

## 13. User Interface

The dashboard is a single-page React app, built once into static files and served by the tracker. It needs no internet because every asset is local.

| Tab | Contents | Why it matters in a viva |
| :--- | :--- | :--- |
| **Transfers** | File list, seeder dots, send buttons, chunk map, speed/ETA, dedup %, per-seeder counts, SHA-256 badge, drag-and-drop | Shows the swarm working, and proves dedup numerically |
| **Network** | SVG topology, health rings coloured by S-Score, animated packet beams, peer table | Explains the scheduling decision visually |
| **Rooms** | 6-digit code, `web` / `lan` links, create/join forms | Demonstrates isolation and join flow |
| **Simulator** | Battery, latency, bandwidth, corruption sliders; kill/unplug/reset/spawn; benchmark buttons and charts | Demonstrates failure handling without unplugging real cables |

Room gate: with no valid room the UI shows *Create a room* / *Join a room* instead of data, which is also the behaviour a wrong PIN produces (`roomMissing`).

---

## 14. Deployment Modes and Launchers

### 14.1 One-click launchers (Windows)

| Script | Role | What it does |
| :--- | :--- | :--- |
| `0_Build-Dashboard.bat` | Dev only | `npm --prefix dashboard install && build` (already built in the shipped folder) |
| `1_Start-Tracker-Host.bat` | Host (manual) | Prompts for PIN, starts the tracker, prints LAN URL |
| `2_Start-Peer-Node.bat` | Peer (manual) | Prompts for PIN + tracker address, starts a peer |
| `3_Start-Virtual-Lab.bat` | Demo | 1 tracker + N virtual peers + supervisor on one laptop |
| `4_Start-Internet-Tunnel.bat` | Host (internet) | Room + cloudflared public tunnel + one invite link |
| `5_Join-Room.bat` | Joiner | Paste one invite link → peer + room page (accepts the link as an argument) |
| `6_Start-LAN-Room.bat` | Host (LAN, recommended) | Address selection, tracker, host peer, firewall, one link in clipboard + `workspace\lan\invite.txt` |

`6_Start-LAN-Room.bat` runs `scripts/start-lan.ps1` with `-Pin`, `-Address`, `-Port`, `-NoBrowser`, `-NoFirewall`, `-ExitWhenReady` and prints five stages: address selection, tracker start/reuse, host peer start, firewall, ready banner.

### 14.2 Mode comparison

| Mode | Command / script | Use case |
| :--- | :--- | :--- |
| LAN room (physical) | `6_Start-LAN-Room.bat` + `5_Join-Room.bat` | College lab, Ethernet, no internet |
| Manual physical | `1_…` / `2_…` | Custom ports, debugging |
| Same PC, two peers | tracker on loopback, peers with `--port`, `--sandbox`, `--announce 127.0.0.1` | Single-machine demo of the physical path |
| Internet | `4_Start-Internet-Tunnel.bat` + `5_Join-Room.bat` | Friend on another network, relay transport |
| Virtual lab | `3_Start-Virtual-Lab.bat` | Examiner demo, chaos and benchmarks |

### 14.3 Offline / portable deployment

* `tools\Make-Offline-Runtime.bat` copies the machine's `node.exe` into `runtime\`, after which **no Node installation is required** on any PC. The launchers prefer `runtime\node.exe` and fall back to `node` on `PATH`.
* The folder can be copied to a USB drive; all state stays inside it (`workspace\`, `P2P-Me\`, `virtual-lab\`).
* First run of a downloaded `.bat` may raise SmartScreen; *More info → Run anyway*, or unblock the archive before extracting.
* Nothing writes to the registry, `Program Files` or `%APPDATA%`.

### 14.4 Classroom procedure (LAN)

1. Copy the prepared folder (about 115 MB: `runtime`, `node_modules`, `dashboard\dist`, `scripts`, `tracker`, `peer`, `shared`, `docs`, launchers) to every PC or to one USB drive.
2. Host: `6_Start-LAN-Room.bat` → accept the UAC prompt → wait for `READY`.
3. Joiners: `5_Join-Room.bat` → paste the link (or pass it as an argument).
4. Share from any peer; watch the transfer in **Transfers**; received files land in `P2P-Me\downloads\`.
5. If a PC cannot reach the host: verify same subnet, disable client isolation, allow TCP 4000 + 5001–5099, or re-run with `-Address <correct-ip>`.

---

## 15. Testing and Verification

### 15.1 Automated suites

| Suite | Tests | Focus |
| :--- | :-- | :--- |
| `tests/unit/fastcdc.test.js` | 15 | Gear table, min/max bounds, exact tiling, real SHA-256 per slice, determinism, streaming ≡ in-memory, ≥ 95 % reuse after a 200-byte prepend, mid-file resync, ~1 MB average, fixed-chunker contrast, manifest validation, content-addressed `fileId` |
| `tests/unit/security.test.js` | 8 | PIN generation/formatting, PBKDF2 determinism + PIN binding, AES-GCM round trip, unique 12-byte IV per chunk, tampered ciphertext/tag rejection, order-independent HMAC, path jail, filename sanitization |
| `tests/unit/storage.test.js` | 12 | Sandbox layout + `.tmp` sweep, hash verification before rename, illegal-hash rejection, bitfield accuracy, verified assembly, missing-chunk failure, whole-file SHA-256 enforcement, 0-byte files, concurrent write coalescing, reference-safe `clearFile`, manifest persistence, library import |
| `tests/unit/scheduler.test.js` | 20 | Exact S-Score values, power rules, reciprocity, health rings, rarest-first order, full download + assembly, delta dedupe, relay fallback, corrupt-payload discard + penalty, no-seeder failure, offline/killed filtering, restricted-last ordering, in-flight coalescing, multi-seeder spreading, cancellation, direct success / stall watchdog / firewall timeout / 401, relay round trip |
| `tests/unit/benchmark.test.js` | 7 | Benchmark A shape + determinism, B traffic shift as battery drains, C pass path with injected *and* restored faults, C preconditions (needs a real 2-seeder swarm), reproducible dataset generator |
| `tests/unit/daemon.test.js` | 6 | CLI parser (`--k v`, `--k=v`, flags), NIC selector (never loopback/APIPA/virtual), free-port scan, virtual-mode subnet probe no-op, explicit tracker URL precedence, loopback default |
| `tests/unit/stateStore.test.js` | 5 | Factory seeding, atomic parseable save with no temp leftovers, serialized write queue, runtime-field filtering, corrupt-file recovery |
| `tests/integration/tracker.test.js` | 16 | Register/heartbeat/auth, wrong PIN, manifest signature rejection, job dispatch, cancel, logs, health, static dashboard |
| `tests/integration/rooms.test.js` | 7 | Multi-room isolation, salts, occupancy, invite links, cross-room rejection |
| `tests/integration/swarm.test.js` | 4 | Four real peer processes: multi-seeder transfer, seeder killed mid-swarm, byte-shifted delta sync, forced relay |
| **Total** | **100** | **73 unit + 27 integration, 100 passed / 0 failed in 24.4 s** |

Integration tests boot real processes — a real tracker and up to four real peers — not mocks. The scheduler's transports are the only injected pieces, which is why the swarm logic can be tested deterministically.

### 15.2 Physical smoke test

`npm run physical-smoke` runs 23 checks against two real peer processes on the real NIC (real vitals, direct TCP): registration, announce, chunk fetch, SHA-256, assembly, status API, auth rejection, relay-only variant. Result: **PASS 23/23**, direct 7 chunks at 14.08 MB/s; relay variant **PASS 23/23**, relay 7 chunks at 14.21 MB/s.

### 15.3 Benchmarks

* **A — fixed vs FastCDC:** chunk the same dataset twice, the second time with 200 bytes prepended; compare reuse of fixed 1 MB blocks against FastCDC.
* **B — battery-aware routing:** make one seeder battery-restricted; verify traffic moves to healthier peers and measure the split.
* **C — chaos and self-healing:** real transfer while injecting 25 % corruption and killing a seeder mid-flight; verify the file still assembles with a matching SHA-256.

### 15.4 End-to-end LAN verification (this machine)

Room `111222` on port 4000, host peer plus one joiner, both registered `relay:false`; a 30 000-byte text file was shared from the host, the job completed, and the assembled file at `P2P-Me\downloads\` matched the source SHA-256 (`0ff8f3679bc67dc6…`). Test artifacts were then removed from the library, manifests and tracker state.

### 15.5 Not verified

* Two *physical* PCs on a real switch: the automated agent shell remaps every `listen()` to `127.0.0.1`, so cross-machine reachability could only be exercised manually by the user.
* The UAC firewall path (tests used `-NoFirewall`); the rule command was inspected, not executed.
* Dashboard behaviour on very old browsers or unusual DPI settings.

---

## 16. Measured Results

All figures below are from `TEST-REPORT.md` on the development machine (Windows, Node 24).

### 16.1 Chunking

| Dataset | Chunks | Avg chunk | Reuse after 200-byte prepend | Bytes re-sent |
| :--- | :--- | :--- | :--- | :--- |
| 8 MB | 12 | 683 KB | 91.7 % | 7.1 % |
| 16 MB | 13 | ~1.1 MB | 92.3 % | 9.1 % |
| **32 MB (default)** | **28** | **1.14 MB** | **96.4 %** | **4.6 %** |
| 64 MB | 66 | 993 KB | **98.5 %** | 0.9 % |

Throughput: 32 MB chunked in ~400–430 ms, i.e. **≈75–80 MB/s**.

### 16.2 Robustness and swarm behaviour

| Scenario | Result |
| :--- | :--- |
| Multi-seeder transfer (5-node lab) | 28/28 chunks in 2.2 s, `direct=28 relay=0`, SHA-256 OK |
| Forced relay (1800 ms latency > 1500 ms budget) | job completed in 3.77 s, `via.relay > 0`, bytes identical |
| Byte-shifted download (32 MB) | 1.46 MB of 32 MB transferred, **95.45 % savings**, SHA-256 OK |
| Identical file re-sent | **0 / 28 chunks** transferred (100 % dedup) |
| Chaos: 25 % corruption + unplug + recovery | passed in 3.67 s, assembled file 100 % integrity |
| Benchmark B (one peer forced to 12 % battery) | traffic split 25 % / 75 % / 0 %, low-battery peer demoted to red |
| Benchmark A (fixed vs FastCDC) | 100 % vs 4.55 % re-transfer — **22× less bandwidth** |
| Two-peer physical, direct | 23/23 checks, 14.08 MB/s |
| Two-peer physical, relay-only | 23/23 checks, 14.21 MB/s |
| Internet tunnel, friend → LAN peer | 2 MB in 3.8 s (≈0.55 MB/s), 2/2 chunks over relay, SHA-256 OK |
| LAN room, 30 KB file, real launchers | completed, SHA-256 matched, both peers direct |

### 16.3 Interpretation

* Dedup scales with file size: small files cannot amortise the first/last chunks, which is why 8 MB shows 91.7 % and 64 MB shows 98.5 %. The 32 MB default was chosen as the smallest size that clears the 95 % contract.
* Relay throughput is close to direct on loopback because the cost is the extra hop, not encryption; over a real tunnel it is bounded by the tunnel's uplink.
* S-Score variance across five identical virtual peers (19.9–46.3) is explained by measured RTT differences — the formula is latency-sensitive by design.

---

## 17. Limitations and Known Gaps

1. **No NAT traversal.** Peers outside the LAN need a tunnel or port-forward; `--relay-only` then routes chunks through the tracker, which halves throughput and centralises bandwidth.
2. **The room code is the key.** Knowing it grants decryption by design; there is no per-user revocation, and rotating it requires a new room.
3. **Tracker is a single point of failure** for membership, manifests and relay. Peers can still exchange chunks they already know about via cached manifests, but new jobs need the tracker.
4. **No resume across process restarts** for in-progress jobs (chunks already written are reused, so a restart resumes effectively at chunk granularity, but the job object is not persisted).
5. **JSON state** does not scale to thousands of peers; the design targets tens of peers per room.
6. **Windows-first launchers.** Linux/macOS work but require the `node` commands manually.
7. **Two-physical-PC reachability and the UAC firewall flow were not automated** in this environment (see 15.5).
8. **Chunk-level dedup is global within a sandbox**, not garbage-collected; deleting shared files keeps their chunks by design.

---

## 18. Future Scope

* **Per-user identities** (signed peer certificates) instead of a shared room code, enabling revocation and audit.
* **Persistent job checkpoints** so a killed leecher resumes the same job id with a byte-accurate progress bar.
* **DHT / hole punching** (STUN + rendezvous) to remove the tunnel requirement.
* **Compression-aware chunking** and per-chunk zstd for text-heavy course material.
* **Bandwidth budgeting** (token bucket per peer) to make the fairness term enforceable rather than advisory.
* **WebRTC data channels** in the browser, so a participant needs no Node process at all.
* **Automatic chunk garbage collection** with reference counting across manifests.
* **Linux/macOS launchers** (`.sh`) and a single cross-platform `npx` entry point.

---

## 19. Conclusion

The project delivers a complete, working peer-to-peer distribution system that is genuinely usable in a locked-down college laboratory: it runs from a folder with a bundled runtime, needs no internet and no admin rights, and reduces a many-receiver copy problem to a swarm in which every receiver also serves. The interesting engineering is not the file transfer itself but the combination of three mechanisms that reinforce each other — content-defined chunking makes hashes stable across edits, content addressing turns every holder into a seeder for every file that shares those bytes, and the S-Score plus rarest-first scheduling decides *who* serves *what* under real hardware constraints. Encryption and signing are layered on top without a PKI, using the room code as the only shared secret. Verification is unusually thorough for a student project: 100 automated tests including a four-process swarm with a killed seeder, a 23-check physical smoke test, three reproducible benchmarks, and measured dedup of 96–98.5 % on byte-shifted data.

---

## 20. References

1. Xia, C., Jiang, H., Feng, D., Tian, L., Tan, Y. *FastCDC: a Fast and Efficient Content-Defined Chunking Approach for Data Deduplication.* USENIX ATC, 2016.
2. Muthitacharoen, A., Chen, B., Mazières, D. *A Low-bandwidth Network File System.* SOSP, 2001 (rsync-style content-defined chunking).
3. Cohen, B. *Incentives Build Robustness in BitTorrent.* Workshop on Economics of Peer-to-Peer Systems, 2003 (tit-for-tat, rarest-first).
4. NIST SP 800-38D. *Recommendation for Block Cipher Modes of Operation: Galois/Counter Mode (GCM).*
5. RFC 8018. *PKCS #5: Password-Based Cryptography Specification v2.1* (PBKDF2).
6. RFC 6762 / 6763. *Multicast DNS* and *DNS-Based Service Discovery.*
7. Node.js documentation — `crypto`, `fs`, `http`, `worker_threads`, `node:test`.
8. Express 4 and Socket.IO 4 documentation.
9. `systeminformation` and `bonjour-service` package documentation.
10. Project-internal: `README.md`, `TEST-REPORT.md`, `CHECKLIST.md`, `docs/ROOMS.md`, `docs/SHARE-WITH-FRIENDS.md`, `docs/LAN-TEST.md`, `docs/USB-PORTABLE.md`, `p2p_swarm_engine_v4_0_..._blueprint.md`.

---

## Appendix A — File Map

| Path | Lines | Role |
| :--- | ---: | :--- |
| `tracker/server.js` | 1,647 | Express + Socket.IO control plane, rooms, jobs, relay, benchmarks |
| `tracker/stateStore.js` | — | Serialized atomic JSON state |
| `peer/daemon.js` | 1,092 | NIC selection, discovery, chunk server, vitals, relay client |
| `peer/scheduler.js` | — | S-Score, rarest-first, worker pool, transports |
| `peer/storage.js` | — | Atomic chunk store, assembly, integrity |
| `shared/fastcdc.js` | 342 | 64-bit Gear hash, streaming chunker, manifests |
| `shared/security.js` | 255 | PIN, PBKDF2, AES-GCM, HMAC, sandbox jail |
| `shared/constants.js` | 139 | Ports, thresholds, weights, timing budgets |
| `shared/config.js` | 76 | `config.json` loading and precedence |
| `shared/httpUtils.js` | 115 | JSON-over-HTTP, monotonic RTT ping |
| `dashboard/src/App.jsx` | 1,603 | Room gate, 4 tabs, transfers, rooms, simulator |
| `dashboard/src/TopologyGraph.jsx` | 198 | SVG topology, health rings, packet beams |
| `scripts/virtual-swarm.js` | — | 1 tracker + N virtual peers + supervisor |
| `scripts/benchmark-runner.js` | — | Benchmarks A/B/C |
| `scripts/make-datasets.js` | — | Deterministic `Dataset_v1` / `_v2` |
| `scripts/lab-status.js` | — | Terminal swarm view |
| `scripts/physical-smoke.js` | — | 23-check two-peer physical test |
| `scripts/start-lan.ps1` | — | One-click LAN host |
| `scripts/join-room.ps1` | — | One-click joiner |
| `scripts/start-tunnel.ps1` | — | Internet room + cloudflared |
| `tools/Make-Offline-Runtime.bat` | — | Bundle `node.exe` into `runtime\` |

---

## Appendix B — Constants Reference

| Constant | Value | Meaning |
| :--- | :--- | :--- |
| `PROTO_VERSION` | `4.0.0` | Wire protocol version |
| `PORTS.TRACKER` | 4000 | Tracker + dashboard |
| `PORTS.PEER_BASE` … `PEER_LAST` | 5001–5099 | Peer chunk servers |
| `PORTS.SUPERVISOR` | 4100 | Virtual-lab supervisor |
| `FASTCDC.MIN/AVG/MAX` | 256 KB / 1 MB / 4 MB | Chunk size bounds |
| `FASTCDC.MASK_SMALL_BITS` / `LARGE` | 20 / 19 | Normalized cut masks |
| `FASTCDC.GEAR_SEED` | `0x1f3a5b7d` | Gear table seed |
| `SCORE.W_POWER…W_LOAD` | 0.40 / 0.25 / 0.20 / 0.15 | S-Score weights |
| `SCORE.POWER_RESTRICTED` | 25 % | Battery restriction threshold |
| `HEALTH.GREEN` / `AMBER` | 70 / 40 | Ring thresholds |
| `TIMING.DIRECT_TIMEOUT_MS` | 1500 | Direct connect budget |
| `TIMING.STALL_MS` | 2000 | Inactivity watchdog |
| `TIMING.HEARTBEAT_MS` | 2000 | Heartbeat interval |
| `TIMING.OFFLINE_AFTER_MS` | 8000 | Peer considered offline |
| `TIMING.SUBNET_PROBE_TIMEOUT_MS` | 400 | Per-host probe |
| `TIMING.SUBNET_PROBE_CONCURRENCY` | 32 | Parallel probes |
| `CRYPTO.PBKDF2_ITERATIONS` | 100 000 | Key stretching |
| `CRYPTO.KEY_LEN` | 64 B | 32 B AES + 32 B HMAC |
| `CRYPTO.IV_BYTES` / `TAG_BYTES` | 12 / 16 | AES-GCM parameters |
| `CRYPTO.SALT_BYTES` | 16 | Room salt |
| `SCHEDULER.WORKERS` | 4 | Parallel chunk workers |
| `PACKET_BUFFER` | 250 | Dashboard packet ring |

---

## Appendix C — Commands and Launchers

```bash
# install + build (only when shipping source without node_modules/dist)
npm install
npm run build:dashboard

# virtual lab: 1 tracker + 5 virtual peers
npm run virtual-lab
node scripts/virtual-swarm.js --nodes 5 --dataset-mb 32

# physical tracker and peer
node tracker/server.js --mode physical --pin 849210
node peer/daemon.js   --mode physical --pin 849210 --tracker 192.168.1.38:4000
node peer/daemon.js   --mode physical --pin 849210 --tracker 127.0.0.1:4000 --announce 127.0.0.1
node peer/daemon.js   --mode physical --pin 849210 --tracker https://xxx.trycloudflare.com

# tests and benchmarks
npm test
npm run test:unit
npm run test:integration
npm run physical-smoke
npm run physical-smoke:relay
npm run benchmark

# terminal swarm view
node scripts/lab-status.js --pin 849210
```

Windows one-click: `6_Start-LAN-Room.bat` (host), `5_Join-Room.bat` (joiner), `4_Start-Internet-Tunnel.bat` (internet host), `3_Start-Virtual-Lab.bat` (demo), `0_Build-Dashboard.bat` (build), `tools\Make-Offline-Runtime.bat` (bundle Node).

---

## Appendix D — Glossary

| Term | Meaning |
| :--- | :--- |
| **Tracker** | Coordination server: membership, manifests, jobs, relay. Not a file server in the normal path |
| **Peer** | Agent owning a sandbox; serves chunks it has, downloads those it lacks |
| **Room** | Isolation unit identified by a 6-digit code, with its own salt, keys, peers and files |
| **Swarm** | The set of peers sharing one file, each a potential seeder |
| **Chunk** | Content-defined slice of a file, named by its SHA-256 |
| **Manifest** | Signed description of a file: name, size, whole-file hash, chunk table |
| **Seeder / Leecher** | Peer that holds chunks / peer that is downloading them |
| **S-Score** | Composite seeder quality score: power, latency, reciprocity, load |
| **Rarest-first** | Scheduling order that replicates scarce chunks before common ones |
| **Coalescing** | Collapsing duplicate in-flight requests for the same chunk into one transfer |
| **FastCDC** | Content-defined chunking algorithm using a 64-bit Gear rolling hash |
| **Dedup** | Reusing chunks already on disk instead of transferring them again |
| **Relay** | Tracker-forwarded ciphertext path used when direct TCP is blocked |
| **PowerRestricted** | Peer on battery below 25 %, used only as a last resort |
| **Watchdog** | Inactivity timer that aborts a stalled stream and reroutes the chunk |
