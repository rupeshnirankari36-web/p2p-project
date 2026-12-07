# Roadmap — who this is for, what is missing, what to build next

## 1. Who we are building for

| Persona | Situation | What they need |
| :--- | :--- | :--- |
| **Student / project team** (primary) | Campus LAN, 3-8 laptops, one shared document edited by several people | send the new revision without re-sending 200 MB; see what changed; know the file arrived intact |
| **Lab / viva demo** (existing) | One laptop must demonstrate a swarm | virtual PCs, benchmarks, chaos audit — already built |
| **Small studio / office** (secondary) | 5-30 machines, mixed Wi-Fi and wired, some behind a router | approvals, quotas, audit, relay for the people who cannot accept inbound |
| **Air-gapped / field kit** | USB stick, no Internet, no admin rights | portable runtime, LAN discovery, no installer — already built |

Explicit non-goals: public file sharing, cloud sync, accounts across organisations, media
streaming.

## 2. What each persona actually does (jobs to be done)

1. "Send this exact folder/file to those three people, now."
2. "Someone edited the deck — send only the difference and tell me what changed."
3. "I renamed the file; keep it as the same document's next version."
4. "Do not let anyone push bytes onto my laptop without my say-so."
5. "Prove the file I received is the file that was sent."
6. "Tell me how long it will take and how much bandwidth it will use."
7. "Let me pick it up later, without keeping my laptop on."
8. "One person cannot join directly — route them through the host."

## 3. Feature list, prioritised

### M1 — Trust (do first; S1/S2 from `SECURITY.md`)
| Feature | Why | Effort |
| :--- | :--- | :--- |
| TLS/WSS on tracker and peers, fingerprint in the join link | today a sniffer on the switch reads the room code | 2-3 d |
| Per-peer Ed25519 identity, signed manifests | "who sent this" becomes provable between members | 2-3 d |
| Short-lived chunk capability per approval | stop broad chunk-fetch authorisation | 1 d |
| Membership list: remove a peer, rotate the room key | the current code cannot be revoked | 1-2 d |
| Durable audit log + export | the audit trail must survive a restart | 0.5 d |

### M2 — Scale (see `SCALABILITY.md`)
| Feature | Why | Effort |
| :--- | :--- | :--- |
| Delta peer broadcasts | biggest per-room cost today | 1 d |
| Per-peer job queue + fair scheduling | 3 downloads at once thrash a receiver | 1-2 d |
| Chunk request batching | removes per-chunk HTTP overhead | 2 d |
| Resumable jobs after restart | chunks are already on disk; the plan is not | 1 d |
| Manifest side-storage | multi-GB files without bloating `/api/state` | 2 d |
| Quotas + free-space check | a member cannot fill another's disk | 0.5 d |

### M3 — Everyday usability (what makes people keep it installed)
| Feature | Why | Effort |
| :--- | :--- | :--- |
| Send a folder / multi-select (one manifest per file, one job group) | "send this folder" is the real request | 2 d |
| QR code + one-click invite for the room | typing a code + IP is friction | 0.5 d |
| Pause / resume / retry a job from the UI | networks drop; people expect this | 1 d |
| Per-peer bandwidth cap and a "low priority" toggle | shared Wi-Fi | 1 d |
| Receiver notifications (desktop/browser) when a request waits | consent is useless if nobody notices | 1 d |
| Expiring share links (file disappears from the room after N hours) | one-off hand-offs | 2 d |
| Pick-up-later: a peer that stayed online serves the file | the swarm already does this; needs a UI story | 1 d |
| Virus/type policy + quarantine | see S7 | 1 d |
| Mobile web sender (browser → peer) | phones are where the files are | 2 d |

### Later / only if the product moves beyond a LAN
* QUIC transport for LAN throughput.
* Multiple relay processes / a real TURN-like fallback.
* Per-file ACLs (only Alice may download `payroll.xlsx`).
* Localisation, accessibility pass, installer.

## 4. What to build next, concretely

**Two-week slice:** TLS + Ed25519 identity (M1) → then delta broadcast + per-peer queue
(M2). That closes every High gap and removes the two bottlenecks users will hit first.
**Then:** folder send + QR invite + notifications — the three things that change "demo"
into "tool I use on Monday".

## 5. Definition of done for a feature here

1. Works through the real path (browser → tracker → peer), not just a unit call.
2. Has an integration test with a real process, plus a unit test for the edge cases.
3. Fails safely: no partial file under a real name, no silent success.
4. Shows its state in the dashboard, including the failure state.
5. Documented in `CHECKLIST.md` with a status (`✅` verified, `🟡` one-PC verified,
   `⚪` implemented but not exercised).
