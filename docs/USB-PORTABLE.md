# USB Portable Lab Kit (zero-install, zero-admin)

The blueprint calls for a USB pendrive layout that survives strict college lab PCs: unsigned
packers get quarantined, installers are blocked, and student accounts have no administrator rights.
This kit uses only the **officially signed** Node.js binary plus readable `.js` files, so Defender and
SmartScreen see a trusted runtime and plain scripts.

## Layout

```
P2P-Swarm-v4-Portable/
├── runtime/
│   └── node.exe                  # official signed Windows x64 Node.js (nodejs.org)
├── app/                          # this repository
│   ├── package.json
│   ├── config.json
│   ├── shared/ tracker/ peer/ scripts/ dashboard/ tests/
│   └── node_modules/             # pure-JS deps (express, socket.io, systeminformation, bonjour-service)
├── test-datasets/
│   ├── Dataset_v1.bin            # 250 MB sample (node app/scripts/make-datasets.js --size=250)
│   └── Dataset_v2.bin            # same bytes with 200 bytes prepended
├── 0_Build-Dashboard.bat         # once, on a machine with npm
├── 1_Start-Tracker-Host.bat      # lab PC #1 (prints IP + 6-digit Room PIN)
├── 2_Start-Peer-Node.bat         # lab PC #2, #3, #4 ...
└── 3_Start-Virtual-Lab.bat       # any single laptop: 1 tracker + 5 virtual peers
```

## Preparing the stick

1. Download the **Windows x64 LTS** Node.js zip from nodejs.org and copy `node.exe` from its root into
   `runtime/`. Do **not** repack it with `pkg`/UPX — that is what triggers
   `Trojan:Win32/Wacatac` false positives.
2. Copy this repository into `app/`.
3. On any machine with Node + npm: `cd app && npm install && npm run build:dashboard`.
   `app/dashboard/dist` is then a static bundle — the lab PCs never need npm.
4. Optionally pre-generate the 250 MB datasets:
   `cd app && node scripts/make-datasets.js --dir ../test-datasets --size 250`.
5. The launchers prefer `runtime\node.exe` and fall back to `node` on PATH.

## Why this passes lab security

* **No installer, no registry writes.** Everything lives inside this folder (or `app/workspace/`).
* **Unprivileged ports only.** 4000 tracker, 5001–5099 peers, 4100 supervisor, 3001 dev dashboard.
* **No inbound-port requirement.** If Windows Firewall blocks peer ports, chunks automatically ride the
  tracker's outbound WebSocket relay — no firewall prompt, no admin password.
* **No native modules.** No `.node` binaries, no `node-gyp`, no compilation on the lab PC.
* **Readable source.** A lab supervisor can open any `.js` file; nothing is packed or obfuscated.

## Presenting from the stick

1. PC #1: `1_Start-Tracker-Host.bat` → note the LAN IP and PIN.
2. PCs #2–#4: `2_Start-Peer-Node.bat` → enter PIN (leave IP blank to auto-discover, or type it if
   the switch blocks multicast).
3. On any PC (or the same laptop): open `http://<tracker-ip>:4000/?pin=<PIN>`.
4. If the lab network fails entirely: `3_Start-Virtual-Lab.bat` gives the full demo on one screen.
