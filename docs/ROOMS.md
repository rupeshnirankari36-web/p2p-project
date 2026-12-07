# Rooms — creating, joining and sharing

A **room** is how this engine groups a transfer session. It is a 6-digit code hosted by one
tracker. Everything inside a room — its peers, files, jobs, packet feed and encryption keys — is
invisible to every other room on the same tracker.

```
tracker  (one process, one port)
├── room 849-210   ← peers, files, jobs, salt #1
├── room 201-261   ← peers, files, jobs, salt #2
└── room 733-331   ← peers, files, jobs, salt #3
```

---

## 1. Create a room (host)

### From the dashboard

1. Open the tracker URL (the launcher prints it), e.g. `http://192.168.1.38:4000/`.
2. With no room selected you land on the gate.
3. **Create a room with a random code** → you get, for example, `849-210`, and the URL becomes
   `http://192.168.1.38:4000/?pin=849210`.
4. Or type your own 6 digits under *Or pick your own 6-digit code* → **Use code**.

Creating a room only registers the code; it does not start another process or port.

### From a terminal

The tracker's `--pin` is a room. Starting the tracker with `--pin 849210` creates that room, and the
banner prints every address it is reachable on:

```bash
node tracker/server.js --mode physical --pin 849210
#  Room PIN  : 849-210
#  Dashboard : http://192.168.1.38:4000/?pin=849210
#  Local     : http://127.0.0.1:4000/?pin=849210
```

Extra rooms can then be created from the dashboard (**Rooms → Create another room**) or with the API:

```bash
curl -X POST http://127.0.0.1:4000/api/rooms \
     -H 'content-type: application/json' -d '{}'
# {"ok":true,"pin":"201261","formatted":"201-261","join":{"local":"...","lan":["..."]}, ...}
```

A tracker hosts up to **32 rooms**. A room with no peers is pruned after 6 hours; the room created
with `--pin` is permanent.

---

## 2. Join a room (guest)

### Same Ethernet / Wi-Fi

Give the guest one of these:

* the code (`849-210`), or
* the LAN link from **Rooms → invite links**, e.g. `http://192.168.1.38:4000/?pin=849210`.

They open it, and their browser joins the room immediately. To *send or receive* files they also run
a peer node on their machine (see §3) — the browser is the control panel, the peer moves the bytes.

If the guest only wants to browse the room, the link is enough: they see peers, files and progress
but cannot seed or receive (no local storage).

### Another network (internet)

The room lives on **your** tracker, so the guest must be able to reach it:

1. Expose port 4000. Any of these works:
   * a tunnel: `cloudflared tunnel --url http://127.0.0.1:4000` or `ngrok http 4000`;
   * a router port-forward to your LAN IP;
   * a mesh VPN such as Tailscale (share the `100.x.y.z` address).
2. Send the guest `address + code`, e.g. `https://random-name.trycloudflare.com` + `849-210`.
3. On the gate they enter the code and put that address in **Host address**.

Direct sockets usually fail across NAT, so chunks travel through the tracker's **relay**. Give the
guest's peer `--relay-only` so it never wastes 1.5 s per chunk on a direct attempt that cannot work:

```bash
node peer/daemon.js --mode physical --pin 849210 \
     --tracker https://random-name.trycloudflare.com --relay-only
```

The peer shows a `relay` pill in the dashboard. Control (share / seed / reset) reaches relay-only
peers over the relay socket instead of HTTP, so a remote guest can **send** files as well as receive
them. The relay forwards AES-256-GCM ciphertext; the tracker can neither read nor modify a chunk.

Full friend-facing walkthrough (install, invite message, speeds, troubleshooting):
[docs/SHARE-WITH-FRIENDS.md](SHARE-WITH-FRIENDS.md).

### Two peers on one computer (demo)

```bash
node tracker/server.js --mode physical --port 4000 --pin 849210
node peer/daemon.js --mode physical --pin 849210 --tracker 127.0.0.1:4000 \
     --id a --name "Peer A" --port 5101 --sandbox ./demo/a --announce 127.0.0.1
node peer/daemon.js --mode physical --pin 849210 --tracker 127.0.0.1:4000 \
     --id b --name "Peer B" --port 5102 --sandbox ./demo/b --announce 127.0.0.1
```

`--announce` is what the tracker (and other peers) will dial. Windows Firewall blocks inbound to the
Wi-Fi address even from the same host, so loopback is the reliable choice on one machine.

---

## 3. Peers: how a participant actually sends bytes

| Command | What it does |
| :--- | :--- |
| `node peer/daemon.js --mode physical --pin <code>` | Joins the room, discovers the tracker (mDNS → `/24` probe), serves chunks |
| `--tracker <ip[:port]>` | Skips discovery (needed across the internet) |
| `--id`, `--name` | Identity shown in the dashboard |
| `--port` | Chunk-server port (5001…5099 by default) |
| `--sandbox <dir>` | Where `library/`, `chunks/`, `downloads/` live |
| `--announce <ip>` | Address to advertise instead of the auto-selected NIC |
| `--relay-only` | Peer is behind NAT/tunnel: skip direct chunk requests and use the tracker relay from the start (shown as a `relay` pill in the UI) |
| `--mode virtual` | Loopback simulation mode (used by the Virtual Lab) |

Vitals (CPU, RAM, battery, RTT) are reported to the room, so the S-Score can rank seeders.

---

## 4. Sharing a file

1. Put the file into a peer's library: `workspace/peer-5001/library/` (or the sandbox you chose).
   The Virtual Lab can generate one for you: **Transfers → Seed demo dataset…**
2. In **Simulator**, the peer card lists its library — click a file to **share** it. Equivalent API:

   ```bash
   curl -X POST http://127.0.0.1:4000/api/control/node/<peerId> \
        -H 'content-type: application/json' -H 'x-room-pin: 849210' \
        -d '{"action":"share","file":"report.pdf"}'
   ```

3. The peer chunks the file with FastCDC (256 KB / 1 MB / 4 MB), signs the manifest with
   HMAC-SHA256 and announces it to the room. It appears in **Transfers → Files in this room**.
4. Pick a receiver (`Send to peer…`) or **Send to all leechers**. Only missing chunks move: for a
   byte-shifted copy that is usually **under 5 %** of the file.

---

## 5. What the interface shows

| Element | Meaning |
| :--- | :--- |
| Progress bar + `12/28 chunks` | Chunks delivered / total for this job |
| `SPEED`, `ETA`, `DURATION` | Live throughput, remaining time, elapsed time |
| `DEDUP SAVED` | Bytes never requested because the receiver already had those chunks |
| `PATH direct / relay` | Which transport carried the chunks |
| Chunk map | The file exploded into its FastCDC chunks; green = delivered, cyan = in flight |
| Transfer lane | Seeders on the left with chunk counts, receiver on the right, dedup and transport in the middle |
| Chunk feed | Individual chunk deliveries (size, index, direct/relay) for the last 12 seconds |
| `SHA-256 verified` | The assembled file matched the manifest hash |

---

## 6. Security model in one paragraph

The room code is the password *and* the room id. From it the tracker derives a swarm salt; every
peer receives that salt and both sides derive the same PBKDF2-SHA256 key material. Peer tokens and
control tokens are HMACs over the peer id with the room's key, compared in constant time. Manifests
are HMAC signed, every chunk is AES-256-GCM with a fresh IV, and every path is jailed with
`path.resolve` + `path.relative`. Because keys are per room, a peer from another room can neither
decrypt a chunk nor forge a manifest — that isolation is covered by
`tests/integration/rooms.test.js`.

---

## 7. Troubleshooting

| Symptom | Cause / fix |
| :--- | :--- |
| Gate says *No room 123456 is hosted on this server* | The code exists on a different tracker — enter the host's address |
| Gate keeps appearing after reload | The room was pruned (empty for 6 h) — create it again |
| Peer registers, jobs fail instantly | The peer's Socket.io relay is not connected yet — wait ~2 s |
| `--announce` needed | Firewall blocks the LAN IP; use `127.0.0.1` for two peers on one PC |
| Chunks all show `relay` over the internet | Direct sockets are blocked (normal behind NAT); the relay path is the designed fallback |
| Browser cannot send files | Browsers cannot read arbitrary local paths — a peer node does the actual transfer |
