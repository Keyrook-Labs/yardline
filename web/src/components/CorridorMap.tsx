import { useEffect, useRef, useState, type RefObject } from 'react';
import type { DispatchTicket, FleetUnit, HandoffPacket, StateSnapshot, Vendor } from '../types';

export const CORRIDOR_START_MP = 120;
export const CORRIDOR_END_MP = 170;
export const MAP_HEIGHT = 190;
export const MAP_PAD_X = 40;

export interface Interchange {
  mp: number;
  name: string;
}

export const INTERCHANGES: readonly Interchange[] = [
  { mp: 126, name: 'Ogallala' },
  { mp: 158, name: 'North Platte' },
  { mp: 167, name: 'Gothenburg' },
];

/** Projects a milepost to an x coordinate on a strip of `width` px; clamps to the corridor. */
export function projectMilepost(mp: number, width: number, padX = MAP_PAD_X): number {
  const span = CORRIDOR_END_MP - CORRIDOR_START_MP;
  const clamped = Math.min(CORRIDOR_END_MP, Math.max(CORRIDOR_START_MP, mp));
  const usable = Math.max(0, width - padX * 2);
  return padX + ((clamped - CORRIDOR_START_MP) / span) * usable;
}

/** Major ticks every 5 miles, minor every mile. */
export function milepostTicks(): { mp: number; major: boolean }[] {
  const out: { mp: number; major: boolean }[] = [];
  for (let mp = CORRIDOR_START_MP; mp <= CORRIDOR_END_MP; mp += 1) out.push({ mp, major: mp % 5 === 0 });
  return out;
}

export interface TagSlot {
  id: string;
  x: number;
}

/** Greedy left-to-right placement so vendor tags never overlap. */
export function layoutTags(items: { id: string; x: number }[], tagWidth: number, gap = 6, maxX = Infinity): TagSlot[] {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const out: TagSlot[] = [];
  let cursor = -Infinity;
  for (const item of sorted) {
    let left = Math.max(item.x - tagWidth / 2, cursor + gap);
    left = Math.min(left, maxX - tagWidth);
    out.push({ id: item.id, x: left });
    cursor = left + tagWidth;
  }
  return out;
}

function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(860);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) setWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

const ROAD_TOP = 96;
const ROAD_BOTTOM = 124;
const LANE_EB = 117;
const LANE_WB = 103;
const TAG_W = 138;

interface Props {
  snapshot: StateSnapshot | null;
  handoff: HandoffPacket | null;
}

function isAssigned(v: Vendor, ticket: DispatchTicket | null): boolean {
  return ticket ? ticket.vendorId === v.id : v.selected === true;
}

export function CorridorMap({ snapshot, handoff }: Props) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const ticket = snapshot?.activeTicket ?? null;
  const unit: FleetUnit | null = snapshot?.unit ?? null;
  const state = snapshot?.state;
  const vendors = snapshot?.vendors ?? [];

  const hasIncident = Boolean(ticket || state?.issueType);
  const showUnit = Boolean(unit || state?.unitId || hasIncident);
  const unitMp = ticket?.milepost ?? state?.milepost ?? unit?.milepost ?? 142;
  const direction = (ticket?.direction ?? state?.direction ?? unit?.direction ?? 'EB').toUpperCase();
  const laneY = direction === 'WB' ? LANE_WB : LANE_EB;
  const unitX = projectMilepost(unitMp, width);
  const unitLabel = unit?.unitId ?? state?.unitId ?? 'UNKNOWN UNIT';
  const reefer = unit?.reeferTempF ?? null;

  const assigned = vendors.find((v) => isAssigned(v, ticket)) ?? null;
  const assignedX = assigned ? projectMilepost(assigned.milepost, width) : null;
  const slots = layoutTags(
    vendors.map((v) => ({ id: v.id, x: projectMilepost(v.milepost, width) })),
    TAG_W,
    6,
    width - 4,
  );
  const slotFor = (id: string) => slots.find((s) => s.id === id)?.x ?? 0;

  const handoffActive = Boolean(handoff || state?.handoffTriggered);
  const left = projectMilepost(CORRIDOR_START_MP, width);
  const right = projectMilepost(CORRIDOR_END_MP, width);

  return (
    <div className="corridor" ref={ref}>
      <svg
        className="corridor-svg"
        width={width}
        height={MAP_HEIGHT}
        viewBox={`0 0 ${width} ${MAP_HEIGHT}`}
        role="img"
        aria-label={`I-80 corridor, milepost ${CORRIDOR_START_MP} to ${CORRIDOR_END_MP}`}
      >
        <defs>
          <pattern id="yl-grid" width="16" height="16" patternUnits="userSpaceOnUse">
            <path d="M16 0H0V16" fill="none" stroke="rgba(22,24,28,0.045)" strokeWidth="1" />
          </pattern>
          <marker id="yl-arrow" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L8 4L0 8Z" fill="#e8541e" />
          </marker>
        </defs>
        <rect x="0" y="0" width={width} height={MAP_HEIGHT} fill="url(#yl-grid)" />

        {/* Interchanges */}
        {INTERCHANGES.map((ix) => {
          const x = projectMilepost(ix.mp, width);
          return (
            <g key={ix.name} className="ix">
              <line x1={x} x2={x} y1={36} y2={ROAD_TOP} className="ix-stem" />
              <text x={x} y={18} textAnchor="middle" className="ix-name">
                {ix.name.toUpperCase()}
              </text>
              <text x={x} y={30} textAnchor="middle" className="ix-exit">
                EXIT {ix.mp}
              </text>
              <rect x={x - 5} y={ROAD_TOP - 5} width={10} height={10} className="ix-node" />
            </g>
          );
        })}

        {/* Carriageways */}
        <rect x={left} y={ROAD_TOP} width={right - left} height={ROAD_BOTTOM - ROAD_TOP} className="road" />
        <line x1={left} x2={right} y1={ROAD_TOP} y2={ROAD_TOP} className="road-edge" />
        <line x1={left} x2={right} y1={ROAD_BOTTOM} y2={ROAD_BOTTOM} className="road-edge" />
        <line x1={left} x2={right} y1={(ROAD_TOP + ROAD_BOTTOM) / 2} y2={(ROAD_TOP + ROAD_BOTTOM) / 2} className="road-median" />
        <text x={left} y={ROAD_TOP - 8} className="road-dir">
          ← WB · CHEYENNE
        </text>
        <text x={right} y={ROAD_TOP - 8} textAnchor="end" className="road-dir">
          LINCOLN · EB →
        </text>
        <g className="shield" transform={`translate(${left + 6}, ${ROAD_TOP + 4})`}>
          <rect width="30" height="20" rx="2" />
          <text x="15" y="14" textAnchor="middle">
            I-80
          </text>
        </g>

        {/* Milepost ticks */}
        {milepostTicks().map(({ mp, major }) => {
          const x = projectMilepost(mp, width);
          return (
            <g key={mp}>
              <line x1={x} x2={x} y1={ROAD_BOTTOM + 2} y2={ROAD_BOTTOM + (major ? 9 : 5)} className={major ? 'tick major' : 'tick'} />
              {major && (
                <text x={x} y={ROAD_BOTTOM + 20} textAnchor="middle" className="tick-label">
                  {mp}
                </text>
              )}
            </g>
          );
        })}

        {/* Dispatch route */}
        {assigned && assignedX !== null && showUnit && Math.abs(assignedX - unitX) > 1 && (
          <g key={`${assigned.id}-${unitMp}`} className="route">
            <line x1={assignedX} x2={unitX} y1={laneY} y2={laneY} className="route-base" />
            <line
              x1={assignedX}
              x2={unitX + (assignedX < unitX ? -9 : 9)}
              y1={laneY}
              y2={laneY}
              className="route-flow"
              markerEnd="url(#yl-arrow)"
            />
          </g>
        )}

        {/* Vendors */}
        {vendors.map((v) => {
          const x = projectMilepost(v.milepost, width);
          const tagX = slotFor(v.id);
          const on = isAssigned(v, ticket);
          return (
            <g key={v.id} className={on ? 'vendor on' : 'vendor'}>
              <path d={`M${x} ${ROAD_BOTTOM - 4} l5 5 l-5 5 l-5 -5Z`} className="vendor-node" />
              <path d={`M${x} ${ROAD_BOTTOM + 10} V146 H${tagX + TAG_W / 2}`} className="vendor-stem" />
              <g transform={`translate(${tagX}, 146)`}>
                <rect width={TAG_W} height={38} className="vendor-tag" />
                <text x={7} y={14} className="vendor-name">
                  {v.name.length > 22 ? `${v.name.slice(0, 21)}…` : v.name}
                </text>
                <text x={7} y={29} className="vendor-meta">
                  MP {v.milepost} · ETA {v.liveEtaMin}m{on ? ' ✓' : ''}
                </text>
              </g>
            </g>
          );
        })}

        {/* Stranded unit */}
        {showUnit && (
          <g className={hasIncident ? 'unit live' : 'unit'} style={{ transform: `translate(${unitX}px, 0px)` }}>
            {hasIncident && <circle cx={0} cy={laneY} r={7} className="unit-pulse" />}
            <circle cx={0} cy={laneY} r={4.5} className="unit-dot" />
            <line x1={0} x2={0} y1={laneY - 6} y2={80} className="unit-stem" />
            <g transform={`translate(${unitX > width - 150 ? -132 : -10}, 46)`}>
              <rect width={reefer !== null ? 142 : 92} height={34} className="unit-tag" />
              <text x={8} y={14} className="unit-id">
                {unitLabel}
              </text>
              <text x={8} y={27} className="unit-mp">
                MP {unitMp.toFixed(unitMp % 1 ? 1 : 0)} {direction}
              </text>
              {reefer !== null && (
                <g transform="translate(92, 7)">
                  <rect width={44} height={20} className="reefer-badge" />
                  <text x={22} y={14} textAnchor="middle" className="reefer-text">
                    {reefer > 0 ? '+' : ''}
                    {reefer}°F
                  </text>
                </g>
              )}
            </g>
          </g>
        )}

        {/* North arrow */}
        <g className="north" transform={`translate(${width - 22}, 44)`}>
          <path d="M0 -12 L6 6 L0 2 L-6 6Z" />
          <text x="0" y="20" textAnchor="middle">
            N
          </text>
        </g>
      </svg>

      {!showUnit && (
        <div className="corridor-hint mono">
          {snapshot ? 'NO ACTIVE INCIDENT · AWAITING CALLER LOCATION' : 'CONSOLE OFFLINE · NO CORRIDOR DATA'}
        </div>
      )}

      {handoffActive && (
        <div className="corridor-escalation" role="alert">
          <span className="esc-key">WARM HANDOFF</span>
          <span>Supervisor transfer in progress</span>
          {handoff && (
            <span className="mono">
              {handoff.severity} · {handoff.reason}
              {handoff.ticketId ? ` · ${handoff.ticketId}` : ''}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
