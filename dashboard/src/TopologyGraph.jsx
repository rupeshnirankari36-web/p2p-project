import React, { useMemo } from 'react';

/**
 * TopologyGraph.jsx
 * ------------------------------------------------------------------
 * Live SVG swarm graph: the tracker sits in the centre, every peer
 * orbits it. Health rings are colour coded from the real S-Score, and
 * every served chunk renders a glowing packet beam travelling from the
 * seeder to the leecher (AES-256-GCM ciphertext in flight).
 */

const HEALTH_COLORS = {
  green: '#3ddc84',
  amber: '#ffb020',
  red: '#ff5470',
};

const VIA_COLORS = {
  direct: '#54e0ff',
  relay: '#c084fc',
};

function shortName(name) {
  const text = String(name || '');
  if (text.length <= 12) return text;
  return `${text.slice(0, 11)}…`;
}

export default function TopologyGraph({ peers = [], packets = [], selectedId, onSelect, mode, port = 4000 }) {
  const width = 920;
  const height = 600;
  const centerX = width / 2;
  const centerY = height / 2 - 10;
  const radius = 200;

  const positions = useMemo(() => {
    const map = new Map();
    const count = Math.max(1, peers.length);
    peers.forEach((peer, index) => {
      const angle = -Math.PI / 2 + (index * 2 * Math.PI) / count;
      map.set(peer.id, {
        x: centerX + radius * Math.cos(angle),
        y: centerY + radius * Math.sin(angle),
        angle,
      });
    });
    return map;
  }, [peers, centerX, centerY]);

  const beams = packets.filter((p) => positions.has(p.from) && positions.has(p.to));

  return (
    <div className="topology">
      <svg viewBox={`0 0 ${width} ${height}`} className="topology-svg" role="img" aria-label="Live P2P swarm topology">
        <defs>
          <filter id="glow" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur stdDeviation="4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <radialGradient id="trackerFill" cx="50%" cy="40%" r="70%">
            <stop offset="0%" stopColor="#2a4a86" />
            <stop offset="100%" stopColor="#111a2e" />
          </radialGradient>
        </defs>

        {/* tracker <-> peer links */}
        {peers.map((peer) => {
          const pos = positions.get(peer.id);
          if (!pos) return null;
          const dead = peer.status !== 'online';
          return (
            <line
              key={`link-${peer.id}`}
              x1={centerX}
              y1={centerY}
              x2={pos.x}
              y2={pos.y}
              stroke={dead ? 'rgba(255,84,112,0.18)' : 'rgba(110,168,255,0.18)'}
              strokeWidth={dead ? 1 : 1.5}
              strokeDasharray={dead ? '3 6' : '6 4'}
            />
          );
        })}

        {/* animated packet beams: seeder -> leecher */}
        {beams.map((packet) => {
          const from = positions.get(packet.from);
          const to = positions.get(packet.to);
          if (!from || !to) return null;
          const color = VIA_COLORS[packet.via] || VIA_COLORS.direct;
          const path = `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
          return (
            <g key={`pkt-${packet.id}`}>
              <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke={color} strokeOpacity="0.22" strokeWidth="1.5" />
              <circle r={5} fill={color} filter="url(#glow)" opacity="0.95">
                <animateMotion dur="0.9s" repeatCount="1" fill="freeze" path={path} />
                <animate attributeName="opacity" values="0;1;1;0" dur="0.9s" repeatCount="1" fill="freeze" />
              </circle>
            </g>
          );
        })}

        {/* tracker node */}
        <g className="tracker-node">
          <circle cx={centerX} cy={centerY} r={48} fill="url(#trackerFill)" stroke="#6ea8ff" strokeWidth={2} />
          <circle cx={centerX} cy={centerY} r={56} fill="none" stroke="rgba(110,168,255,0.3)" strokeWidth={1}>
            <animate attributeName="r" values="56;64;56" dur="3s" repeatCount="indefinite" />
            <animate attributeName="opacity" values="0.6;0.15;0.6" dur="3s" repeatCount="indefinite" />
          </circle>
          <text x={centerX} y={centerY - 6} textAnchor="middle" fontSize="11" fill="#cfe0ff" letterSpacing="1.5">
            TRACKER
          </text>
          <text x={centerX} y={centerY + 10} textAnchor="middle" fontSize="10" fill="#7f96bd">
            :{port}
          </text>
          <text x={centerX} y={centerY + 24} textAnchor="middle" fontSize="9" fill="#5f7089">
            {mode || 'physical'}
          </text>
        </g>

        {/* peers */}
        {peers.map((peer) => {
          const pos = positions.get(peer.id);
          if (!pos) return null;
          const health = (peer.health && peer.health.state) || 'amber';
          const color = HEALTH_COLORS[health] || HEALTH_COLORS.amber;
          const selected = peer.id === selectedId;
          const killed = peer.sim && peer.sim.killed;
          const battery = peer.vitals && peer.vitals.hasBattery ? `${peer.vitals.batteryPercent}%` : 'AC';
          const label = peer.isVirtual ? 'virtual' : 'physical';
          return (
            <g
              key={peer.id}
              className={`peer-node ${selected ? 'selected' : ''} ${killed ? 'killed' : ''}`}
              onClick={() => onSelect && onSelect(peer.id)}
              tabIndex={0}
              role="button"
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') onSelect && onSelect(peer.id);
              }}
            >
              {selected && (
                <circle cx={pos.x} cy={pos.y} r={41} fill="none" stroke="#6ea8ff" strokeWidth={1.5} strokeDasharray="4 4" />
              )}
              <circle
                cx={pos.x}
                cy={pos.y}
                r={28}
                fill={killed ? '#1c1220' : '#101826'}
                stroke={color}
                strokeWidth={3}
                strokeDasharray={killed ? '4 4' : 'none'}
              />
              <circle cx={pos.x} cy={pos.y} r={28} fill="none" stroke={color} strokeOpacity="0.35" strokeWidth="1">
                <animate attributeName="r" values="28;34;28" dur="2.6s" repeatCount="indefinite" />
                <animate attributeName="stroke-opacity" values="0.35;0.05;0.35" dur="2.6s" repeatCount="indefinite" />
              </circle>
              <text x={pos.x} y={pos.y - 2} textAnchor="middle" fontSize="11" fill={color} fontWeight="600">
                {peer.sScore !== undefined ? peer.sScore.toFixed(0) : '–'}
              </text>
              <text x={pos.x} y={pos.y + 12} textAnchor="middle" fontSize="8" fill="#7f96bd">
                {battery}
              </text>
              <text x={pos.x} y={pos.y + 46} textAnchor="middle" fontSize="11" fill="#dbe6f7">
                {shortName(peer.name)}
              </text>
              <text x={pos.x} y={pos.y + 60} textAnchor="middle" fontSize="9" fill="#5f7089">
                {label} · {peer.chunksHeld || 0} chunks
              </text>
              {killed && (
                <text x={pos.x} y={pos.y - 36} textAnchor="middle" fontSize="9" fill="#ff5470" fontWeight="700">
                  UNPLUGGED
                </text>
              )}
            </g>
          );
        })}

        {peers.length === 0 && (
          <text x={centerX} y={centerY + 110} textAnchor="middle" fontSize="13" fill="#5f7089">
            No peers registered yet — start the Virtual Lab or a peer node.
          </text>
        )}
      </svg>

      <div className="topology-legend">
        <span><i className="dot green" /> S ≥ 70</span>
        <span><i className="dot amber" /> 40 ≤ S &lt; 70</span>
        <span><i className="dot red" /> S &lt; 40 / low battery</span>
        <span><i className="dot cyan" /> direct TCP chunk</span>
        <span><i className="dot purple" /> tracker WS relay</span>
      </div>
    </div>
  );
}
