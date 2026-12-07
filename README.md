# Intelligent P2P LAN File Streaming & De-duplication Engine — v4.0

**Ultimate Lab & Virtual Simulator Edition** · Node.js + React · zero native dependencies · zero admin rights

A zero-trust, multi-peer P2P swarm that streams files over a college Ethernet LAN, de-duplicates
content with FastCDC content-defined chunking, and can demonstrate the *entire* distributed system
on a single laptop with a live animated topology, virtual hardware sliders, chaos injection and
automated benchmark charts.

Sharing is organised in **rooms**: a 6-digit code creates a room, anyone with the code (and the
host's address, if they are on another network) joins it, and every file shared in a room is
visible only inside that room. One tracker hosts many rooms, each with its own swarm salt, peers,
files and transfer queue. See **[docs/ROOMS.md](docs/ROOMS.md)** for the full walkthrough, and
**[docs/SHARE-WITH-FRIENDS.md](docs/SHARE-WITH-FRIENDS.md)** for the invite/install guide you can
send to a friend.

---

## 1. What makes it different

| Capability | How it is implemented here |
| :--- | :--- |
| Multi-peer swarm distribution | 4 concurrent workers per leecher, chunk-level pull from every seeder that holds it |
| Anti-byte-shift delta sync | 64-bit Gear rolling-hash FastCDC, 256 KB / 1 MB / 4 MB, normalized masks |
| Rarest-chunk-first scheduling | Live holder histogram, scarce chunks replicate first |
| Tit-for-tat fairness | Reciprocity term inside the S-Score |
| Hardware & battery aware routing | `systeminformation` vitals (or virtual sliders), `hasBattery === false` ⇒ PowerScore 100 |
| Zero-config LAN discovery | mDNS → parallel `/24` subnet probe → manual IP + Room PIN |
| Firewall fallback | Direct encrypted HTTP chunk stream, automatic tracker WebSocket binary relay |
| No-admin / antivirus safe | Plain `.js` + official signed `node.exe`, all state under `./workspace` or a USB folder |
| Built-in single-PC simulator | 1 tracker + N virtual peers, live packet beams, chaos studio, benchmark suite |

---

## 2. Requirements

* **Node.js ≥ 18.17** (tested on Node 24). No compiler, no `node-gyp`, no admin rights.
* Windows / Linux / macOS. Windows launchers are included as `.bat` files.
* One open **user-space** port per role: `4000` tracker, `5001+` peers, `4100` virtual-lab supervisor.
* No privileged ports, no registry writes, no system directories.

Runtime footprint: ~104 npm packages (Express, Socket.io, `systeminformation`, `bonjour-service`) —
all pure JavaScript.

---

## 3. Install

```bash
npm install                 # backend + tests
npm run build:dashboard     # builds dashboard/dist (React + Vite)
```

On Windows without a terminal, run **`0_Build-Dashboard.bat`** instead.

---

## 4. Quick start — Mode 2: Virtual Lab on one laptop

```bash
npm run virtual-lab
# or: node scripts/virtual-swarm.js --nodes 5 --dataset-mb 32
# Windows: double-click 3_Start-Virtual-Lab.bat
```

This creates:

```
virtual-lab/
├── datasets/Dataset_v1.bin         32 MB deterministic dataset
├── datasets/Dataset_v2.bin         same bytes + 200 bytes prepended
├── tracker/state.json              atomic swarm state
├── peer-01 … peer-05/              isolated sandboxes (chunks/, downloads/, library/)
└── logs/                           one log file per process
```

and prints:

```
==============================================================
  VIRTUAL SWARM LAB v4.0.0  (1 tracker + 5 peers)
==============================================================
  Room PIN     : 849-210
  Dashboard    : http://127.0.0.1:4000/?pin=849210
  Supervisor   : http://127.0.0.1:4100/api/nodes
==============================================================
```

Virtual peers 1–2 auto-seed `Dataset_v1.bin`, peer 3 auto-seeds the byte-shifted
`Dataset_v2.bin`, peers 4–5 start empty so you can watch a swarm transfer.

Open the dashboard URL. The PIN is also required by every API call, so a random student on the
campus LAN cannot drive another group's swarm.

### What to show an examiner

1. **Transfers** — send `Dataset_v1.bin` to a peer that has nothing: the card shows chunks landing,
   MB/s, ETA, the chunk map and the seeder→receiver lane with per-seeder chunk counts.
2. **Network** — packet beams fly from seeders to leechers; green/amber/red health rings follow the S-Score.
3. **Simulator** — drag a seeder's battery to 12 % (ring turns red, traffic moves), set corruption to 25 %,
   click **Unplug** mid-transfer, then **+ Spawn node**, then run benchmarks A/B/C.
4. **Rooms** — the room code, its LAN invite links, and the create/join forms.
5. **Drag & drop** — pick a target in the `Drop files →` selector, then drag a file from Explorer onto
   the page. It streams to that peer (HTTP on the LAN, 512 KB relay slices for a NAT peer), lands in
   `<sandbox>\library\` and is announced to the room. Files received by a peer end up in
   `<sandbox>\downloads\`.

---

## 5. Rooms — create, join and share

A room is identified by a **6-digit code** and hosted by one tracker. Creating a room does not
start another process: the tracker keeps every room separate (own peers, files, jobs, packet feed,
logs and PBKDF2 keys derived from a per-room salt).

### In the browser

1. Open the dashboard. With no room you get the gate: **Create a room** (random code, or your own)
or **Join a room** (code, plus the host address if you are not on the host's network).
2. The room code is in the header on every tab, and **Rooms** lists the invite links:
   * `web` — the address you are on now;
   * `lan` — `http://<host-lan-ip>:4000/?pin=<code>`, reachable by every PC on the same Ethernet/Wi-Fi.
3. **Transfers** lists the room's files. `Send to peer…` or `Send to all leechers` starts a swarm
   download; the card renders chunk progress, speed, ETA, dedup savings, the chunk map and which
   seeder supplied how many chunks.

### In a terminal (peer nodes)

```bash
# host: one tracker = one address hosting many rooms
node tracker/server.js --mode physical --pin 849210

# each participant: same room code, the host's address if discovery is blocked
node peer/daemon.js --mode physical --pin 849210 --tracker 192.168.1.38:4000

# optional: advertise a different address than the picked NIC (multi-NIC, tunnel, same PC)
node peer/daemon.js --mode physical --pin 849210 --tracker 127.0.0.1:4000 --announce 127.0.0.1

# joining through a tunnel: relay-only is detected from the public address
node peer/daemon.js --mode physical --pin 849210 --tracker https://xxx.trycloudflare.com

# Windows, one click: room + public tunnel + one invite link (host)
#   4_Start-Internet-Tunnel.bat
# Windows, one click: friend pastes that link, peer node + room page open (friend)
#   5_Join-Room.bat
```

`1_Start-Tracker-Host.bat` and `2_Start-Peer-Node.bat` prompt for the same values.

### Ethernet vs. internet

| Path | What happens |
| :--- | :--- |
| Same Ethernet / Wi-Fi | Peer discovers the tracker by mDNS → `/24` probe → manual IP; chunks stream **directly** between the computers over the LAN |
| Internet (friend elsewhere) | Host: **`4_Start-Internet-Tunnel.bat`** starts the room, opens a public cloudflared tunnel, proves it answers and prints one invite link (code inside it, copied to the clipboard). Friend: **`5_Join-Room.bat`**, paste that link - the peer node and the room page start by themselves. The host PC joins the room too (peer `… (this PC)`, sandbox `workspace\host-peer`), so a dropped file can be sent on. Chunks use the **relay** when a direct socket is impossible |
| Same PC, two peers | Start the tracker on loopback, give each peer its own `--port`, `--sandbox` and `--announce 127.0.0.1` |
| Internet, NAT on both sides | Automatic: a peer whose `--tracker` is not on the LAN registers as **relay-only**, so chunks go through the relay from the first byte instead of wasting 1.5 s per chunk on a direct attempt. `--relay-only` forces it, `--allow-direct` opts out. Peer control (share/seed/reset) also travels over the relay socket, so a remote friend can **send** files too |

A relayed chunk is still AES-256-GCM ciphertext: the tracker forwards bytes it cannot decrypt.
Because each room derives its keys from its own salt, a peer from room A cannot decrypt, address or
announce into room B — see `tests/integration/rooms.test.js`.

---

## 6. Mode 1: Physical College Lab (Ethernet)

```
PC #1 : 1_Start-Tracker-Host.bat       -> prints LAN IP + 6-digit Room PIN
PC #2+: 2_Start-Peer-Node.bat          -> enter that PIN (and IP if auto-discovery is blocked)

or, for a friend on another network:
PC #1 : 4_Start-Internet-Tunnel.bat    -> starts the room + public tunnel, copies ONE invite link
PC #2 : 5_Join-Room.bat                -> paste that link, nothing else to type
```

Each peer stores its sandbox in `workspace/peer-<port>/`:

```
workspace/peer-5001/
├── library/        <-- put files here, then share them from the dashboard (Tab 3)
├── chunks/         <-- content-addressed encrypted-at-rest-ready chunk store
├── downloads/      <-- assembled, SHA-256 verified files
└── manifests.json  <-- this peer's signed manifests
```

Discovery failover order:

1. **mDNS** `_p2p-v4._tcp.local` (≈1 s when the switch allows multicast)
2. **parallel `/24` probe** on port 4000, 32 concurrent sockets, 400 ms timeout (≈2–3 s)
3. **manual** `--tracker <ip>` + Room PIN

Transport failover: direct TCP/HTTP chunk stream with a 1500 ms connect budget, then the tracker's
Socket.io binary relay. A 2000 ms inactivity watchdog aborts stalled streams, penalises the peer and
reroutes the chunk.

A USB "portable" layout is described in `docs/USB-PORTABLE.md`.

---

## 7. Architecture

```
                 ┌──────────────────────────────────────────────────────┐
                 │            UNIFIED P2P CORE (v4.0)                   │
                 │  FastCDC chunker · S-Score router · Rarest-first     │
                 │  4-worker pool · AES-256-GCM · HMAC-SHA256           │
                 └───────────────┬──────────────────────┬───────────────┘
                                 │                      │
              physical mode ─────┘                      └───── virtual mode
        real Ethernet NIC, real vitals                 1 tracker + N peers
        3-tier discovery, WS relay                     on one laptop, isolated
                                                       sandboxes + sim controls
```

| Path | Responsibility |
| :--- | :--- |
| `shared/constants.js` | Ports, FastCDC thresholds/masks, S-Score weights, timing budgets |
| `shared/fastcdc.js` | 64-bit Gear rolling hash, streaming chunker, manifest build/validate |
| `shared/security.js` | Room PIN, PBKDF2 keys, AES-256-GCM, HMAC-SHA256, sandbox path jail |
| `shared/config.js`, `shared/httpUtils.js` | `config.json` loading, JSON-over-HTTP + monotonic RTT ping |
| `tracker/server.js` | Express + Socket.io, PIN auth, signed manifests, job dispatch, chunk relay, benchmark API |
| `tracker/stateStore.js` | Serialized write-queue, `tmp` + atomic `rename` JSON persistence |
| `peer/daemon.js` | NIC selector, 3-tier discovery, encrypted chunk server, telemetry, relay client |
| `peer/scheduler.js` | S-Score, rarest-first, 4-worker pool, in-flight coalescing, watchdog, transports |
| `peer/storage.js` | Atomic chunk writes, SHA-256 verification, assembly, orphan `.tmp` sweep |
| `scripts/virtual-swarm.js` | Supervisor: 1 tracker + N virtual peers + `/api/spawn` |
| `scripts/benchmark-runner.js` | Benchmarks A/B/C (also `npm run benchmark` from a terminal) |
| `scripts/make-datasets.js` | Deterministic `Dataset_v1.bin` / `Dataset_v2.bin` |
| `scripts/lab-status.js` | Terminal swarm view (`node scripts/lab-status.js --pin 849210`) |
| `scripts/physical-smoke.js` | Two-peer physical-mode smoke test (real NIC, real vitals, direct TCP) |
| `dashboard/` | React (Vite) transfer UI + room gate, 4 tabs, served by the tracker from `dashboard/dist` |

---

## 8. Algorithms

### 8.1 FastCDC (content-defined chunking)

```
C_min = 262,144 B    C_avg = 1,048,576 B    C_max = 4,194,304 B
mask below C_avg = 20 bits (harder cut)   above C_avg = 19 bits (easier cut)
```

The Gear hash is a genuine **64-bit** rolling hash implemented with two 32-bit words
(`hHi`, `hLo`): logical shift right by one bit, then a full 64-bit addition of the per-byte gear
entry. Chunking is streaming (8 MB read window), so a 250 MB file never needs a 250 MB buffer.

Measured on this machine (Node 24, Windows): ~80 MB/s chunking throughput, ~1.0 MB average chunk,
**96–98.5 % of chunk hashes survive a 200-byte prepend** (see `TEST-REPORT.md`).

### 8.2 S-Score (seeder ranking)

```
S = 0.40 · Power − 0.25 · min(RTT_ms, 100) + 0.20 · Reciprocity − 0.15 · LoadPenalty
Power        = 100 for AC desktops / charging laptops, else battery %   (< 25 ⇒ POWER_RESTRICTED)
RTT          = sender-side process.hrtime.bigint() ping (clock-skew immune)
Reciprocity  = min(100, 50 · (uploaded + 1 MB) / (downloaded + 1 MB))
LoadPenalty  = 0.6 · CPU% + 0.4 · RAM%
```

Health rings: green ≥ 70, amber ≥ 40, red < 40 / low battery / killed / offline.
`POWER_RESTRICTED` peers are only used when no other peer holds the chunk.
The live in-flight count is subtracted while choosing, so four workers spread across seeders.

### 8.3 Rarest-chunk-first + coalescing

`Rarity(c) = |{online seeders holding c}|`, ascending. Requests for the same hash are coalesced
through an in-flight `Map`, so identical content is never downloaded twice — that is also what makes
delta sync work: chunks already present on disk are never requested at all.

---

## 9. Security model

| Layer | Implementation |
| :--- | :--- |
| Room admission | 6-digit room code, required for register / every API call / Socket.io auth; an unknown code is rejected, not auto-created |
| Room isolation | Per-room swarm salt ⇒ separate PBKDF2 keys, peer table, files, jobs and relay channels |
| Peer identity | `HMAC-SHA256(macKey, "peer|peerId")` token, timing-safe comparison |
| Chunk confidentiality | AES-256-GCM with a fresh 12-byte IV + 16-byte tag per chunk, key from `PBKDF2-SHA256(PIN, swarmSalt)` |
| Manifest integrity | HMAC-SHA256 over a canonical (key-sorted) manifest core |
| Directory traversal | Every path goes through `safeResolve()` = `path.resolve` + `path.relative` inside-root check |
| Hash poisoning | Chunk writes verify SHA-256 before the atomic `rename`, and again on assembly |
| Fallback relay | Ciphertext only: the tracker forwards bytes it cannot decrypt |

Chunks and manifests are never written outside the peer sandbox; no secret is ever logged, and the
dashboard never receives the PIN from the API (it must present it).

---

## 10. HTTP API (all `/api/*` require `x-room-pin` or `?pin=`, except `/health`, `/api/session`, `/api/register`, `/api/rooms`)

The `x-room-pin` header selects *which room* the call operates on. An unknown code returns `401`
with `roomMissing: true`; the dashboard uses that to show the room gate.

| Method | Route | Purpose |
| :--- | :--- | :--- |
| GET | `/health` | Public discovery/health probe (peers + hosted rooms) |
| GET | `/api/session` | Protocol + mode (no PIN leak) |
| POST | `/api/rooms` | Create a room — random or `{pin}`; returns code + LAN/web join links |
| GET | `/api/rooms/:pin` | Does this room exist here? peers/files counts + join links |
| POST | `/api/register` | Peer joins with Room PIN → token + swarm salt |
| POST | `/api/heartbeat` | Vitals, sim state, chunk bitfields, library |
| POST | `/api/announce` | Signed manifest publication |
| GET | `/api/state` | Full dashboard snapshot (peers, files, jobs, packets, logs, benchmarks) |
| GET | `/api/files`, `/api/manifest/:id`, `/api/logs` | Library and manifest inspection |
| POST | `/api/jobs`, `/api/jobs/:id/cancel` | Dispatch / cancel downloads |
| POST | `/api/control/node/:peerId` | Simulator patch or `{action:'share'|'seed'|'reset'}` |
| POST | `/api/control/spawn` | `+ Spawn Virtual Node` via the supervisor |
| GET | `/api/benchmark/byte-shift?sizeMB=32` | Benchmark A |
| GET | `/api/benchmark/battery` | Benchmark B |
| POST/GET | `/api/benchmark/chaos[/:runId]` | Benchmark C (real transfer with injected faults) |
| GET | `/chunk/:hash` (peer) | Encrypted chunk stream (peer token, `x-iv`, `x-tag`) |

---

## 11. Tests

```bash
npm test                 # unit + integration (100 tests)
npm run test:unit        # 73 unit tests (chunker, crypto, storage, scheduler, tracker store, benchmarks, NIC/CLI)
npm run test:integration # 27 integration tests (tracker API, room isolation, 4-peer swarm)
npm run physical-smoke   # 22-check two-peer physical-mode smoke test on this machine
npm run benchmark        # Benchmark A + B from the terminal
```

The integration suite boots a real tracker and four peer processes, kills a seeder mid-swarm,
verifies byte-shifted delta sync, and forces the WebSocket relay by adding latency above the direct
timeout. See `CHECKLIST.md` for the feature-by-feature matrix and `TEST-REPORT.md` for measured results.

---

## 12. Troubleshooting

| Symptom | Cause / fix |
| :--- | :--- |
| `Dashboard bundle not built` | Run `npm run build:dashboard` (or `0_Build-Dashboard.bat`) |
| `EADDRINUSE :4000` | A tracker is already running — close that window |
| Peer cannot find the tracker | mDNS blocked: pass `--tracker <host-ip>` to the peer launcher |
| Peer registers but jobs fail | The peer's relay socket is not connected yet; wait 2 s and retry |
| Health rings stay red | Low battery reading (`< 25 %`), or `Disconnect node` still active |
| Dashboard shows the room gate | Open the `?pin=` URL the tracker printed, or create/join a room there |
| `No room 123456 is hosted on this server` | The code belongs to a different tracker — enter the host's address in the join form |
| `--announce` needed | Windows Firewall blocks inbound to the LAN IP: announce `127.0.0.1` for two peers on one PC |
| Delta savings low | The dataset is small — reuse ratio grows with file size (32 MB ⇒ ~96–98 %) |
| Windows Defender warning | Not applicable: no packer, no unsigned binary, only plain `.js` + signed `node.exe` |

---

## 13. Non-goals / notes

* No internet-wide DHT and no automatic NAT traversal: friends outside the LAN need a tunnel or a
  port-forward for the tracker, after which chunks work direct or through the encrypted relay.
* No SQLite: state is JSON with an atomic write queue so a portable `node.exe` is enough.
* The default virtual dataset is 32 MB for a fast demo; use `--dataset-mb 250` for the blueprint's
  250 MB viva dataset.
