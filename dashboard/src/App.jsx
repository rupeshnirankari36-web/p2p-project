import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import TopologyGraph from './TopologyGraph.jsx';

/**
 * App.jsx — transfer-first dashboard.
 *
 * Flow: pick a room (create / join) -> share a file from a peer -> send it to
 * another peer -> watch the chunks travel and the archive verify.
 */

const STORAGE_KEY = 'p2p-swarm-room';
const PIN_RE = /^\d{6}$/;

/* ------------------------------------------------------------------ utils */

const fmtBytes = (bytes) => {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(2)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
};

// Small files reuse small amounts: 512 B out of 40 KB is 1.25%, and 40 B out
// of 1 MB is 0.004% — never round those away to "0.0%".
const fmtPercent = (value) => {
  const n = Number(value) || 0;
  if (n <= 0) return '0%';
  if (n >= 10) return `${n.toFixed(1)}%`;
  if (n >= 1) return `${n.toFixed(2)}%`;
  if (n >= 0.01) return `${n.toFixed(3)}%`;
  return '<0.01%';
};

const fmtSpeed = (bps) => {
  const n = Number(bps) || 0;
  if (n <= 0) return '–';
  if (n < 1024) return `${n.toFixed(0)} B/s`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB/s`;
  return `${(n / 1048576).toFixed(1)} MB/s`;
};

const fmtDuration = (ms) => {
  const n = Number(ms) || 0;
  if (n <= 0) return '–';
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)} s`;
  const m = Math.floor(n / 60000);
  const s = Math.round((n % 60000) / 1000);
  return `${m}m ${s}s`;
};

const fmtClock = (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '–');
const fmtPin = (pin) => String(pin || '').replace(/(\d{3})(\d{3})/, '$1-$2');
const shortName = (name, max = 18) => (String(name || '').length > max ? `${String(name).slice(0, max - 1)}…` : String(name || ''));
const packetName = (peers, id) => {
  const peer = (peers || []).find((entry) => entry.id === id);
  return peer ? peer.name : id;
};
const cleanPin = (value) => String(value || '').replace(/\D/g, '').slice(0, 6);

function readInitialPin() {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('pin');
    if (fromUrl && PIN_RE.test(cleanPin(fromUrl))) return cleanPin(fromUrl);
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored && PIN_RE.test(cleanPin(stored))) return cleanPin(stored);
  } catch (err) {
    /* ignore */
  }
  return '';
}

function healthTone(peer) {
  const state = peer && peer.health && peer.health.state;
  if (state === 'green') return 'green';
  if (state === 'red') return 'red';
  return 'amber';
}

const FileGlyph = ({ size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
  </svg>
);

const ArrowGlyph = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <path d="M4 12h15" />
    <path d="M13 6l6 6-6 6" />
  </svg>
);

const BrandGlyph = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#54e0ff" strokeWidth="1.7" aria-hidden="true">
    <circle cx="6" cy="7" r="2.4" />
    <circle cx="18" cy="7" r="2.4" />
    <circle cx="12" cy="18" r="2.4" />
    <path d="M8.2 8.2 10.7 15.8M15.8 8.2 13.3 15.8M8.4 7h7.2" />
  </svg>
);

/* -------------------------------------------------------------- components */

function Toast({ notice, onClose }) {
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(onClose, 4200);
    return () => clearTimeout(timer);
  }, [notice, onClose]);
  if (!notice) return null;
  return (
    <div style={{ position: 'fixed', right: 18, bottom: 18, zIndex: 50, maxWidth: 380 }}>
      <div className={`notice ${notice.tone === 'err' ? 'err' : notice.tone === 'ok' ? 'ok' : ''}`}>{notice.text}</div>
    </div>
  );
}

function RoomGate({ onEnter, notice }) {
  const [joinCode, setJoinCode] = useState('');
  const [host, setHost] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [created, setCreated] = useState(null);

  const createRoom = async (custom) => {
    setBusy('create');
    setError('');
    try {
      const response = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(custom ? { pin: custom } : {}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      setCreated(data);
      onEnter(data.pin);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const joinRoom = async (event) => {
    event.preventDefault();
    const code = cleanPin(joinCode);
    if (!PIN_RE.test(code)) {
      setError('Enter the 6-digit room code (for example 849210).');
      return;
    }
    const target = host.trim();
    if (target) {
      const normalized = /^https?:\/\//i.test(target) ? target.replace(/\/$/, '') : `http://${target.replace(/\/$/, '')}`;
      window.location.href = `${normalized}/?pin=${code}`;
      return;
    }
    setBusy('join');
    setError('');
    try {
      const response = await fetch(`/api/rooms/${code}`, { headers: { 'x-room-pin': code } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.exists) {
        throw new Error(response.status === 404 ? `No room ${fmtPin(code)} is hosted on this server. Ask the host for their address.` : data.error || `HTTP ${response.status}`);
      }
      onEnter(code);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="gate">
      <div className="gate-inner">
        <div className="gate-hero">
          <div style={{ display: 'flex', justifyContent: 'center' }}>
            <div className="brand-mark" style={{ width: 52, height: 52 }}>
              <BrandGlyph />
            </div>
          </div>
          <h1>Send files straight to the people in your room.</h1>
          <p>
            Pick a 6-digit room code, share a file from one peer, and it streams to the others in
            de-duplicated encrypted chunks — over Ethernet, Wi-Fi or the internet.
          </p>
        </div>

        <div className="gate-grid">
          <section className="gate-card">
            <h2>Create a room</h2>
            <p>A room is just a 6-digit code hosted by this tracker. Anyone with the code can join.</p>
            <div className="gate-steps">
              <div className="gate-step"><span className="step-n">1</span><div><b>Create</b> the room and share the code.</div></div>
              <div className="gate-step"><span className="step-n">2</span><div><b>Friends join</b> from their browser, or run a peer node with the same code.</div></div>
              <div className="gate-step"><span className="step-n">3</span><div><b>Send</b> a file to one peer or to everyone at once.</div></div>
            </div>
            <button type="button" className="btn primary block" onClick={() => createRoom()} disabled={busy === 'create'}>
              {busy === 'create' ? 'Creating…' : 'Create room with a random code'}
            </button>
            <div className="divider" />
            <form
              className="field"
              onSubmit={(event) => {
                event.preventDefault();
                const custom = cleanPin(event.currentTarget.elements.custom.value);
                createRoom(PIN_RE.test(custom) ? custom : null);
              }}
            >
              <label>Or pick your own 6-digit code</label>
              <div className="row">
                <input className="input mono" name="custom" placeholder="e.g. 849210" inputMode="numeric" maxLength={6} />
                <button className="btn" type="submit" disabled={busy === 'create'}>Use code</button>
              </div>
            </form>
            {created && <div className="notice ok">Room {fmtPin(created.pin)} is live.</div>}
          </section>

          <section className="gate-card">
            <h2>Join a room</h2>
            <p>Enter the code the host gave you. On another network, add the host's address too.</p>
            <form className="gate-steps" onSubmit={joinRoom}>
              <div className="field">
                <label>Room code</label>
                <input
                  className="input code"
                  value={joinCode}
                  onChange={(event) => setJoinCode(cleanPin(event.target.value))}
                  placeholder="000000"
                  inputMode="numeric"
                  autoComplete="off"
                />
              </div>
              <div className="field">
                <label>Host address (optional)</label>
                <input
                  className="input mono"
                  value={host}
                  onChange={(event) => setHost(event.target.value)}
                  placeholder="192.168.1.38:4000 or https://my-tunnel.example"
                />
                <span className="tiny muted">Leave empty if the room is hosted on this same address.</span>
              </div>
              <button className="btn primary block" type="submit" disabled={busy === 'join'}>
                {busy === 'join' ? 'Checking…' : 'Join room'}
              </button>
            </form>
            {error && <div className="notice err">{error}</div>}
          </section>
        </div>

        {notice && <div className={`notice ${notice.tone === 'err' ? 'err' : ''}`}>{notice.text}</div>}

        <div className="panel">
          <div className="panel-head"><div className="panel-title">How the three paths work</div></div>
          <div className="panel-body">
            <div className="how">
              <div className="how-step">
                <span className="step-n">A</span>
                <div>
                  <h4>Same Ethernet / Wi-Fi</h4>
                  <p>Start the tracker on one PC (<code className="code-inline">1_Start-Tracker-Host.bat</code>), start a peer on each machine, and use the room code the tracker prints. Peers find the tracker over the LAN and chunks flow directly between the computers.</p>
                </div>
              </div>
              <div className="how-step">
                <span className="step-n">B</span>
                <div>
                  <h4>Friend on the internet</h4>
                  <p>Expose the tracker port (4000) with a tunnel or a router port-forward, send the address plus the room code, and the peers connect out to it. Chunks travel over the relay when a direct socket is blocked.</p>
                </div>
              </div>
              <div className="how-step">
                <span className="step-n">C</span>
                <div>
                  <h4>Several rooms at once</h4>
                  <p>One tracker hosts many rooms. Each code has its own peers, files and encryption salt, so two rooms never see each other's transfers.</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ChunkMap({ total, done, relay, finished }) {
  const count = Math.min(Math.max(total || 0, 1), 96);
  const filled = Math.round(((done || 0) / Math.max(total || 1, 1)) * count);
  const cells = Array.from({ length: count }, (_, index) => {
    const on = index < filled;
    const relayEdge = relay > 0 && on && index >= filled - Math.min(relay, filled);
    return <i key={index} className={`chunk ${on ? 'on' : ''} ${finished ? 'done' : ''} ${relayEdge ? 'relay' : ''}`} />;
  });
  return (
    <>
      <div className="chunk-grid">{cells}</div>
      <div className="chunk-legend">
        <span><i style={{ background: 'var(--green)' }} /> delivered</span>
        <span><i style={{ background: 'var(--cyan)' }} /> in flight</span>
        {relay > 0 && <span><i style={{ background: 'var(--violet)' }} /> relayed</span>}
        <span className="muted">{total || 0} FastCDC chunks · rarest-first order</span>
      </div>
    </>
  );
}

function RouteFlow({ job, peers }) {
  const servedBy = Object.entries((job && job.servedBy) || {}).sort((a, b) => b[1] - a[1]);
  const totalServed = servedBy.reduce((sum, [, n]) => sum + n, 0);
  const via = (job && job.via) || { direct: 0, relay: 0 };
  const nameOf = (id) => {
    const peer = (peers || []).find((p) => p.id === id);
    return peer ? peer.name : id;
  };
  const leecher = job ? nameOf(job.leecherId) : null;

  if (!job) {
    return <div className="empty">Send a file and this lane will show which peer supplied which chunks.</div>;
  }

  return (
    <div className="flow">
      <div className="flow-col">
        <div className="flow-label">Seeders</div>
        {servedBy.length === 0 && <div className="tiny muted">Awaiting first chunk…</div>}
        {servedBy.map(([id, count]) => (
          <div className="flow-seeder" key={id}>
            <div className="row">
              <span className="truncate">{shortName(nameOf(id), 16)}</span>
              <span className="spacer" />
              <span className="mono tiny muted">{count}</span>
            </div>
            <div className="flow-bar">
              <span style={{ width: `${Math.max(4, (count / Math.max(totalServed, 1)) * 100)}%` }} />
            </div>
          </div>
        ))}
        <div className="tiny muted" style={{ marginTop: 4 }}>
          {totalServed}/{job.chunksTotal || 0} chunks served
        </div>
      </div>

      <div className="flow-mid">
        <span>{via.relay > 0 ? 'direct + relay' : 'direct TCP'}</span>
        <div className="line" />
        <span>{fmtBytes(job.dedupBytes || 0)} deduped</span>
      </div>

      <div className="flow-col">
        <div className="flow-label">Receiver</div>
        <div className="flow-node">
          <div className="truncate">{shortName(leecher, 20)}</div>
          <div className="tiny muted">
            {job.chunksDone || 0}/{job.chunksTotal || 0} chunks · {job.sha256Ok ? 'SHA-256 verified' : job.status === 'completed' ? 'verifying…' : 'in progress'}
          </div>
        </div>
        <div className="row wrap" style={{ marginTop: 6 }}>
          <span className="pill cyan">direct {via.direct || 0}</span>
          <span className="pill violet">relay {via.relay || 0}</span>
        </div>
      </div>
    </div>
  );
}

function TransferCard({ job, selected, onSelect }) {
  const percent = job.chunksTotal ? Math.round(((job.chunksDone || 0) / job.chunksTotal) * 100) : job.status === 'completed' ? 100 : 0;
  const elapsed = job.durationMs || (job.startedAt ? Date.now() - job.startedAt : 0);
  const speed = elapsed > 0 ? ((job.bytesDone || 0) / elapsed) * 1000 : 0;
  const remaining = Math.max((job.bytesTotal || 0) - (job.bytesDone || 0), 0);
  const eta = job.status === 'running' && speed > 0 ? remaining / speed : 0;
  const servedBy = Object.entries(job.servedBy || {});
  const statusClass = job.status === 'completed' ? 'done' : job.status === 'failed' || job.status === 'cancelled' ? 'failed' : job.status === 'running' ? 'running' : 'queued';

  return (
    <div
      className={`xfer ${statusClass}`}
      onClick={() => onSelect && onSelect(job.id)}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') onSelect && onSelect(job.id);
      }}
      style={{ cursor: onSelect ? 'pointer' : 'default', outline: selected ? '1px solid rgba(84,224,255,0.45)' : 'none' }}
    >
      <div className="xfer-head">
        <div className="xfer-route">
          <span className="file-icon" style={{ width: 32, height: 32, borderRadius: 9 }}><FileGlyph size={16} /></span>
          <span className="xfer-name truncate">{job.fileName}</span>
          <span className="xfer-arrow"><ArrowGlyph /></span>
          <span className="xfer-target truncate">{job.leecherName}</span>
        </div>
        <span className={`status-pill ${statusClass}`}>{job.status}</span>
      </div>

      <div>
        <div className={`progress ${statusClass === 'done' ? 'done' : statusClass === 'failed' ? 'failed' : ''}`}>
          <div className="progress-fill" style={{ width: `${Math.min(100, percent)}%` }} />
        </div>
        <div className="progress-meta" style={{ marginTop: 5 }}>
          <span>{job.chunksDone || 0}/{job.chunksTotal || 0} chunks · {percent}%</span>
          <span>{fmtBytes(job.bytesDone)} / {fmtBytes(job.bytesTotal)}</span>
        </div>
      </div>

      <div className="xfer-stats">
        <div className="stat"><div className="stat-label">Speed</div><div className="stat-value">{fmtSpeed(speed)}</div></div>
        <div className="stat"><div className="stat-label">{job.status === 'running' ? 'ETA' : 'Duration'}</div><div className="stat-value">{job.status === 'running' ? (eta ? fmtDuration(eta * 1000) : '–') : fmtDuration(job.durationMs)}</div></div>
        <div className="stat"><div className="stat-label">Dedup saved</div><div className="stat-value">{Number(job.savingsPercent || 0).toFixed(1)}%</div></div>
        <div className="stat"><div className="stat-label">Path</div><div className="stat-value" style={{ fontSize: 11.5 }}>{(job.via && job.via.relay ? `${job.via.relay} relay` : 'direct')}</div></div>
      </div>

      <ChunkMap total={job.chunksTotal} done={job.chunksDone} relay={(job.via && job.via.relay) || 0} finished={job.status === 'completed'} />

      <div className="row wrap" style={{ justifyContent: 'space-between' }}>
        <div className="row wrap">
          {job.sha256Ok && <span className="pill green">SHA-256 verified</span>}
          {job.corruptDetected > 0 && <span className="pill amber">{job.corruptDetected} corrupt rejected</span>}
          {job.dedupBytes > 0 && <span className="pill cyan">{fmtBytes(job.dedupBytes)} reused</span>}
          {job.error && <span className="pill red">{job.error}</span>}
        </div>
        <span className="tiny muted">
          {servedBy.length ? `${servedBy.length} seeder${servedBy.length > 1 ? 's' : ''}` : ''}
          {job.finishedAt ? ` · ${fmtClock(job.finishedAt)}` : ''}
        </span>
      </div>
    </div>
  );
}

function PeerTable({ peers, selectedId, onSelect }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Peer</th><th>State</th><th>S</th><th>Battery</th><th>RTT</th><th>Chunks</th><th>Up / Down</th>
        </tr>
      </thead>
      <tbody>
        {peers.map((peer) => {
          const tone = healthTone(peer);
          const battery = peer.vitals && peer.vitals.hasBattery ? `${Math.round(peer.vitals.batteryPercent)}%` : 'AC';
          return (
            <tr
              key={peer.id}
              className={`clickable ${selectedId === peer.id ? 'selected' : ''}`}
              onClick={() => onSelect(peer.id)}
            >
              <td>
                <div style={{ fontWeight: 600 }}>{shortName(peer.name, 22)}</div>
                <div className="mono tiny muted">{peer.address}:{peer.port} · {peer.isVirtual ? 'virtual' : 'physical'}</div>
              </td>
              <td>
                <span className={`pill ${peer.status === 'online' ? 'green' : 'red'}`}>{peer.status}</span>
                {peer.relayOnly ? <span className="pill violet" style={{ marginLeft: 6 }}>relay</span> : null}
              </td>
              <td>
                <div className="row" style={{ gap: 8 }}>
                  <span className="mono">{Number(peer.sScore || 0).toFixed(0)}</span>
                  <span className={`sbar ${tone}`}><span style={{ width: `${Math.max(0, Math.min(100, peer.sScore || 0))}%` }} /></span>
                </div>
              </td>
              <td className="mono-cell">{battery}</td>
              <td className="mono-cell">{peer.rttMs == null ? '–' : `${peer.rttMs} ms`}</td>
              <td className="mono-cell">{peer.chunksHeld || 0}</td>
              <td className="mono-cell">{fmtBytes(peer.totals && peer.totals.uploadedBytes)} / {fmtBytes(peer.totals && peer.totals.downloadedBytes)}</td>
            </tr>
          );
        })}
        {peers.length === 0 && (
          <tr><td colSpan={7} className="empty">No peers in this room yet. Start a peer node with this room code.</td></tr>
        )}
      </tbody>
    </table>
  );
}

function RoomsPanel({ state, pin, api, onEnter, notify }) {
  const [info, setInfo] = useState(null);
  const [joinCode, setJoinCode] = useState('');
  const [host, setHost] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let stop = false;
    api(`/api/rooms/${pin}`)
      .then((data) => { if (!stop) setInfo(data); })
      .catch(() => {});
    return () => { stop = true; };
  }, [pin, api]);

  const origin = window.location.origin;
  const links = useMemo(() => {
    const out = [{ tag: 'web', url: `${origin}/?pin=${pin}` }];
    for (const address of (state && state.addresses) || []) {
      out.push({ tag: 'lan', url: `http://${address}:${state.port}/?pin=${pin}` });
    }
    return out;
  }, [origin, pin, state]);

  const copy = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      notify('Invite link copied.', 'ok');
    } catch (err) {
      notify(`Copy this link: ${url}`, 'ok');
    }
  };

  const join = async (event) => {
    event.preventDefault();
    const code = cleanPin(joinCode);
    if (!PIN_RE.test(code)) {
      setError('A room code is exactly 6 digits.');
      return;
    }
    const target = host.trim();
    if (target) {
      const normalized = /^https?:\/\//i.test(target) ? target.replace(/\/$/, '') : `http://${target.replace(/\/$/, '')}`;
      window.location.href = `${normalized}/?pin=${code}`;
      return;
    }
    setBusy(true);
    setError('');
    try {
      const data = await fetch(`/api/rooms/${code}`, { headers: { 'x-room-pin': code } }).then((r) => r.json());
      if (!data.exists) throw new Error(`No room ${fmtPin(code)} on this server.`);
      onEnter(code);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const data = await api('/api/rooms', { method: 'POST', body: {} });
      onEnter(data.pin);
      notify(`Room ${fmtPin(data.pin)} created.`, 'ok');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <div>
            <div className="panel-title">This room</div>
            <div className="panel-sub">Code, invite links and who is inside</div>
          </div>
        </div>
        <div className="room-hero">
          <div>
            <div className="tiny muted" style={{ letterSpacing: '0.12em', textTransform: 'uppercase' }}>Room code</div>
            <div className="room-code-big">{fmtPin(pin)}</div>
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            <span className="pill green">{state.counts.online} online</span>
            <span className="pill">{state.counts.files} file(s)</span>
            <span className="pill">{state.mode} mode</span>
            {info && <span className="pill">created {fmtClock(info.createdAt)}</span>}
          </div>
          <div className="spacer" />
          <button className="btn primary" onClick={() => copy(links[0].url)}>Copy invite link</button>
        </div>
        <div className="panel-body">
          <div className="link-list">
            {links.map((link) => (
              <div className="link-row" key={link.url}>
                <span className="pill solid tag">{link.tag}</span>
                <span className="url">{link.url}</span>
                <button className="btn sm" onClick={() => copy(link.url)}>Copy</button>
              </div>
            ))}
          </div>
          <p className="tiny muted" style={{ marginTop: 12 }}>
            The <code className="code-inline">web</code> link is the address you are on now — share it when the
            other side can reach you (same network, or a tunnel / port-forward). The <code className="code-inline">lan</code>
            links work for every computer on your Ethernet/Wi-Fi.
          </p>
        </div>
      </section>

      <div className="gate-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
        <section className="panel">
          <div className="panel-head"><div className="panel-title">Create another room</div></div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <p className="small muted" style={{ margin: 0 }}>
              One tracker hosts up to 32 rooms. Each room gets its own swarm salt, so peers in different
              rooms can never read each other's chunks.
            </p>
            <button className="btn primary" onClick={create} disabled={busy}>Create room with a random code</button>
            {state.roomsHosted ? <div className="tiny muted">{state.roomsHosted} room(s) hosted on this tracker.</div> : null}
          </div>
        </section>

        <section className="panel">
          <div className="panel-head"><div className="panel-title">Join another room</div></div>
          <div className="panel-body">
            <form onSubmit={join} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="field">
                <label>Room code</label>
                <input className="input code" value={joinCode} onChange={(event) => setJoinCode(cleanPin(event.target.value))} placeholder="000000" inputMode="numeric" />
              </div>
              <div className="field">
                <label>Host address (optional)</label>
                <input className="input mono" value={host} onChange={(event) => setHost(event.target.value)} placeholder="192.168.1.38:4000" />
              </div>
              <button className="btn" type="submit" disabled={busy}>Join</button>
            </form>
            {error && <div className="notice err" style={{ marginTop: 10 }}>{error}</div>}
          </div>
        </section>
      </div>

      <section className="panel">
        <div className="panel-head"><div className="panel-title">How to use it</div><div className="panel-sub">Ethernet, Wi-Fi and the internet</div></div>
        <div className="panel-body">
          <div className="how">
            <div className="how-step">
              <span className="step-n">1</span>
              <div>
                <h4>Start the room host</h4>
                <p>On the PC that will coordinate the transfer run <code className="code-inline">1_Start-Tracker-Host.bat</code>. It prints the room code and every address it is reachable on.</p>
              </div>
            </div>
            <div className="how-step">
              <span className="step-n">2</span>
              <div>
                <h4>Start a peer on each machine</h4>
                <p>Run <code className="code-inline">2_Start-Peer-Node.bat</code> and enter the same room code. On the same Ethernet/Wi-Fi the peer finds the tracker by itself; over the internet it takes the host address.</p>
              </div>
            </div>
            <div className="how-step">
              <span className="step-n">3</span>
              <div>
                <h4>Share a file once</h4>
                <p>In the <b>Transfers</b> tab, share a file from any peer's library (or seed the demo dataset). The manifest is signed with HMAC-SHA256 and announced to the room.</p>
              </div>
            </div>
            <div className="how-step">
              <span className="step-n">4</span>
              <div>
                <h4>Send it to anyone in the room</h4>
                <p>Pick a receiver and press <b>Send</b>. Only the chunks they are missing travel — a byte-shifted copy usually needs under 5% of the file. Every chunk is AES-256-GCM, every file is SHA-256 verified after assembly.</p>
              </div>
            </div>
            <div className="how-step">
              <span className="step-n">5</span>
              <div>
                <h4>Friends outside your network</h4>
                <p>Expose port 4000 with a tunnel (<code className="code-inline">cloudflared</code>, <code className="code-inline">ngrok</code>, Tailscale) or a router port-forward, then give them the public address plus the room code. If a direct socket is blocked, chunks fall back to the tracker relay.</p>
              </div>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

function Simulator({ state, api, notify }) {
  const peers = state.peers;
  const [files, setFiles] = useState(state.files);
  useEffect(() => setFiles(state.files), [state.files]);
  const [busy, setBusy] = useState(false);
  const [bench, setBench] = useState(state.benchmarks || {});

  const patch = async (peerId, body) => {
    try {
      await api(`/api/control/node/${peerId}`, { method: 'POST', body });
    } catch (err) {
      notify(err.message, 'err');
    }
  };

  const action = async (peerId, body) => {
    try {
      await api(`/api/control/node/${peerId}`, { method: 'POST', body });
      notify(`${body.action} → ${peerId}`, 'ok');
    } catch (err) {
      notify(err.message, 'err');
    }
  };

  const runBenchA = async (sizeMB) => {
    setBusy(true);
    try {
      const result = await api(`/api/benchmark/byte-shift?sizeMB=${sizeMB}`);
      setBench((current) => ({ ...current, byteShift: result }));
      notify(`Benchmark A done: FastCDC moved ${result.fastcdc.transferredPercent}% vs ${result.fixed.transferredPercent}% fixed.`, 'ok');
    } catch (err) {
      notify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const runBenchB = async () => {
    setBusy(true);
    try {
      const result = await api('/api/benchmark/battery');
      setBench((current) => ({ ...current, battery: result }));
      notify(`Benchmark B: ${result.redirects} redirect(s).`, 'ok');
    } catch (err) {
      notify(err.message, 'err');
    } finally {
      setBusy(false);
    }
  };

  const runBenchC = async () => {
    setBusy(true);
    try {
      const { runId } = await api('/api/benchmark/chaos', { method: 'POST', body: {} });
      notify('Chaos audit started…', 'ok');
      const started = Date.now();
      const poll = async () => {
        const run = await api(`/api/benchmark/chaos/${runId}`);
        setBench((current) => ({ ...current, chaos: run }));
        if (run.status === 'running' && Date.now() - started < 90000) {
          setTimeout(poll, 900);
        } else {
          setBusy(false);
          notify(`Chaos audit: ${run.status}`, run.status === 'passed' ? 'ok' : 'err');
        }
      };
      setTimeout(poll, 900);
    } catch (err) {
      notify(err.message, 'err');
      setBusy(false);
    }
  };

  const benchA = bench.byteShift;
  const benchB = bench.battery;
  const benchC = bench.chaos;

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <div>
            <div className="panel-title">Virtual hardware studio</div>
            <div className="panel-sub">Every control drives a real node: battery changes its S-Score, corruption corrupts real ciphertext, kill is a real unplug.</div>
          </div>
          <div className="panel-actions">
            <button
              className="btn primary"
              disabled={busy || !state.supervisor.available}
              onClick={async () => {
                try {
                  await api('/api/control/spawn', { method: 'POST', body: {} });
                  notify('Spawned a virtual node.', 'ok');
                } catch (err) {
                  notify(err.message, 'err');
                }
              }}
            >
              + Spawn node
            </button>
          </div>
        </div>
        <div className="panel-body">
          <div className="sim-grid">
            {peers.map((peer) => {
              const sim = peer.sim || {};
              const profile = sim.powerProfile || 'ac';
              return (
                <div className={`sim-card ${sim.killed ? 'killed' : ''}`} key={peer.id}>
                  <div className="sim-head">
                    <div style={{ minWidth: 0 }}>
                      <div className="sim-name truncate">{peer.name}</div>
                      <div className="tiny muted mono">{peer.id} · :{peer.port}</div>
                    </div>
                    <div className="spacer" />
                    <span className={`pill ${peer.status === 'online' ? 'green' : 'red'}`}>{peer.status}</span>
                    <span className={`pill ${healthTone(peer)}`}>S {Number(peer.sScore || 0).toFixed(0)}</span>
                  </div>

                  <div className="segmented">
                    <button className={profile === 'ac' ? 'active' : ''} onClick={() => patch(peer.id, { powerProfile: 'ac' })}>AC</button>
                    <button
                      className={profile === 'battery' ? 'active' : ''}
                      onClick={() => patch(peer.id, { powerProfile: 'battery', batteryPercent: sim.batteryPercent ?? 100 })}
                    >
                      Battery
                    </button>
                  </div>

                  <div className="field">
                    <label>Battery %</label>
                    <div className="slider-row">
                      <input
                        type="range"
                        min="0"
                        max="100"
                        value={Number(sim.batteryPercent ?? 100)}
                        disabled={profile !== 'battery'}
                        onChange={(event) => patch(peer.id, { powerProfile: 'battery', batteryPercent: Number(event.target.value) })}
                      />
                      <span className="val">{Number(sim.batteryPercent ?? 100)}%</span>
                    </div>
                  </div>
                  <div className="field">
                    <label>Link latency</label>
                    <div className="slider-row">
                      <input type="range" min="0" max="500" step="20" value={Number(sim.latencyMs ?? 0)} onChange={(event) => patch(peer.id, { latencyMs: Number(event.target.value) })} />
                      <span className="val">{Number(sim.latencyMs ?? 0)} ms</span>
                    </div>
                  </div>
                  <div className="field">
                    <label>Bandwidth cap</label>
                    <div className="slider-row">
                      <input type="range" min="512" max="102400" step="512" value={Number(sim.bandwidthKBps ?? 102400)} onChange={(event) => patch(peer.id, { bandwidthKBps: Number(event.target.value) })} />
                      <span className="val">{Math.round(Number(sim.bandwidthKBps ?? 102400) / 102.4) / 10}k KB/s</span>
                    </div>
                  </div>
                  <div className="field">
                    <label>Packet corruption</label>
                    <div className="slider-row">
                      <input type="range" min="0" max="100" step="1" value={Number(sim.corruptPercent ?? 0)} onChange={(event) => patch(peer.id, { corruptPercent: Number(event.target.value) })} />
                      <span className="val">{Number(sim.corruptPercent ?? 0)}%</span>
                    </div>
                  </div>

                  <div className="row wrap" style={{ gap: 8 }}>
                    <button className={`btn sm ${sim.killed ? 'primary' : 'danger'}`} onClick={() => patch(peer.id, { killed: !sim.killed })}>
                      {sim.killed ? 'Revive' : 'Unplug'}
                    </button>
                    <button className="btn sm" disabled={!files.length} onClick={() => action(peer.id, { action: 'reset', fileId: (files[0] || {}).fileId })}>
                      Wipe chunks
                    </button>
                    <button className="btn sm" onClick={() => action(peer.id, { action: 'seed', name: 'Dataset_v1.bin', sizeMB: 32 })}>
                      Seed 32 MB
                    </button>
                  </div>

                  {peer.library && peer.library.length > 0 && (
                    <select className="select" defaultValue="" onChange={(event) => { if (event.target.value) action(peer.id, { action: 'share', file: event.target.value }); }}>
                      <option value="">Share a library file…</option>
                      {peer.library.map((entry) => (
                        <option key={entry.name} value={entry.name}>{entry.name} ({fmtBytes(entry.size)})</option>
                      ))}
                    </select>
                  )}
                </div>
              );
            })}
            {peers.length === 0 && <div className="empty">No peers in this room. Start the Virtual Lab or a peer node.</div>}
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <div className="panel-title">Benchmarks</div>
            <div className="panel-sub">A runs the real chunker, B the real S-Score, C a real transfer with injected faults</div>
          </div>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            <button className="btn primary" onClick={() => runBenchA(32)} disabled={busy}>Run A · 32 MB</button>
            <button className="btn" onClick={() => runBenchA(16)} disabled={busy}>A · 16 MB</button>
            <button className="btn" onClick={() => runBenchA(64)} disabled={busy}>A · 64 MB</button>
            <button className="btn" onClick={runBenchB} disabled={busy}>Run B · battery routing</button>
            <button className="btn" onClick={runBenchC} disabled={busy}>Run C · chaos audit</button>
          </div>

          <div className="bench-grid">
            <div className="bench-card">
              <div className="bench-title">A · byte shift</div>
              {benchA ? (
                <>
                  <div className="bars" style={{ marginTop: 10 }}>
                    <div className="bar-row">
                      <span>Fixed 1 MB</span>
                      <span className="bar-track"><span className="fixed" style={{ width: `${Math.min(100, benchA.fixed.transferredPercent)}%` }} /></span>
                      <span className="mono">{benchA.fixed.transferredPercent}%</span>
                    </div>
                    <div className="bar-row">
                      <span>FastCDC</span>
                      <span className="bar-track"><span className="cdc" style={{ width: `${Math.max(2, benchA.fastcdc.transferredPercent)}%` }} /></span>
                      <span className="mono">{benchA.fastcdc.transferredPercent}%</span>
                    </div>
                  </div>
                  <div className="row wrap" style={{ marginTop: 12, gap: 8 }}>
                    <span className="pill green">{benchA.fastcdc.reusePercent}% reuse</span>
                    <span className="pill cyan">{benchA.winFactor}× less data</span>
                    <span className="pill">{benchA.fastcdc.chunkCount} chunks</span>
                  </div>
                </>
              ) : (
                <div className="empty">Run benchmark A.</div>
              )}
            </div>

            <div className="bench-card">
              <div className="bench-title">B · battery routing</div>
              {benchB ? (
                <>
                  <div className="bench-big">{benchB.redirects}<span className="small muted"> redirect(s)</span></div>
                  <div className="timeline">
                    {benchB.timeline.map((step) => (
                      <div className={`timeline-step ${step.via === 'ac' ? '' : 'on'}`} key={step.t}>
                        <b>{String(step.t).replace('t+', '')}</b>
                        {String(step.chosen || '').replace(/^peer-/, 'P')}
                      </div>
                    ))}
                  </div>
                  <div className="row wrap" style={{ marginTop: 10, gap: 6 }}>
                    {Object.entries(benchB.trafficSplit || {}).map(([id, percent]) => (
                      <span className="pill" key={id}>{id.replace(/^peer-/, 'P')} {percent}%</span>
                    ))}
                  </div>
                </>
              ) : (
                <div className="empty">Run benchmark B.</div>
              )}
            </div>

            <div className="bench-card">
              <div className="bench-title">C · chaos audit</div>
              {benchC ? (
                <>
                  <div className="bench-big" style={{ color: benchC.status === 'passed' ? 'var(--green)' : 'var(--red)' }}>{benchC.status}</div>
                  <div className="row wrap" style={{ gap: 6 }}>
                    {benchC.result && benchC.result.checks
                      ? Object.entries(benchC.result.checks).map(([key, value]) => (
                          <span className={`pill ${value ? 'green' : 'red'}`} key={key}>{value ? '✓' : '✗'} {key}</span>
                        ))
                      : null}
                  </div>
                  {benchC.result && benchC.result.job && (
                    <div className="tiny muted mono" style={{ marginTop: 8 }}>
                      {benchC.result.job.chunksDone}/{benchC.result.job.chunksTotal} chunks · corrupt {benchC.result.job.corruptDetected || 0} · relay {(benchC.result.job.via && benchC.result.job.via.relay) || 0}
                    </div>
                  )}
                </>
              ) : (
                <div className="empty">Run benchmark C.</div>
              )}
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

/* ------------------------------------------- virtual PCs & version room */

/** Host-only controls: spawn and remove simulated peers on this machine. */
function VirtualPcs({ state, api, notify }) {
  const [busy, setBusy] = useState('');
  const host = Boolean(state.hostControls);
  // Embedded virtual PCs are tracked by the tracker; in Virtual-Lab mode the
  // supervisor owns them, so fall back to the virtual peers in the room.
  const owned = state.virtualNodes || [];
  const nodes = owned.length ? owned : (state.peers || []).filter((peer) => peer.isVirtual);
  const max = (state.supervisor && state.supervisor.max) || 8;

  const add = async () => {
    setBusy('add');
    try {
      const reply = await api('/api/virtual/spawn', { method: 'POST', body: {} });
      notify(reply && reply.node ? `${reply.node.name} joined the room.` : 'Virtual PC started.', 'ok');
    } catch (err) {
      notify(err.message, 'err');
    } finally {
      setBusy('');
    }
  };

  const remove = async (node) => {
    setBusy(node.id);
    try {
      await api(`/api/virtual/${encodeURIComponent(node.id)}/kill`, { method: 'POST', body: {} });
      notify(`${node.name} removed from the room.`, 'ok');
    } catch (err) {
      notify(err.message, 'err');
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <div className="panel-title">Virtual PCs</div>
          <div className="panel-sub">
            Simulated peers that live on this PC — identical to a second laptop in Ethernet, Wi-Fi and
            internet modes. Only the host can add or remove them.
          </div>
        </div>
        <div className="panel-actions">
          <span className="pill">{nodes.length}/{max}</span>
          <button
            className="btn primary sm"
            onClick={add}
            disabled={!host || Boolean(busy) || nodes.length >= max}
          >
            {busy === 'add' ? 'Starting…' : '+ Add virtual PC'}
          </button>
        </div>
      </div>
      <div className="panel-body">
        {!host && (
          <div className="notice" style={{ marginBottom: 12 }}>
            Only the host machine (the one running the tracker) can add or remove virtual PCs. Open the
            dashboard on that machine to use these controls.
          </div>
        )}
        {nodes.length === 0 ? (
          <div className="empty">
            No virtual PCs yet. Add one and it joins this room with its own sandbox, so you can test a
            swarm without a second laptop.
          </div>
        ) : (
          <div className="sim-grid">
            {nodes.map((node) => (
              <div className="sim-card" key={node.id}>
                <div className="sim-head">
                  <div style={{ minWidth: 0 }}>
                    <div className="sim-name truncate">{node.name}</div>
                    <div className="tiny muted mono">{node.id} · :{node.port}</div>
                  </div>
                  <div className="spacer" />
                  <span className={`pill ${node.status === 'running' || node.status === 'online' ? 'green' : 'amber'}`}>
                    {node.status}
                  </span>
                </div>
                <div className="tiny muted mono truncate" title={node.sandbox || ''}>
                  {node.sandbox || `:${node.port}`}
                </div>
                {node.status === 'starting' && <div className="tiny muted">Registering with the room…</div>}
                <div className="row" style={{ marginTop: 10 }}>
                  <button
                    className="btn sm danger"
                    disabled={!host || Boolean(busy)}
                    onClick={() => remove(node)}
                  >
                    {busy === node.id ? 'Removing…' : 'Remove'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * Where a file came from: a newer revision, the same bytes renamed, or the
 * numbers behind the percentage — unchanged, new, and removed bytes.
 */
function LineageNote({ file }) {
  if (file.renamedFrom) {
    const same = Number(file.savedPercent) || (Number(file.unchangedBytes) > 0 ? 100 : 0);
    return (
      <>
        <span className="pill violet">v{file.version} · renamed</span>
        <span>formerly <b>{file.renamedFrom}</b></span>
        <span className="pill green">{fmtPercent(same)} same content</span>
        <span className="mono">{fmtBytes(file.addedBytes || 0)} new · {fmtBytes(file.removedBytes || 0)} removed</span>
      </>
    );
  }
  if (!file.parentName) {
    return (
      <>
        <span className="pill violet">v{file.version}</span>
        <span className="mono">{fmtBytes(file.size)} new to the room</span>
      </>
    );
  }
  return (
    <>
      <span className="pill violet">v{file.version}</span>
      <span>
        {file.matchKind === 'content' ? 'same content as' : 'new version of'} <b>{file.parentName}</b>
      </span>
      {file.comparable === false ? (
        <span className="pill">chunk layout changed · reuse not measurable</span>
      ) : (
        <>
          <span className="pill green">{fmtPercent(file.savedPercent)} same</span>
          <span className="mono">{fmtBytes(file.addedBytes)} new</span>
          {Number(file.removedBytes) > 0 && (
            <span className="mono">{fmtBytes(file.removedBytes)} removed</span>
          )}
        </>
      )}
    </>
  );
}

/**
 * Receiver consent. A peer whose policy is "ask" never starts a transfer the
 * room did not allow — once, for that specific sender, for the whole room, or
 * not at all. Anyone at the receiving PC answers from here; the answer is
 * enforced by the peer, not just by this screen.
 */
function RequestsPanel({ state, onDecide }) {
  const requests = state.requests || [];
  const pending = requests.filter((request) => request.status === 'pending');
  const recent = requests.filter((request) => request.status !== 'pending').slice(0, 5);
  if (!requests.length) return null;

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <div className="panel-title">Receiver approvals</div>
          <div className="panel-sub">
            Nothing moves until the receiving PC allows it. Allow once, remember this sender, or let
            the whole room send without asking again.
          </div>
        </div>
        <div className="panel-actions">
          <span className={`pill ${pending.length ? 'amber' : 'green'}`}>{pending.length} waiting</span>
        </div>
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {pending.length === 0 && <div className="empty">No transfers waiting for consent.</div>}
        {pending.map((request) => (
          <div className="row wrap" key={request.id} style={{ gap: 8, alignItems: 'center' }}>
            <span className="pill amber">pending</span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="small truncate">
                {request.fileName} → <b>{request.toPeerName}</b>
              </div>
              <div className="tiny muted">
                from <b>{request.fromPeerName}</b>
                {Number(request.version) > 1 ? ` · v${request.version}` : ''}
                {' · '}
                {fmtBytes(request.newBytes)} new
                {Number(request.heldBytes) > 0 ? ` · ${fmtBytes(request.heldBytes)} already held` : ''}
                {' · '}expires {fmtClock(request.expiresAt).slice(0, 8)}
              </div>
            </div>
            <button className="btn sm primary" onClick={() => onDecide(request, 'allow')}>
              Allow once
            </button>
            <button className="btn sm" onClick={() => onDecide(request, 'allow-sender')}>
              Always from {shortName(request.fromPeerName, 12)}
            </button>
            <button className="btn sm" onClick={() => onDecide(request, 'allow-room')}>
              Allow room
            </button>
            <button className="btn sm danger" onClick={() => onDecide(request, 'deny')}>
              Deny
            </button>
          </div>
        ))}
        {recent.map((request) => (
          <div className="row" key={`${request.id}-done`} style={{ gap: 8, alignItems: 'center' }}>
            <span className={`pill ${request.status === 'allowed' ? 'green' : request.status === 'expired' ? 'amber' : 'red'}`}>
              {request.status}
            </span>
            <span className="small truncate" style={{ minWidth: 0 }}>
              {request.fileName} → {request.toPeerName}
            </span>
            <span className="spacer" />
            <span className="tiny muted mono">{request.decision || request.status}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Every revision of a document, with the bytes the newer one reused. */
function VersionHistory({ state, peers, onSend }) {
  const groups = state.versions || [];
  const [target, setTarget] = useState('');
  const byId = useMemo(() => {
    const map = new Map();
    for (const file of state.files || []) map.set(file.fileId, file);
    return map;
  }, [state.files]);

  const receiversFor = (file) =>
    (peers || []).filter((peer) => {
      const held = peer.files && file ? (peer.files[file.fileId] || []).length : 0;
      return peer.status === 'online' && (!file || held < file.chunkCount);
    });

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <div className="panel-title">Version history</div>
          <div className="panel-sub">
            Every revision stays in the room, so someone joining late can see what changed and pull the
            version they need.
          </div>
        </div>
        <div className="panel-actions">
          <select className="select" value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">All peers that need it</option>
            {(peers || []).map((peer) => (
              <option key={peer.id} value={peer.id}>{peer.name}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {groups.length === 0 ? (
          <div className="empty">
            Share a file, then edit it (or rename it) and share it again. Every revision is grouped
            here with how much of the previous one the swarm did not have to send again.
          </div>
        ) : (
          groups.map((group) => (
            <div key={group.baseName}>
              <div className="row" style={{ gap: 8, marginBottom: 8 }}>
                <b className="truncate">{group.baseName}</b>
                <span className="spacer" />
                <span className="pill">{group.versions.length} versions</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {group.versions.map((entry, index) => {
                  const file = byId.get(entry.fileId) || entry;
                  const latest = index === group.versions.length - 1;
                  const receivers = receiversFor(file);
                  return (
                    <div className="row" key={`${entry.fileId}:${entry.version}`} style={{ gap: 10, alignItems: 'center' }}>
                      <span className={`pill ${latest ? 'green' : ''}`}>
                        v{entry.version}{latest ? ' · latest' : ''}
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="small truncate">{entry.name}</div>
                        <div className="tiny muted">
                          {fmtBytes(entry.size)} · {entry.chunkCount} chunk{entry.chunkCount === 1 ? '' : 's'}{Number(entry.addedChunks) > 0 ? ` · ${entry.addedChunks} new` : ''}
                          {entry.renamedFrom ? (
                            <>
                              {' · '}
                              renamed from <b>{entry.renamedFrom}</b> · {fmtPercent(entry.savedPercent)} same · {fmtBytes(entry.addedBytes)} new
                              {Number(entry.removedBytes) > 0 ? ` · ${fmtBytes(entry.removedBytes)} removed` : ''}
                            </>
                          ) : entry.parentName ? (
                            <>
                              {' · '}
                              {entry.matchKind === 'content' ? 'same content as' : 'new version of'}{' '}
                              <b>{entry.parentName}</b>
                              {entry.comparable === false
                                ? ' · chunk layout changed, reuse not measurable'
                                : ` · ${fmtPercent(entry.savedPercent)} same · ${fmtBytes(entry.addedBytes)} new${
                                    Number(entry.removedBytes) > 0
                                      ? ` · ${fmtBytes(entry.removedBytes)} removed`
                                      : ''
                                  }`}
                            </>
                          ) : (
                            <>{' · '}{fmtBytes(entry.addedBytes || entry.size)} new to the room</>
                          )}
                          {' · '}{(file.seeders || []).length} seeder(s)
                        </div>
                      </div>
                      <button
                        className={`btn sm ${latest ? 'primary' : ''}`}
                        disabled={!receivers.length}
                        onClick={() => onSend(file, target || undefined)}
                      >
                        Download v{entry.version}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )}
        <p className="tiny muted" style={{ margin: 0 }}>
          <b>same</b> is the share of this revision whose chunks the room already had, <b>new</b> is
          what had to be transferred, and <b>removed</b> is what the previous revision had and this one
          no longer does. Download sends a version to the selected peer (or every peer that needs it);
          it assembles into the peer&apos;s <span className="mono">downloads/</span> folder and is
          SHA-256 verified.
        </p>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------- app */

/** True only when the drag carries files (dragenter also fires for text/links). */
function dragHasFiles(event) {
  return Boolean(event.dataTransfer) && Array.from(event.dataTransfer.types || []).includes('Files');
}

/** POSTs one dropped file to the tracker and resolves with its parsed reply. */
function uploadFile(target, file, pin, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(
      'POST',
      `/api/peers/${encodeURIComponent(target)}/upload?name=${encodeURIComponent(file.name)}&share=true`
    );
    xhr.setRequestHeader('x-room-pin', pin);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () => {
      let reply = null;
      try {
        reply = JSON.parse(xhr.responseText);
      } catch (err) {
        reply = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && reply && reply.ok) resolve(reply);
      else reject(new Error((reply && reply.error) || `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('network error while uploading'));
    xhr.send(file);
  });
}

export default function App() {
  const [pin, setPin] = useState(readInitialPin);
  const pinRef = useRef(pin);
  const [state, setState] = useState(null);
  const [authIssue, setAuthIssue] = useState(null);
  const [tab, setTab] = useState('transfer');
  const [notice, setNotice] = useState(null);
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [selectedPeerId, setSelectedPeerId] = useState(null);
  const [dropPeerId, setDropPeerId] = useState(() => {
    try {
      return window.localStorage.getItem('swarm.dropPeer') || '';
    } catch (err) {
      return '';
    }
  });
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  const [uploads, setUploads] = useState([]);

  const notify = useCallback((text, tone = 'ok') => setNotice({ text, tone, at: Date.now() }), []);

  const api = useCallback(async (path, options = {}) => {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const room = pinRef.current;
    if (room) headers['x-room-pin'] = room;
    const response = await fetch(path, {
      ...options,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const err = new Error((data && data.error) || `HTTP ${response.status}`);
      err.status = response.status;
      err.data = data;
      throw err;
    }
    return data;
  }, []);

  useEffect(() => {
    if (!pin) return undefined;
    let stop = false;
    const load = async () => {
      try {
        const snapshot = await api('/api/state');
        if (!stop) {
          setState(snapshot);
          setAuthIssue(null);
        }
      } catch (err) {
        if (stop) return;
        if (err.status === 401) {
          setAuthIssue(err.data && err.data.roomMissing ? `Room ${fmtPin(pin)} is not hosted at this address.` : err.message);
          setState(null);
        }
      }
    };
    load();
    const timer = setInterval(load, 1200);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [pin, api]);

  const enterRoom = useCallback((code) => {
    const clean = cleanPin(code);
    if (!PIN_RE.test(clean)) return;
    pinRef.current = clean;
    setPin(clean);
    setState(null);
    setAuthIssue(null);
    setTab('transfer');
    try {
      window.localStorage.setItem(STORAGE_KEY, clean);
      const url = new URL(window.location.href);
      url.searchParams.set('pin', clean);
      window.history.replaceState({}, '', url);
    } catch (err) {
      /* ignore */
    }
  }, []);

  const leaveRoom = useCallback(() => {
    pinRef.current = '';
    setPin('');
    setState(null);
    setAuthIssue(null);
    try {
      window.localStorage.removeItem(STORAGE_KEY);
      const url = new URL(window.location.href);
      url.searchParams.delete('pin');
      window.history.replaceState({}, '', url);
    } catch (err) {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    if (!state) return;
    if (!selectedJobId && state.jobs.length) setSelectedJobId(state.jobs[0].id);
    if (!selectedPeerId && state.peers.length) setSelectedPeerId(state.peers[0].id);
  }, [state, selectedJobId, selectedPeerId]);

  const selectedJob = useMemo(() => {
    if (!state) return null;
    return state.jobs.find((job) => job.id === selectedJobId) || state.jobs[0] || null;
  }, [state, selectedJobId]);

  // Drag & drop: the browser streams the file to the tracker, which forwards it
  // to the chosen peer (HTTP on a LAN, relay socket when the peer is behind NAT).
  // This hook stays above the early returns so the hook order never changes.
  useEffect(() => {
    if (!state || dropPeerId) return;
    const first = state.peers.find((peer) => peer.status === 'online');
    if (first) setDropPeerId(first.id);
  }, [state, dropPeerId]);

  const uploadFiles = useCallback(
    async (fileList) => {
      const files = Array.from(fileList || []);
      if (!files.length || !state) return;
      const fallback = (state.peers.find((peer) => peer.status === 'online') || {}).id;
      const target = dropPeerId || fallback;
      if (!target) {
        notify('No peer is online to receive the file.', 'err');
        return;
      }
      for (const [index, file] of files.entries()) {
        // Index keeps ids unique when two files with the same name land together.
        const id = `${index}-${file.name}`;
        setUploads((prev) => [
          ...prev,
          { id, name: file.name, sent: 0, total: file.size, tone: 'run' },
        ]);
        const patch = (fields) =>
          setUploads((prev) => prev.map((item) => (item.id === id ? { ...item, ...fields } : item)));
        try {
          const reply = await uploadFile(target, file, pinRef.current, (sent) => patch({ sent }));
          patch({ sent: file.size, tone: 'done' });
          notify(
            `${file.name} uploaded to ${target} via ${reply.via === 'relay' ? 'relay' : 'direct LAN'} and shared.`,
            'ok'
          );
        } catch (err) {
          patch({ tone: 'err' });
          notify(`Upload failed: ${err.message}`, 'err');
        }
      }
      setTimeout(() => setUploads((prev) => prev.filter((item) => item.tone !== 'done')), 2600);
    },
    [dropPeerId, state, notify]
  );

  if (!pin || (authIssue && !state)) {
    return (
      <div className="app">
        <header className="topbar">
          <div className="brand">
            <div className="brand-mark"><BrandGlyph /></div>
            <div>
              <div className="brand-title">Swarm Transfer</div>
              <div className="brand-sub">P2P files · v4.0</div>
            </div>
          </div>
          <div className="spacer" />
          <span className="pill">no room</span>
        </header>
        <RoomGate onEnter={enterRoom} notice={authIssue ? { text: authIssue, tone: 'err' } : null} />
        <Toast notice={notice} onClose={() => setNotice(null)} />
      </div>
    );
  }

  if (!state) {
    return (
      <div className="app">
        <header className="topbar">
          <div className="brand">
            <div className="brand-mark"><BrandGlyph /></div>
            <div>
              <div className="brand-title">Swarm Transfer</div>
              <div className="brand-sub">P2P files · v4.0</div>
            </div>
          </div>
          <div className="topbar-room"><span className="label">room</span><span className="room-code">{fmtPin(pin)}</span></div>
          <div className="spacer" />
          <span className="muted small">Connecting to the room…</span>
        </header>
        <div className="shell single"><div className="empty">Loading swarm state…</div></div>
      </div>
    );
  }

  const running = state.jobs.filter((job) => job.status === 'running' || job.status === 'queued');
  const finished = state.jobs.filter((job) => job.status !== 'running' && job.status !== 'queued');
  const leechersFor = (file) =>
    state.peers.filter((peer) => {
      const held = peer.files ? (peer.files[file.fileId] || []).length : 0;
      return held < file.chunkCount && peer.status === 'online';
    });

  const send = async (file, peerId) => {
    try {
      const reply = await api('/api/jobs', {
        method: 'POST',
        body: { fileId: file.fileId, leecherIds: peerId ? [peerId] : undefined },
      });
      const waiting = reply.requests || [];
      if (waiting.length) {
        // Nothing is in flight yet: the receiver owns this decision.
        notify(
          `Waiting for ${waiting.map((request) => request.toPeerName).join(', ')} to allow ${file.name}.`,
          'ok'
        );
      } else if ((reply.jobs || []).length) {
        notify(`Sending ${file.name}${peerId ? '' : ' to everyone'}…`, 'ok');
      } else {
        notify('Nothing to send: no peer needs this file.', 'err');
      }
    } catch (err) {
      notify(err.message, 'err');
    }
  };

  const decide = async (request, decision) => {
    try {
      await api(`/api/requests/${encodeURIComponent(request.id)}`, {
        method: 'POST',
        body: { decision },
      });
      const verb =
        decision === 'deny'
          ? 'denied'
          : decision === 'allow-sender'
            ? `allowed — ${request.fromPeerName} will not need to ask again`
            : decision === 'allow-room'
              ? 'allowed — the room can send without asking'
              : 'allowed';
      notify(`${request.fileName} ${verb}.`, 'ok');
    } catch (err) {
      notify(err.message, 'err');
    }
  };

  const setApproval = async (peerId, policy) => {
    try {
      await api(`/api/peers/${encodeURIComponent(peerId)}/approval`, {
        method: 'POST',
        body: { policy },
      });
      notify(
        policy === 'ask'
          ? `${peerId} will ask before receiving files.`
          : `${peerId} will accept incoming files automatically.`,
        'ok'
      );
    } catch (err) {
      notify(err.message, 'err');
    }
  };

  const shareFrom = async (peerId, fileName) => {
    try {
      await api(`/api/control/node/${peerId}`, { method: 'POST', body: { action: 'share', file: fileName } });
      notify(`${fileName} shared from ${peerId}.`, 'ok');
    } catch (err) {
      notify(err.message, 'err');
    }
  };

  const seedDemo = async (peerId, sizeMB) => {
    try {
      notify(`Chunking and seeding ${sizeMB} MB on ${peerId}…`, 'ok');
      await api(`/api/control/node/${peerId}`, { method: 'POST', body: { action: 'seed', name: 'Dataset_v1.bin', sizeMB } });
    } catch (err) {
      notify(err.message, 'err');
    }
  };

  const chooseDropPeer = (peerId) => {
    setDropPeerId(peerId);
    try {
      window.localStorage.setItem('swarm.dropPeer', peerId);
    } catch (err) {
      /* ignore */
    }
  };

  const onDragEnter = (event) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  };
  const onDragOver = (event) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setDragActive(false);
  };
  const onDrop = (event) => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    uploadFiles(event.dataTransfer.files);
  };

  const selectedPeer = state.peers.find((peer) => peer.id === selectedPeerId) || null;

  return (
    <div
      className={`app${dragActive ? ' is-dragging' : ''}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragActive && (
        <div className="drop-overlay">
          <div className="drop-card">
            <div className="drop-glyph"><FileGlyph size={34} /></div>
            <div className="drop-title">Drop to upload &amp; share</div>
            <div className="drop-sub">
              Files land in <span className="mono">{dropPeerId || 'the first online peer'}</span>'s library and are
              shared with the room. Nothing leaves your network except through the host.
            </div>
          </div>
        </div>
      )}
      {uploads.length > 0 && (
        <div className="upload-stack">
          {uploads.map((item) => (
            <div key={item.id} className={`upload-row ${item.tone}`}>
              <div className="upload-name">{item.name}</div>
              <div className="upload-bar">
                <span style={{ width: `${item.total ? Math.min(100, (item.sent / item.total) * 100) : 0}%` }} />
              </div>
              <div className="upload-meta mono small">
                {item.tone === 'err' ? 'failed' : item.tone === 'done' ? 'shared' : `${fmtBytes(item.sent)} / ${fmtBytes(item.total)}`}
              </div>
            </div>
          ))}
        </div>
      )}
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark"><BrandGlyph /></div>
          <div>
            <div className="brand-title">Swarm Transfer</div>
            <div className="brand-sub">P2P files · v4.0</div>
          </div>
        </div>

        <div className="topbar-room">
          <span className="label">room</span>
          <span className="room-code">{fmtPin(pin)}</span>
          <span className={`live-dot ${state.counts.online ? '' : 'off'}`} />
        </div>

        <div className="topbar-stats">
          <div className="stat-mini"><b>{state.counts.online}/{state.counts.peers}</b><span>peers</span></div>
          <div className="stat-mini"><b>{state.counts.files}</b><span>files</span></div>
          <div className="stat-mini"><b>{running.length}</b><span>active</span></div>
          <div className="stat-mini"><b>{fmtBytes(state.counts.uploadedBytes)}</b><span>sent</span></div>
          <button className="btn ghost sm" onClick={leaveRoom}>Leave room</button>
        </div>
      </header>

      <nav className="tabs">
        <button className={`tab ${tab === 'transfer' ? 'active' : ''}`} onClick={() => setTab('transfer')}>
          Transfers <span className="tab-badge">{running.length}</span>
        </button>
        <button className={`tab ${tab === 'network' ? 'active' : ''}`} onClick={() => setTab('network')}>
          Network <span className="tab-badge">{state.counts.online}</span>
        </button>
        <button className={`tab ${tab === 'rooms' ? 'active' : ''}`} onClick={() => setTab('rooms')}>Rooms</button>
        <button className={`tab ${tab === 'sim' ? 'active' : ''}`} onClick={() => setTab('sim')}>Simulator</button>
      </nav>

      {tab === 'transfer' && (
        <main className="shell">
          <div className="col">
            <div className="drop-hint">
              <div className="drop-hint-text">
                <b>Drag &amp; drop a file anywhere</b>
                <span>The tracker forwards it to the selected peer, which stores it in <span className="mono">library/</span> and shares it with the room.</span>
              </div>
              <select className="select" value={dropPeerId} onChange={(event) => chooseDropPeer(event.target.value)}>
                <option value="">Choose a peer…</option>
                {state.peers.map((peer) => (
                  <option key={peer.id} value={peer.id}>
                    {peer.name}{peer.relayOnly ? ' · relay' : ''}
                  </option>
                ))}
              </select>
            </div>
            <RequestsPanel state={state} onDecide={decide} />
            <section className="panel">
              <div className="panel-head">
                <div>
                  <div className="panel-title">Files in this room</div>
                  <div className="panel-sub">Announced with HMAC-SHA256 signed manifests · chunked with FastCDC</div>
                </div>
                <div className="panel-actions">
                  {state.peers.length > 0 && (
                    <select
                      className="select"
                      defaultValue=""
                      onChange={(event) => {
                        const value = event.target.value;
                        if (!value) return;
                        const [peerId, size] = value.split('|');
                        seedDemo(peerId, Number(size));
                        event.target.value = '';
                      }}
                    >
                      <option value="">Seed demo dataset…</option>
                      {state.peers.map((peer) => (
                        <option key={`${peer.id}-32`} value={`${peer.id}|32`}>{peer.name} · 32 MB</option>
                      ))}
                      {state.peers.slice(0, 1).map((peer) => (
                        <option key={`${peer.id}-64`} value={`${peer.id}|64`}>{peer.name} · 64 MB</option>
                      ))}
                    </select>
                  )}
                </div>
              </div>
              <div className="panel-body flush">
                {state.files.length === 0 ? (
                  <div className="empty">
                    No files shared yet. Seed a demo dataset above, or drop a file into a peer's
                    <span className="mono"> library/</span> folder and share it from the Simulator tab.
                  </div>
                ) : (
                  <div className="file-list">
                    {state.files.map((file) => {
                      const receivers = leechersFor(file);
                      return (
                        <div className="file-card" key={file.fileId}>
                          <div className="file-icon"><FileGlyph /></div>
                          <div style={{ minWidth: 0 }}>
                            <div className="file-name truncate">{file.name}</div>
                            <div className="file-sub">
                              <span className="mono">{fmtBytes(file.size)}</span>
                              <span>·</span>
                              <span className="mono">{file.chunkCount} chunks</span>
                              <span>·</span>
                              <span>{file.chunker}</span>
                              <span>·</span>
                              <span className="row" style={{ gap: 6 }}>
                                <span className="seeder-dots">
                                  {file.seeders.slice(0, 6).map((id) => <i key={id} />)}
                                </span>
                                {file.seeders.length} seeder{file.seeders.length === 1 ? '' : 's'} / {file.holders} holder{file.holders === 1 ? '' : 's'}
                              </span>
                            </div>
                            {(Number(file.version) > 1 || file.parentName || file.renamedFrom) && (
                              <div className="file-sub">
                                <LineageNote file={file} />
                              </div>
                            )}
                            {file.superseded && (
                              <div className="tiny muted">A newer version of this file is in the room.</div>
                            )}
                          </div>
                          <div className="file-actions">
                            <select
                              className="select"
                              defaultValue=""
                              onChange={(event) => {
                                if (event.target.value) send(file, event.target.value);
                                event.target.value = '';
                              }}
                              disabled={receivers.length === 0}
                            >
                              <option value="">Send to peer…</option>
                              {receivers.map((peer) => (
                                <option key={peer.id} value={peer.id}>
                                  {peer.name} ({(peer.files && peer.files[file.fileId] ? peer.files[file.fileId].length : 0)}/{file.chunkCount})
                                </option>
                              ))}
                            </select>
                            <button className="btn sm" onClick={() => send(file, null)} disabled={receivers.length === 0}>
                              Send to all leechers
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div>
                  <div className="panel-title">Transfers</div>
                  <div className="panel-sub">Live chunk progress · which seeder is feeding which receiver</div>
                </div>
                <div className="panel-actions">
                  <span className="pill cyan">{running.length} active</span>
                </div>
              </div>
              <div className="panel-body flush">
                {state.jobs.length === 0 ? (
                  <div className="empty">Nothing has been sent yet in this room.</div>
                ) : (
                  <div className="xfer-list">
                    {[...running, ...finished].slice(0, 10).map((job) => (
                      <TransferCard
                        key={job.id}
                        job={job}
                        selected={selectedJob && selectedJob.id === job.id}
                        onSelect={setSelectedJobId}
                      />
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>

          <aside className="rail">
            <section className="panel">
              <div className="panel-head">
                <div className="panel-title">Transfer lane</div>
                {selectedJob && <span className={`status-pill ${selectedJob.status === 'completed' ? 'done' : 'running'}`}>{selectedJob.status}</span>}
              </div>
              <div className="panel-body">
                <RouteFlow job={selectedJob} peers={state.peers} />
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div className="panel-title">Chunk feed</div>
                <div className="panel-sub">{(state.packets || []).length} in the last 12 s</div>
              </div>
              <div className="feed">
                {(state.packets || []).slice(-22).reverse().map((packet) => (
                  <div className="feed-item" key={packet.id}>
                    <span className="feed-time">{fmtClock(packet.at).slice(0, 8)}</span>
                    <span className="feed-text">
                      <b>{shortName(packet.fromName, 14)}</b> → <b>{shortName(packetName(state.peers, packet.to), 14)}</b>
                      <span className="muted"> · chunk #{packet.index ?? '–'} · {fmtBytes(packet.size)} · </span>
                      <span style={{ color: packet.via === 'relay' ? 'var(--violet)' : 'var(--cyan)' }}>{packet.via || 'direct'}</span>
                    </span>
                  </div>
                ))}
                {(!state.packets || state.packets.length === 0) && (
                  <div className="empty">No chunk traffic in the last 12 seconds.</div>
                )}
              </div>
            </section>

            <section className="panel">
              <div className="panel-head"><div className="panel-title">Peers online</div></div>
              <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {state.peers.map((peer) => (
                  <div className="row" key={peer.id} style={{ gap: 10 }}>
                    <span className={`dot ${healthTone(peer)}`} />
                    <span className="truncate" style={{ minWidth: 0 }}>{shortName(peer.name, 20)}</span>
                    <span className="spacer" />
                    {peer.relayOnly ? <span className="pill violet">relay</span> : null}
                    <span className="mono tiny muted">{peer.chunksHeld || 0} ch</span>
                    <span className={`pill ${healthTone(peer)}`}>{Number(peer.sScore || 0).toFixed(0)}</span>
                  </div>
                ))}
                {state.peers.length === 0 && <div className="empty">No peers.</div>}
              </div>
            </section>
          </aside>
        </main>
      )}

      {tab === 'network' && (
        <main className="shell single">
          <div className="col">
            <section className="panel">
              <div className="panel-head">
                <div>
                  <div className="panel-title">Swarm map</div>
                  <div className="panel-sub">Cyan beams are direct TCP chunks, violet beams are relay fallback</div>
                </div>
                <div className="panel-actions"><span className="pill">{state.mode}</span></div>
              </div>
              <div className="panel-body flush">
                <TopologyGraph
                  peers={state.peers}
                  packets={state.packets || []}
                  selectedId={selectedPeerId}
                  onSelect={setSelectedPeerId}
                  mode={state.mode}
                  port={state.port || 4000}
                />
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div className="panel-title">Peers</div>
                <div className="panel-sub">S-Score = speed / hardware / reciprocity / load, with a battery penalty</div>
              </div>
              <div className="panel-body flush">
                <PeerTable peers={state.peers} selectedId={selectedPeerId} onSelect={setSelectedPeerId} />
              </div>
            </section>

            {selectedPeer && (
              <section className="panel">
                <div className="panel-head">
                  <div className="panel-title">{selectedPeer.name}</div>
                  <div className="panel-sub mono">{selectedPeer.id}</div>
                </div>
                <div className="panel-body" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 18 }}>
                  <dl className="kv">
                    <dt>Endpoint</dt><dd>{selectedPeer.address}:{selectedPeer.port}</dd>
                    <dt>Mode</dt><dd>{selectedPeer.isVirtual ? 'virtual' : 'physical'}</dd>
                    <dt>S-Score</dt><dd>{Number(selectedPeer.sScore || 0).toFixed(2)}</dd>
                    <dt>Health</dt><dd>{selectedPeer.health ? selectedPeer.health.reason : '–'}</dd>
                    <dt>RTT</dt><dd>{selectedPeer.rttMs == null ? '–' : `${selectedPeer.rttMs} ms`}</dd>
                    <dt>Chunks held</dt><dd>{selectedPeer.chunksHeld || 0}</dd>
                  </dl>
                  <dl className="kv">
                    <dt>CPU / RAM</dt><dd>{selectedPeer.vitals ? `${Math.round(selectedPeer.vitals.cpuPercent)}% / ${Math.round(selectedPeer.vitals.ramPercent)}%` : '–'}</dd>
                    <dt>Battery</dt><dd>{selectedPeer.vitals && selectedPeer.vitals.hasBattery ? `${Math.round(selectedPeer.vitals.batteryPercent)}%` : 'AC'}</dd>
                    <dt>Uploaded</dt><dd>{fmtBytes(selectedPeer.totals && selectedPeer.totals.uploadedBytes)}</dd>
                    <dt>Downloaded</dt><dd>{fmtBytes(selectedPeer.totals && selectedPeer.totals.downloadedBytes)}</dd>
                    <dt>Sim link</dt><dd>{selectedPeer.sim ? `${selectedPeer.sim.latencyMs || 0} ms · ${Math.round((selectedPeer.sim.bandwidthKBps || 0) / 1024)} MB/s · ${selectedPeer.sim.corruptPercent || 0}% corrupt` : '–'}</dd>
                    <dt>Library</dt><dd>{(selectedPeer.library || []).length} file(s)</dd>
                  </dl>
                </div>
                <div className="panel-body" style={{ paddingTop: 0 }}>
                  <div className="row wrap" style={{ gap: 10, alignItems: 'center' }}>
                    <span className="label">Incoming files</span>
                    <select
                      className="select"
                      value={selectedPeer.approvalPolicy || 'auto'}
                      onChange={(event) => setApproval(selectedPeer.id, event.target.value)}
                    >
                      <option value="auto">Accept automatically</option>
                      <option value="ask">Ask me first</option>
                    </select>
                    <span className="tiny muted">
                      {(selectedPeer.trustedSenders || []).length} trusted sender(s)
                    </span>
                  </div>
                </div>
                {(selectedPeer.library || []).length > 0 && (
                  <div className="panel-body" style={{ paddingTop: 0 }}>
                    <div className="row wrap" style={{ gap: 8 }}>
                      {(selectedPeer.library || []).map((entry) => (
                        <button key={entry.name} className="pill solid" onClick={() => shareFrom(selectedPeer.id, entry.name)}>
                          Share {entry.name} ({fmtBytes(entry.size)})
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}
          </div>
        </main>
      )}

      {tab === 'rooms' && (
        <main className="shell single">
          <div className="col">
            <RoomsPanel state={state} pin={pin} api={api} onEnter={enterRoom} notify={notify} />
            <VirtualPcs state={state} api={api} notify={notify} />
            <VersionHistory state={state} peers={state.peers} onSend={send} />
          </div>
        </main>
      )}

      {tab === 'sim' && (
        <main className="shell single">
          <div className="col">
            <Simulator state={state} api={api} notify={notify} />
          </div>
        </main>
      )}

      <Toast notice={notice} onClose={() => setNotice(null)} />
    </div>
  );
}
