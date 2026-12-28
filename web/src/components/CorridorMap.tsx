import { useEffect, useRef, useState, type RefObject } from 'react';
import type { DispatchTicket, FleetUnit, HandoffPacket, StateSnapshot, TicketRevision, Vendor } from '../types';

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

/* ------------------------------------------------------------------ */
/* Text metrics and callout layout                                     */
/* ------------------------------------------------------------------ */

/** Conservative advance widths: 11px Plex Sans 600 and 9.5px Plex Mono (0.6em). */
export const NAME_FONT = { css: '600 11px "IBM Plex Sans", "Helvetica Neue", Arial, sans-serif', charW: 6.7 };
export const META_FONT = { css: '400 9.5px "IBM Plex Mono", ui-monospace, Menlo, monospace', charW: 5.8 };

let measureCtx: CanvasRenderingContext2D | null | undefined;

/** Text width in px. Uses canvas metrics when available, never less than the estimate. */
export function textWidth(text: string, font: { css: string; charW: number }): number {
  const estimate = text.length * font.charW;
  if (measureCtx === undefined) {
    try {
      measureCtx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
    } catch {
      measureCtx = null;
    }
  }
  if (!measureCtx) return estimate;
  measureCtx.font = font.css;
  return Math.max(estimate, measureCtx.measureText(text).width);
}

export const PLATE_PAD_X = 8;

/** Plate width that fits every line in full, so labels never need an ellipsis. */
export function plateWidth(name: string, meta: string): number {
  const content = Math.max(textWidth(name, NAME_FONT), textWidth(meta, META_FONT));
  return Math.ceil(content + PLATE_PAD_X * 2 + 6);
}

export function vendorLabel(v: Pick<Vendor, 'name' | 'shortName'>): string {
  return v.shortName || v.name;
}

export function vendorMeta(v: Pick<Vendor, 'milepost' | 'liveEtaMin'>): string {
  return `MP ${v.milepost} · ETA ${v.liveEtaMin} MIN`;
}

export interface TagSlot {
  id: string;
  x: number;
  width: number;
}

/**
 * Places callouts as close to their anchors as possible without overlap. A forward pass
 * resolves collisions, a backward pass pulls tags inside `maxX`, and a final forward pass
 * restores `minX` and the gaps.
 */
export function layoutTags(
  items: { id: string; x: number; width?: number }[],
  tagWidth: number,
  gap = 6,
  maxX = Infinity,
  minX = -Infinity,
): TagSlot[] {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const widths = sorted.map((item) => item.width ?? tagWidth);
  const lefts = sorted.map((item, i) => item.x - widths[i] / 2);
  for (let i = 0; i < lefts.length; i += 1) {
    lefts[i] = Math.max(lefts[i], i === 0 ? minX : lefts[i - 1] + widths[i - 1] + gap);
  }
  for (let i = lefts.length - 1; i >= 0; i -= 1) {
    lefts[i] = Math.min(lefts[i], i === lefts.length - 1 ? maxX - widths[i] : lefts[i + 1] - gap - widths[i]);
  }
  for (let i = 0; i < lefts.length; i += 1) {
    lefts[i] = Math.max(lefts[i], i === 0 ? minX : lefts[i - 1] + widths[i - 1] + gap);
  }
  return sorted.map((item, i) => ({ id: item.id, x: lefts[i], width: widths[i] }));
}

const RELOCATION = /^milepost:\s*(\d+(?:\.\d+)?)\s*(?:->|→)\s*(\d+(?:\.\d+)?)$/;

/** The milepost the unit moved from in the most recent relocation that ends at `currentMp`. */
export function relocationFrom(revisions: Pick<TicketRevision, 'rev' | 'changes'>[], currentMp: number): number | null {
  const latestFirst = [...revisions].sort((a, b) => b.rev - a.rev);
  for (const revision of latestFirst) {
    for (const change of revision.changes) {
      const m = RELOCATION.exec(change.trim());
      if (m) return Number(m[2]) === currentMp && Number(m[1]) !== currentMp ? Number(m[1]) : null;
    }
  }
  return null;
}

/** Centers a label on the span [a, b] when it fits, otherwise sets it outside the `a` end. */
export function spanLabelX(a: number, b: number, labelW: number, margin = 6): { x: number; anchor: 'middle' | 'start' | 'end' } {
  if (Math.abs(b - a) >= labelW + margin * 2) return { x: (a + b) / 2, anchor: 'middle' };
  return a <= b ? { x: a - margin, anchor: 'end' } : { x: a + margin, anchor: 'start' };
}

/** Centers the ETA pill on the route but keeps it clear of the unit marker. */
export function etaPillX(vendorX: number, unitX: number, pillW: number, left: number, right: number, clear = 10): number {
  const mid = (vendorX + unitX) / 2;
  const cx = vendorX <= unitX ? Math.min(mid, unitX - clear - pillW / 2) : Math.max(mid, unitX + clear + pillW / 2);
  return Math.min(right - pillW / 2, Math.max(left + pillW / 2, cx));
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
const TAG_Y = 146;
const TAG_H = 38;
const UNIT_TAG_Y = 46;
const UNIT_TAG_H = 34;
const DIM_Y = 88;
const PILL_H = 14;
const NOTCH = 8;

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
  const oppositeLaneY = direction === 'WB' ? LANE_EB : LANE_WB;
  const unitX = projectMilepost(unitMp, width);
  const unitLabel = unit?.unitId ?? state?.unitId ?? 'UNKNOWN UNIT';
  const mpLabel = `MP ${unitMp.toFixed(unitMp % 1 ? 1 : 0)} ${direction}`;
  const reefer = unit?.reeferTempF ?? null;

  const left = projectMilepost(CORRIDOR_START_MP, width);
  const right = projectMilepost(CORRIDOR_END_MP, width);

  const assigned = vendors.find((v) => isAssigned(v, ticket)) ?? null;
  const assignedX = assigned ? projectMilepost(assigned.milepost, width) : null;
  const plates = vendors.map((v) => ({
    id: v.id,
    x: projectMilepost(v.milepost, width),
    width: plateWidth(vendorLabel(v), vendorMeta(v)),
  }));
  const slots = layoutTags(plates, 0, 8, width - 4, 4);
  const slotFor = (id: string) => slots.find((s) => s.id === id) ?? { id, x: 0, width: 0 };

  const routeShown = Boolean(assigned && assignedX !== null && showUnit && Math.abs(assignedX - unitX) > 1);
  const etaMin = ticket?.etaMin ?? assigned?.liveEtaMin ?? null;
  const etaText = etaMin !== null ? `ETA ${etaMin} MIN` : '';
  const pillW = Math.ceil(textWidth(etaText, META_FONT)) + 22;
  const pillX = assignedX !== null ? etaPillX(assignedX, unitX, pillW, left, right) : 0;

  const ghostMp = ticket && showUnit ? relocationFrom(snapshot?.revisions ?? [], unitMp) : null;
  const ghostX = ghostMp !== null ? projectMilepost(ghostMp, width) : null;
  const ghostText = ghostMp !== null ? `MP ${ghostMp} → MP ${unitMp}` : '';
  const ghostLabelW = Math.ceil(textWidth(ghostText, META_FONT)) + 10;
  const ghostLabel = ghostX !== null ? spanLabelX(ghostX, unitX, ghostLabelW) : null;
  const ghostPlateX = ghostLabel
    ? ghostLabel.anchor === 'middle'
      ? ghostLabel.x - ghostLabelW / 2
      : ghostLabel.anchor === 'end'
        ? ghostLabel.x - ghostLabelW
        : ghostLabel.x
    : 0;

  const unitTagW = (reefer !== null ? 142 : 92) + (hasIncident ? NOTCH : 0);
  const flipTag = unitX > width - unitTagW - 12;
  const tagOffset = flipTag ? -(unitTagW - 10) : -10;
  // The swallowtail notch sits on the plate edge away from the pole.
  const flagPath = flipTag
    ? `M0 0H${unitTagW}V${UNIT_TAG_H}H0L${NOTCH} ${UNIT_TAG_H / 2}Z`
    : `M0 0H${unitTagW}L${unitTagW - NOTCH} ${UNIT_TAG_H / 2}L${unitTagW} ${UNIT_TAG_H}H0Z`;
  const textX = flipTag && hasIncident ? NOTCH + 8 : 8;

  const handoffActive = Boolean(handoff || state?.handoffTriggered);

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
          <marker id="yl-dim" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M0 0L8 4L0 8Z" fill="#525866" />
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

        {/* Relocation ghost: where the driver first reported, dimensioned to the amended milepost */}
        {ghostX !== null && ghostLabel && (
          <g key={`ghost-${ghostMp}-${unitMp}`} className="ghost" aria-label={ghostText}>
            <line x1={ghostX} x2={ghostX} y1={DIM_Y - 4} y2={ROAD_TOP} className="ghost-tick" />
            <line x1={ghostX} x2={unitX} y1={DIM_Y} y2={DIM_Y} className="ghost-dim" markerEnd="url(#yl-dim)" />
            <circle cx={ghostX} cy={laneY} r={4.5} className="ghost-dot" />
            <rect x={ghostPlateX} y={DIM_Y - 6} width={ghostLabelW} height={12} className="ghost-plate" />
            <text x={ghostLabel.x + (ghostLabel.anchor === 'end' ? -5 : ghostLabel.anchor === 'start' ? 5 : 0)} y={DIM_Y + 3.5} textAnchor={ghostLabel.anchor} className="ghost-text">
              {ghostText}
            </text>
          </g>
        )}

        {/* Dispatch route */}
        {routeShown && assignedX !== null && assigned && (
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
          const slot = slotFor(v.id);
          const on = isAssigned(v, ticket);
          return (
            <g key={v.id} className={on ? 'vendor on' : 'vendor'}>
              <path d={`M${x} ${ROAD_BOTTOM - 4} l5 5 l-5 5 l-5 -5Z`} className="vendor-node" />
              <path d={`M${x} ${ROAD_BOTTOM + 10} V${TAG_Y} H${slot.x + slot.width / 2}`} className="vendor-stem" />
              <g transform={`translate(${slot.x}, ${TAG_Y})`}>
                <rect width={slot.width} height={TAG_H} className="vendor-tag" />
                {on && <rect x={slot.width - 10} y={4} width={6} height={6} className="vendor-mark" />}
                <text x={PLATE_PAD_X} y={15} className="vendor-name">
                  {vendorLabel(v)}
                  <title>{v.name}</title>
                </text>
                <text x={PLATE_PAD_X} y={30} className="vendor-meta">
                  {vendorMeta(v)}
                </text>
              </g>
            </g>
          );
        })}

        {/* Live ETA over the route vector */}
        {routeShown && etaText && (
          <g key={`eta-${etaMin}`} className="eta-pill" transform={`translate(${pillX - pillW / 2}, ${oppositeLaneY - PILL_H / 2})`}>
            <rect width={pillW} height={PILL_H} rx={PILL_H / 2} className="eta-pill-body" />
            <circle cx={8} cy={PILL_H / 2} r={2.5} className="eta-pill-live" />
            <text x={14} y={10} className="eta-pill-text">
              {etaText}
            </text>
          </g>
        )}

        {/* Stranded unit with milepost flag */}
        {showUnit && (
          <g className={hasIncident ? 'unit live' : 'unit'} style={{ transform: `translate(${unitX}px, 0px)` }}>
            {hasIncident && <circle cx={0} cy={laneY} r={7} className="unit-pulse" />}
            <circle cx={0} cy={laneY} r={4.5} className="unit-dot" />
            <line x1={0} x2={0} y1={laneY - 6} y2={UNIT_TAG_Y + UNIT_TAG_H} className="unit-stem" />
            <g transform={`translate(${tagOffset}, ${UNIT_TAG_Y})`}>
              {hasIncident ? (
                <path d={flagPath} className="unit-flag" />
              ) : (
                <rect width={unitTagW} height={UNIT_TAG_H} className="unit-tag" />
              )}
              <text x={textX} y={14} className={hasIncident ? 'unit-flag-mp' : 'unit-id'}>
                {hasIncident ? mpLabel : unitLabel}
              </text>
              <text x={textX} y={27} className={hasIncident ? 'unit-flag-id' : 'unit-mp'}>
                {hasIncident ? unitLabel : mpLabel}
              </text>
              {reefer !== null && (
                <g transform={`translate(${textX + 84}, 7)`}>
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
