# Scalability — the current envelope, the bottlenecks, and the fix order

## 1. What one tracker actually is

```
browser ──HTTP/WS──> tracker (1 Node process, port 4000)
                       ├─ room state in memory (JSON file, debounced 400 ms)
                       ├─ socket.io relay for NAT/tunnel peers
                       └─ chunk relay (every relayed byte crosses this event loop)
peer ──direct HTTP──> peer (chunk server, port 5001-5099)
```

There is no cluster, no database, no second tracker. That is a *feature* for a lab, and
it is the ceiling for growth.

## 2. Measured envelope (this machine, 32 MB dataset, 5 virtual peers)

* 4 concurrent chunk workers per receiver → ~8-16 MB/s on loopback, direct TCP.
* Relay path: one chunk at a time over one socket, limited by the tracker's event loop.
* 2 s peer-list broadcast per room; 5 s RTT probe per peer; 2 s heartbeat per peer.
* 30 s of state rewrite debounce; state file grows with files + chunk arrays.

## 3. Where it breaks first (in order)

| # | Bottleneck | Symptom at scale | Threshold (estimate) |
| :-: | :--- | :--- | :--- |
| 1 | **Full peer broadcast every 2 s** to every socket, including each peer's whole bitfield | CPU + bandwidth grow O(peers × files) per room | ~25-30 peers per room with many files |
| 2 | **Serial RTT probe** (`await` inside the peer loop) | probe round takes longer than 5 s, stale `rttMs`, flapping health | ~20 peers/room, or slow peers |
| 3 | **No global concurrency cap** — every job adds 4 workers | a receiver with 5 queued jobs runs 20 fetches: thrash, timeouts, disk contention | 3+ concurrent jobs per peer |
| 4 | **Relay throughput** — all bytes through the tracker's single socket | tunnel mode: tens of MB/s ceiling, event-loop lag | ~20-40 MB/s aggregate |
| 5 | **Manifest in memory + 32 MB JSON limit** | 4 GB file ≈ 16k chunks ≈ 1.5 MB manifest; many large files bloat `/api/state` | 10+ files of several GB |
| 6 | **No resume after a tracker restart** | chunks on disk are fine, but the job plan is gone; the receiver must be re-sent | any restart during a transfer |
| 7 | **State file rewrite** | 400 ms debounce rewrites the whole room JSON; with thousands of chunks it becomes the CPU cost | 5k+ chunk rows |
| 8 | **Version history never pruned** | old manifests accumulate forever per room | long-lived rooms |
| 9 | **Fairness is a score, not a scheduler** | a popular file is served by whoever has capacity; no admission control | 10+ simultaneous receivers of one file |

## 4. Standards to hold (write these on the wall)

| Metric | Target | How to check |
| :--- | :--- | :--- |
| Job start latency (click → first chunk) | < 2 s | dashboard, job `startedAt` vs first packet |
| Chunk RTT on a wired LAN | p95 < 100 ms | `rttMs` in the peer table |
| Reuse after a small edit | ≥ 95 % bytes | version panel `same` |
| Event-loop lag on the tracker | < 50 ms | `perf_hooks.monitorEventLoopDelay` (add) |
| Tracker CPU at 30 peers / 1 job | < 50 % of one core | Task Manager |
| State save | < 100 ms | log timing around `store.save()` |
| Relay throughput | ≥ 20 MB/s per tracker | job `via.relay` + duration |

## 5. Fix order (cheapest first)

1. **Delta broadcast.** Send only changed peers (`peer:patch`) plus a 10 s full snapshot.
   Cuts the biggest per-room cost; ~1 day.
2. **Parallel RTT probes.** Concurrency 8, cache 10 s, stop probing killed/offline peers.
   ~half a day.
3. **Per-peer outbound queue** with a job cap (default 2) and S-score weighted fair
   queueing. Keeps one popular download from starving the rest; ~1-2 days.
4. **Chunk request batching.** One HTTP request for up to N missing hashes (multipart
   response) removes per-request overhead and TLS handshakes later; ~2 days.
5. **Resumable jobs.** Persist `{fileId, leecher, missing[]}`; on restart, recompute the
   missing set from the bitfield and continue. Chunks already make this cheap; ~1 day.
6. **Manifest side-storage.** Keep `chunks[]` in a per-file JSON next to the state file;
   `/api/state` returns summaries only, `/api/manifest/:id` returns the full thing
   (already an endpoint). Enables multi-GB files without bloating every poll; ~2 days.
7. **State as append-only logs** (one file per room, periodic compaction) instead of
   rewriting the whole tree; ~2 days. Keeps the zero-native-dependency rule.
8. **Relay sharding / second relay** for tunnel-heavy rooms; ~3 days.
9. **UDP/QUIC chunk transport on the LAN** — the real throughput step; a project, not a
   patch.

Not worth doing for this product: distributed hash tables, multi-region trackers,
consistent hashing across trackers. The users are in one room on one network.

## 6. How to load-test what you have

```bash
npm run virtual-lab                 # 1 tracker + 5 peers, dashboard opens
# add peers from the dashboard: Virtual PCs → + Add virtual PC (up to P2P_MAX_VIRTUAL)
npm run benchmark                   # byte-shift + battery + chaos audit
```

Then run 3 jobs to the same receiver simultaneously and watch: event-loop lag, `rttMs`
staleness, and whether the 4×jobs workers thrash. That reproduces bottleneck 3 in a
minute.

## 7. Multi-user answer in one paragraph

For "multiple users, fast, no problems" the order is: stop broadcasting the world every
2 s, cap and fairly queue work per peer, batch chunk requests, and make transfers
resumable. Those four keep a 30-peer room comfortable on one laptop tracker. Beyond that
you need a second relay process for tunnel traffic, then a different transport (QUIC) —
and at that point the product is no longer a LAN tool, so decide that deliberately.
