# Testing in a college lab (Ethernet switch or same Wi-Fi, no internet)

Everything below runs on the local network only. No internet, no cloudflared,
no account. The tracker on one PC **is** the room; every other PC talks to it
directly, so transfers are direct LAN (`relay: false` in the Network tab).

## 1. Prepare the folder once (on a PC that has internet + Node.js)

1. Double-click `tools\Make-Offline-Runtime.bat` — it copies `node.exe` into
   `runtime\`, so the lab PCs need **nothing installed**.
2. Copy the whole folder (or its zip) onto a USB stick.

## 2. On the host PC (the one plugged into the switch / on the Wi-Fi)

1. Unzip the folder somewhere writable (e.g. `Desktop\p2p`).
2. Double-click **`6_Start-LAN-Room.bat`**.
3. Approve the one Windows prompt (UAC) if it appears — that opens TCP
   `4000` and `5001-5099` in Windows Firewall. Without it other PCs cannot
   connect; the script prints the exact command to run manually instead.
4. Wait for the banner **`READY - SHARE THIS ONE LINK WITH THE OTHER PCs`**
   and note the link, e.g. `http://192.168.1.39:4000/?pin=111222`.
   The link is also on the clipboard and in `workspace\lan\invite.txt`.
5. Keep that window open for the whole session. `Ctrl+C` ends the room.

If the PC has both an Ethernet cable and Wi-Fi and the wrong address was
picked, re-run with the right one:

```
6_Start-LAN-Room.bat -Address 192.168.1.39
```

The script lists every address it found, with `>>>` on the one it chose.

## 3. On every other PC (PC #2, #3, #4 …)

1. Unzip the same folder.
2. Double-click **`5_Join-Room.bat`**.
3. Paste the host's link. Done — the window prints `YOU ARE IN THE ROOM`.

Shortcut when setting up several PCs at once: pass the link on the command line
so nobody has to paste anything:

```
5_Join-Room.bat "http://192.168.1.39:4000/?pin=111222"
```

Each PC picks its own peer name (Windows user name, `-2` appended if it is
already taken) and its own download folder.

## 4. Move a file between the PCs

1. On the **host**, in the dashboard: pick this PC in the drop-down, then drag a
   file onto the page (or use the file picker). The toast says
   `… uploaded to <this PC> via direct LAN and shared.`
2. **Files** panel → the file card → `Send to peer…` → pick the PC, or
   `Send to all leechers` to send it to everyone at once.
3. **Transfers** panel shows the progress; the Files card counts
   `N seeders / M holders`.

## 5. Where the files are

| What | Where |
| --- | --- |
| A file you dropped onto the host PC | `workspace\host-peer\library\` (it is the source copy) |
| A file the host PC received | `workspace\host-peer\downloads\` |
| A file a joining PC received | `P2P-Me\downloads\` (inside the unzipped folder on that PC) |
| Room state / logs | `workspace\lan\` (tracker + host peer logs), `workspace\join\` (joining peer logs) |
| Files listed in the room | Dashboard → **Files** panel (name, size, chunks, seeders/holders) |

A drop is an **upload**: the file lands in that peer's `library\` and is
announced to the room. Nothing is copied to anyone until a **download job** runs
(`Send to peer…`), which is what creates the file in a `downloads\` folder.

## 6. Testing with several peers on one laptop

No second PC needed for a rehearsal:

1. `6_Start-LAN-Room.bat` on the laptop (host peer on 5001).
2. `2_Start-Peer-Node.bat` — PIN from the banner, tracker `127.0.0.1:4000`.
   That peer gets the next free port (5002) and `workspace\peer-5002\downloads\`.
3. Repeat for more peers, then drop a file and use `Send to all leechers`.

## 7. If another PC cannot open the link

| Symptom | Fix |
| --- | --- |
| Link never opens on the other PC | Firewall on the host: run the `New-NetFirewallRule` command the script printed (admin PowerShell), or allow Node.js when Windows asks |
| Host is on Ethernet **and** Wi-Fi | Re-run the host script with `-Address <the IP of the network the other PCs are on>` |
| `169.254.x.x` address | DHCP did not answer; set a static IP on both PCs (e.g. `192.168.5.10` / `192.168.5.11`, mask `255.255.255.0`) |
| Pages open but transfers crawl | The chunk ports are blocked and traffic fell back to the tracker relay; allow TCP `5001-5099` on the host, then re-send |
| A peer shows `offline` | Its window was closed. Close the old row, re-run `5_Join-Room.bat`; the PC appears again (possibly as `NAME-2`) |
| Link shows an old room | Each host run prints a new link; send the current one |

Both networks work the same way: an Ethernet switch (with or without internet
upstream) and a normal Wi-Fi router. A college network that isolates clients
("AP isolation" / client separation) blocks PC-to-PC traffic — use a small
switch or a phone hotspot in that case.
