# Share files with a friend — complete guide

Send your friend this file. It covers installing the app, joining your room, sending files in both
directions, and what to do when something does not work.

**What this is:** a small peer-to-peer file transfer program. One person runs the *host* (a room),
every participant runs a *peer*, and files move directly between computers — or through the host's
relay when a direct connection is impossible. Nothing is uploaded to a cloud account.

---

## 1. What you need

| Who | Needs |
| :--- | :--- |
| **Host** (you) | The project folder, Node.js 18+ (or `runtime\node.exe`), a PC that stays switched on and awake |
| **Friend** | The project folder (copy it, or a zip), Node.js 18+, the **room code**, and your **address** |
| Both | Same Wi-Fi/Ethernet for the fast path, or a tunnel if you are on different networks |

Disk: the project is ~13 MB including `node_modules`, or ~2 MB without it (then run `npm install`).
The dashboard is already built (`dashboard/dist`, 213 KB) — nobody has to build anything.

---

## 2. Message to send your friend

Copy this and fill in the values:

```
Hey, let's use this P2P file transfer thing.

Folder: <USB stick / zip link / shared drive link>

Different networks: https://xxxx.trycloudflare.com/?pin=849210
Same Wi-Fi:         http://192.168.1.38:4000/?pin=849210

1. Unzip the folder.
2. Double-click 5_Join-Room.bat and paste the link above. Done.
   (no code to type - it is inside the link)
3. Drag a file onto the page that opens to send it. Anything you receive
   lands in P2P-Me\downloads.
```

Same-LAN alternative with separate values: `2_Start-Peer-Node.bat`, then type the room code and
the host address it asks for.

---

## 3. Install — two ways

### A. Windows, zero install (recommended for a lab)

1. Copy the whole project folder (USB stick is fine).
2. Download Node.js once (`node-v22.x-win-x64.zip`), take `node.exe` out of it and put it in a folder
   named `runtime` inside the project: `runtime\node.exe`.
3. Done. The `.bat` launchers automatically prefer `runtime\node.exe` over the system Node.

No installer, no admin rights, nothing written outside the folder.

### B. With Node.js installed

1. Install Node.js 18 or newer (`node -v` should answer).
2. In the project folder: `npm install` (once, needs internet).
3. Double-click the `.bat` launchers, or use the commands in §5.

Check it works: `npm test` should print `pass 100`.

---

## 4. Host: start the room

1. Double-click **`1_Start-Tracker-Host.bat`**.
2. If Windows asks *"Allow Node.js to communicate on these networks"*, tick **Private networks**.
3. The window prints:

   ```
   Room PIN   : 849-210
   Dashboard  : http://192.168.1.38:4000/?pin=849210
   ```

4. Open that dashboard link. You are in the room.
5. Keep this window open for the whole session — closing it ends the room.

Tip: the **Rooms** tab has a *Copy invite link* button, with both the local and the LAN address.

---

## 5. Friend: join the room

### One click (internet, different networks)

Double-click **`5_Join-Room.bat`** and paste the invite link your friend sent:

```
https://quiet-river-1234.trycloudflare.com/?pin=849210
```

The launcher checks the link, takes the room code out of it, starts this PC's peer node in the
background and opens the room page in your browser. Nothing else to type. It needs Node.js once
(or `runtime\node.exe` in the folder); if Node is missing it opens the download page instead of
failing. Received files land in `P2P-Me\downloads`. Closing its window leaves the room.

### Manual (same Wi-Fi, or when you want to see the node log)

Double-click **`2_Start-Peer-Node.bat`**:

```
6-digit Room PIN  -> 849210
Tracker IP or URL -> 192.168.1.38        (blank = auto-discover on the same LAN)
```

You should see:

```
PEER READY | peer-xxxx | 0.0.0.0:5001 | physical mode | announcing 192.168.1.38
Sandbox    | ...\workspace\peer-5001
```

Then open the dashboard: `http://192.168.1.38:4000/?pin=849210`.
The **Network** tab should list both peers.

Equivalent command line:

```bash
node peer/daemon.js --mode physical --pin 849210 --tracker 192.168.1.38:4000
```

### Different networks (internet) — one click

On the host, double-click **`4_Start-Internet-Tunnel.bat`**. It does the whole setup:

1. starts the tracker if it is not already running (an existing room is reused);
2. joins the room from this PC as a peer named `<you> (this PC)` (sandbox `workspace\host-peer`) —
   without a peer of your own there is nothing to send a file *from*;
3. downloads `cloudflared` once into `tools\` (~55 MB, outbound only, no admin rights, no router changes);
4. opens a public HTTPS tunnel and waits until it really answers `/health`, and until your peer
   really shows up in the room;
5. prints **one link** that already contains the room code, copies it to your clipboard and opens
the room in your browser;
6. saves the paste-ready message to `workspace\tunnel\invite.txt`.

```
================================================================
  READY - SEND THIS ONE LINK TO YOUR FRIEND
================================================================

  https://quiet-river-1234.trycloudflare.com/?pin=849210

  Room code : 849-210  (already inside the link)
```

If the room was started by `1_Start-Tracker-Host.bat` instead, the script asks for the 6-digit code
once — it cannot read another window; on the normal double-click path it reads the code it printed
and never asks.

Your friend double-clicks `5_Join-Room.bat` and pastes that one link — no code, no command.
That is all: a public address means *different network*, so the peer registers as **relay-only** by
itself — it never wastes 1.5 s per chunk on a direct socket that NAT cannot accept. Ctrl+C in the
tunnel window closes the tunnel (and stops the tracker, if that script started it).

The public URL is new on every run — after a restart, send the new one. Manual equivalent:

```bash
cloudflared tunnel --url http://127.0.0.1:4000     # or: ngrok http 4000
node peer/daemon.js --mode physical --pin 849210 --tracker https://random-name.trycloudflare.com
```

Override the automatic choice with `--relay-only` (always relay) or `--allow-direct` (keep trying
direct sockets — useful if the public address really is port-forwarded to the peer).

---

## 6. Sending a file — both directions

**Whoever has the file (drag & drop):**

1. On the dashboard open **Transfers**. In the *Drag & drop a file anywhere* bar pick the peer that
   keeps the file — pick **your own PC**. The host launcher joins the room for you and names it
   `… (this PC)`; your friend's PC is the plain name.
2. Drag the file anywhere onto the page. A progress bar runs, then the file appears under
   *Files in this room*.
3. In that file card choose the other person under **Send to peer…** (or **Send to all leechers**).
   Only the chunks they lack travel; the transfer card shows chunks, speed and the lane that carried them.
4. The finished file arrives SHA-256 verified in the other side's downloads folder:
   host `workspace\host-peer\downloads\`, friend `P2P-Me\downloads\`.

Dropping onto the *wrong* peer still works — the file is stored there — but that peer then already
holds every chunk, so it disappears from the *Send to peer…* list. Pick your own PC when dropping.

**From a shared library instead:** put the file in your peer's `library\` folder, open **Simulator**,
click the file name under *Share a library file…*, then send it from **Transfers** the same way.

Sending back is the same thing in reverse — the room is bidirectional, no re-join needed.

### Drag & drop (fastest way to send)

At the top of the **Transfers** tab there is a small row: **“Drop files → ”** and a peer selector.

1. Pick the peer that should receive the file (the choice is remembered in the browser).
2. Drag files from Explorer/Finder straight onto the page. A blue overlay says *Drop to upload & share*.
3. A progress bar appears bottom-right for each file; when it says **shared**, the file is already in
   that peer's `library\` folder **and** announced to the room, so anyone can pull it from the file list.

The upload goes browser → host → peer:

* **Same LAN / Ethernet:** streamed to the peer over plain HTTP.
* **Friend behind NAT (different network):** streamed through the relay socket in 512 KB slices,
  because the host cannot dial the friend directly. The dashboard toast tells you **“via relay”**.

> The browser alone cannot read files from disk. It is the control panel; the peer node does the
> actual transfer. That is why the library folder exists.

---

## 7. What to expect (speed)

Measured on this machine (16 MB file, one hop):

| Path | Measured | Typical for |
| :--- | :--- | :--- |
| Direct, two peers on one PC (loopback) | **14.1 MB/s** (23/23 smoke checks) | sanity checks |
| Relay-only, two peers on one PC | **14.2 MB/s** (23/23 smoke checks) | the relay is not the bottleneck locally |
| Direct over 1 Gbps Ethernet | — | roughly 40–90 MB/s, CPU-bound by chunking + AES |
| Direct over Wi-Fi 5/6 | — | roughly 8–25 MB/s, depends on signal |
| Relay over the internet | **0.55 MB/s** through a quick tunnel, relay-only from the first byte | **your upload speed**: 10 Mbps ≈ 1.1 MB/s, 50 Mbps ≈ 5.9 MB/s, 100 Mbps ≈ 11 MB/s |

So: same LAN = direct and fast. Different networks = relay, and the host's upload is the ceiling.
Only bytes the receiver is missing are sent, so a re-sent or slightly changed file typically costs
under 5 % of its size.

---

## 8. Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| *No room 849210 is hosted on this server* | You are on the wrong address — enter the host's address in the join form |
| Friend's peer never appears | Wrong room code; or the host's firewall blocks port 4000 — allow Node on **Private** networks |
| Peer starts but jobs fail instantly | Wait 2 s: the relay socket must connect before a transfer can start |
| Everyone is offline after a minute | The host laptop slept / the tracker window was closed |
| `Send to peer…` is greyed out | Every online peer already holds that file, or nobody is online |
| Chunks all show `relay` | Normal across NAT/internet; direct sockets are impossible there |
| Very slow over the internet | Host upload limit + tunnel overhead; the peer is already relay-only, so check the host's upload speed |
| `4_Start-Internet-Tunnel.bat` stalls at *Downloading cloudflared* | No internet / GitHub blocked: download `cloudflared-windows-amd64.exe` yourself and save it as `tools\cloudflared.exe`, then run the script again |
| Tunnel window prints *does not answer yet* | The tunnel could not reach the tracker: close old tracker windows so port 4000 is free, then retry |
| "File not found in library" | The file is not in *that peer's* `library/` folder (each peer has its own) |
| Tunnel URL stopped working | Quick tunnels change on every restart — send the new URL |
| Two peers on one PC both fail | Windows Firewall blocks the LAN IP even locally: add `--announce 127.0.0.1` and different `--port` / `--sandbox` |

---

## 9. Ground rules

* The **room code is the password**. Anyone with the code and a reachable address can join, so do not
  post it publicly.
* Each room has its own encryption keys (derived from the code + a random per-room salt), so peers in
  another room cannot decrypt or announce anything in yours.
* Chunks are AES-256-GCM; manifests are HMAC-SHA256; every assembled file is SHA-256 verified.
* A relayed chunk is ciphertext the host cannot read — but the host does carry the bytes, so use your
  own judgement about what you send across the internet.
* One host can hold up to 32 rooms; an empty room is cleaned up after 6 hours.

---

## 10. Limits of the browser-only guest

A friend who only opens the link (without running a peer) can **watch**: see peers, files, transfer
progress and the swarm map. They cannot send or receive files, because nothing on their machine is
storing or serving chunks. For two-way sharing, run one peer each.

---

## 11. Where do received files go?

| What | Where |
| :--- | :--- |
| Received / downloaded file | `<sandbox>\downloads\<original name>` — the peer prints its sandbox path as `Sandbox` at startup (default `workspace\peer-<port>`) |
| File you dropped in the browser | `<target peer>\library\<name>`, then announced to the room |
| File you put there yourself | `<your peer>\library\<name>`, then share it in the browser |
| Chunks on disk | `<sandbox>\chunks\<sha256>.chk` (content-addressed, reused across files) |
| Manifests | `<sandbox>\manifests.json` |

The dashboard never stores your file. The tracker writes its state to `virtual-lab/tracker/state.json`
in the lab, or `workspace/tracker/state.json` in physical mode.

---

## 12. Same file twice, and “new versions” (FastCDC delta)

There is no git-style history. Every file is split by **FastCDC** (content-defined chunks, 256 KB – 1 MB – 4 MB),
and each chunk is stored under the SHA-256 of its bytes. Two consequences:

* **Identical bytes → nothing is sent.** The receiver already holds every chunk hash, so the job finishes at once.
* **Edited copy → only the changed chunks are sent.** The rolling hash re-synchronises after an insertion,
  so a prepended byte shifts the chunk boundaries back into alignment instead of invalidating the whole file.

Measured on this machine (32 MB dataset, 28 chunks, 200-byte prepend):

| Case | Chunks sent | Saved |
| :--- | --: | --: |
| First send (receiver has nothing) | 28 / 28 | 0 % |
| Byte-shifted new version (v1 → v2) | **1 / 28** | **95.45 %** |
| Same file sent again | **0 / 28** | **100 %** |

How to reproduce it yourself:

```bash
# 1. start the lab: peers 1-2 already hold Dataset_v1, peer 3 holds a 200-byte-shifted v2
node scripts/virtual-swarm.js --nodes 5 --dataset-mb 32 --pin 849210 --no-open

# 2. ask peer-02 (has v1) to download v2 from peer-03
curl -s -H "x-room-pin: 849210" -H "content-type: application/json" \
     -X POST http://127.0.0.1:4000/api/jobs \
     -d '{"fileId":"<Dataset_v2 fileId>","leecherIds":["peer-02"]}'

# 3. read the result
curl -s -H "x-room-pin: 849210" http://127.0.0.1:4000/api/state | grep -o '"savingsPercent":[0-9.]*'
```

`GET /api/state` (or the dashboard transfer card) shows `dedupBytes`, `savingsPercent` and
`via: {direct, relay}` per job, so you can see exactly how much was reused and which transport carried
what. Running the same job a second time reports `savingsPercent: 100` and `via: {direct: 0, relay: 0}`.

Your own files behave the same way: drop `report-v1.docx` and then `report-v2.docx` onto the same peer
— the second upload stores only the chunks that changed on disk (the upload itself still travels,
because the browser has to send the bytes it has; the saving applies to every later transfer to other peers).

---

## 13. Internet proof — measured, not assumed

This was tested on 2026-12-01 with a real public tunnel (`cloudflared 2026.11.2`, quick tunnel
`https://<random>.trycloudflare.com`), a peer started as the remote friend, and a transfer between it
and a local peer:

| Check | Result |
| :--- | :--- |
| Friend peer registers through the public HTTPS URL | ✅ `Registered with tracker (Room PIN accepted)` |
| Relay socket through the tunnel | ✅ connected, heartbeat stays online |
| 4 MB file, friend → local peer | ✅ 5/5 chunks, **direct 0 / relay 5**, SHA-256 OK |
| 1.5 MB browser drop onto the remote friend | ✅ `via: "relay"`, file landed in `relay-demo\library` |
| 1.5 MB browser drop onto a LAN peer | ✅ `via: "http"`, file landed in `peer-01\library` |

Throughput was about **0.35 MB/s** with a per-chunk 1.5 s direct probe first (5 chunks × 1.5 s of the
11.8 s total). Start the remote peer with `--relay-only` to skip those probes — that is the mode the
guide recommends for a friend behind NAT.

Re-run the proof in three commands:

```bash
npm test                          # 100/100 checks
npm run physical-smoke            # 23/23, direct TCP path
npm run physical-smoke:relay      # 23/23, 100 % of chunks over the relay
```
