import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { Wrench } from 'lucide-react';
import type { DispatchTicket, HandoffPacket, StateSnapshot, Vendor } from '../types';
import { REEFER_LIMIT_F } from '../lib/workflow';
import {
  arrowHead,
  buildScene,
  milepostTicks,
  milepostX,
  mpLabel,
  offsetCurve,
  projectMilepost,
  railY,
  relocationFrom,
  riverY,
  roadY,
  sampleCurve,
  segmentFor,
  toPath,
  unitTitle,
  vendorLabel,
  vendorMeta,
  type MapFrame,
  type Pt,
  type Rect,
  type Segment,
} from '../mapScene';

function useSize<T extends HTMLElement>(): [RefObject<T | null>, { w: number; h: number }] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width && r.height) setSize({ w: Math.round(r.width), h: Math.round(r.height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

function isAssigned(v: Vendor, ticket: DispatchTicket | null): boolean {
  return ticket ? ticket.vendorId === v.id : v.selected === true;
}

function box(r: Rect): CSSProperties {
  return { left: r.x, top: r.y, width: r.w, height: r.h };
}

function at(p: Pt): CSSProperties {
  return { left: p.x, top: p.y };
}

const REEFER = (t: number) => `Reefer ${t > 0 ? '+' : t < 0 ? '−' : ''}${Math.abs(t)}°F`;

function issueShort(issue: string | null | undefined): string | null {
  if (!issue) return null;
  const parts = issue.split('_and_').map((p) => p.replace(/_/g, ' '));
  const text = parts.join(' + ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/* ------------------------------------------------------------------ */
/* Cartography                                                         */
/* ------------------------------------------------------------------ */

function bandBelow(fn: (x: number) => number, w: number, h: number): string {
  const pts = sampleCurve(fn, -20, w + 20, 10);
  return `${toPath(pts)}L${w + 20} ${h + 20}L-20 ${h + 20}Z`;
}

function bandAbove(fn: (x: number) => number, w: number): string {
  const pts = sampleCurve(fn, -20, w + 20, 10);
  return `${toPath(pts)}L${w + 20} -20L-20 -20Z`;
}

/** Deterministic block pattern for a built-up area. */
function townBlocks(cx: number, cy: number, rx: number, ry: number, seed: number): Rect[] {
  const out: Rect[] = [];
  const cell = 9;
  for (let gx = -rx; gx <= rx; gx += cell) {
    for (let gy = -ry; gy <= ry; gy += cell) {
      const d = (gx * gx) / (rx * rx) + (gy * gy) / (ry * ry);
      const n = Math.abs(Math.sin(gx * 12.9898 + gy * 78.233 + seed) * 43758.5453) % 1;
      if (d > 1 || (d > 0.55 && n < 0.45) || n < 0.08) continue;
      out.push({ x: cx + gx, y: cy + gy, w: cell - 2, h: cell - 2 });
    }
  }
  return out;
}

function lakePath(cx: number, cy: number): string {
  // Lake McConaughy: long, narrow and fattest at the Kingsley Dam end.
  return [
    `M${cx - 92} ${cy - 6}`,
    `C${cx - 70} ${cy - 22} ${cx - 34} ${cy - 20} ${cx - 6} ${cy - 24}`,
    `C${cx + 24} ${cy - 28} ${cx + 52} ${cy - 30} ${cx + 74} ${cy - 18}`,
    `C${cx + 90} ${cy - 9} ${cx + 88} ${cy + 10} ${cx + 70} ${cy + 14}`,
    `C${cx + 44} ${cy + 20} ${cx + 18} ${cy + 6} ${cx - 10} ${cy + 6}`,
    `C${cx - 40} ${cy + 6} ${cx - 72} ${cy + 12} ${cx - 92} ${cy - 6}Z`,
  ].join('');
}

function InterstateShield({ x, y }: { x: number; y: number }) {
  return (
    <g className="shield-i" transform={`translate(${x - 12}, ${y - 13})`}>
      <path d="M2 2C6 3.5 9 3.5 12 1.5C15 3.5 18 3.5 22 2L23.5 8C24.5 16 19 22 12 25C5 22-0.5 16 0.5 8Z" className="shield-i-white" />
      <path d="M3.4 3.6C7 4.8 9.6 4.6 12 3.2C14.4 4.6 17 4.8 20.6 3.6L21.6 8.2H2.4Z" className="shield-i-red" />
      <path d="M2.3 9.4H21.7C22.1 16 17.8 20.6 12 23.4C6.2 20.6 1.9 16 2.3 9.4Z" className="shield-i-blue" />
      <text x="12" y="19.2" textAnchor="middle" className="shield-i-text">
        80
      </text>
    </g>
  );
}

function Cartography({ f }: { f: MapFrame }) {
  const { width: w, height: h } = f;
  const road = (x: number) => roadY(x, f);
  const river = (x: number) => riverY(x, f);
  const rail = (x: number) => railY(x, f);

  return useMemo(() => {
    const roadPts = sampleCurve(road, -30, w + 30, 4);
    const riverPts = sampleCurve(river, -30, w + 30, 4);
    const braid = sampleCurve((x) => river(x) + 7 + 4 * Math.sin(x / 23), -30, w + 30, 4);
    const railPts = sampleCurve(rail, -30, w + 30, 6);
    const us30 = offsetCurve(railPts, 9);
    const grid = f.pxPerMile * 2;
    const gridXs: number[] = [];
    for (let x = f.x0 - Math.ceil(f.x0 / grid) * grid; x <= w; x += grid) gridXs.push(x);
    const gridYs: number[] = [];
    for (let y = f.cy - Math.ceil(f.cy / grid) * grid; y <= h; y += grid) gridYs.push(y);
    const { startMp, endMp, interchanges, countyLine, lake: water, yard } = f.segment;
    const countyXs: number[] = [];
    for (let mp = startMp - 18; mp <= endMp + 12; mp += 6) {
      if (!interchanges.some((ix) => Math.abs(ix.mp - mp) < 2)) countyXs.push(f.x0 + (mp - startMp) * f.pxPerMile);
    }
    const north = [0, 1, 2, 3, 4].map((k) => (x: number) => road(x) - 168 - k * 30 + (10 + k * 2) * Math.sin(x / (150 + k * 20) + k * 1.7));
    const south = [0, 1, 2, 3, 4, 5].map((k) => (x: number) => road(x) + 112 + k * 32 + (9 + k * 2) * Math.sin(x / (170 + k * 15) + k * 1.1));
    const lakeAnchor = milepostX(water.mp, f);
    const lake = { x: lakeAnchor + 18 * water.scale, y: rail(lakeAnchor) - 74 * Math.max(0.8, water.scale) };
    const countyLineX = milepostX(countyLine.mp, f);
    const towns = interchanges.map((ix, i) => {
      const x = milepostX(ix.mp, f);
      const big = ix.town === 'North Platte';
      const cy = rail(x) - (big ? 14 : 8);
      return { ...ix, x, cy, rx: big ? 52 : 26, ry: big ? 30 : 16, blocks: townBlocks(x, cy, big ? 52 : 26, big ? 30 : 16, i * 7.3) };
    });
    // A rail yard is drawn 112 px wide on the west map, wherever that map puts it.
    const yardX = yard ? milepostX(yard.mp, f) : 0;
    const yardFrom = yardX - f.pxPerMile * 7.5;
    const yardTo = yardX - f.pxPerMile * 1.5;
    const yardBase = sampleCurve(rail, yardFrom, yardTo, 6);
    const riverLabelFrom = milepostX(f.segment.riverLabelMp, f);
    const riverLabel = sampleCurve(river, riverLabelFrom, riverLabelFrom + 130, 6);

    return (
      <g className="carto">
        <rect x={0} y={0} width={w} height={h} className="land" />
        {north.map((fn, k) => (
          <path key={`nb${k}`} d={bandAbove(fn, w)} className="relief" />
        ))}
        {south.map((fn, k) => (
          <path key={`sb${k}`} d={bandBelow(fn, w, h)} className="relief" />
        ))}
        {[...north, ...south].map((fn, k) => (
          <path key={`c${k}`} d={toPath(sampleCurve(fn, -20, w + 20, 10))} className={k % 2 ? 'contour minor' : 'contour'} />
        ))}
        <path d={toPath(riverPts)} className="valley-outer" />
        <path d={toPath(riverPts)} className="valley" />

        <g className="sections">
          {gridXs.map((x) => (
            <line key={`gx${x}`} x1={x} x2={x} y1={0} y2={h} />
          ))}
          {gridYs.map((y) => (
            <line key={`gy${y}`} x1={0} x2={w} y1={y} y2={y} />
          ))}
        </g>
        <g className="county-roads">
          {countyXs.map((x) => (
            <path key={`cr${x}`} d={`M${x} 0V${h}`} />
          ))}
          {[f.cy + 150, f.cy - 210].map((y) => (
            <path key={`ce${y}`} d={`M0 ${y}H${w}`} />
          ))}
        </g>
        <path d={`M${countyLineX} 0V${h}`} className="county-line" />
        <text x={countyLineX - 12} y={f.bottom - 28} textAnchor="end" className="county-label">
          {countyLine.west}
        </text>
        <text x={countyLineX + 12} y={f.bottom - 28} className="county-label">
          {countyLine.east}
        </text>

        <path
          d={lakePath(lake.x, lake.y)}
          className="lake"
          transform={`translate(${lake.x} ${lake.y}) scale(${water.scale}) translate(${-lake.x} ${-lake.y})`}
        />
        <text x={lakeAnchor + 12 * water.scale} y={lake.y - 34 * Math.max(0.6, water.scale)} className="water-label">
          {water.name}
        </text>

        <path d={toPath(braid)} className="river braid" />
        <path d={toPath(riverPts)} className="river" />
        <path id="yl-river-label" d={toPath(riverLabel)} fill="none" stroke="none" />
        <text className="water-label" dy={-8}>
          <textPath href="#yl-river-label">Platte River</textPath>
        </text>

        {towns.map((t) => (
          <g key={t.town} className="town">
            {t.blocks.map((b, i) => (
              <rect key={i} x={b.x} y={b.y} width={b.w} height={b.h} rx={1} />
            ))}
          </g>
        ))}

        <g className="rail-yard">
          {yard && [-6, -3, 3, 6].map((d) => <path key={d} d={toPath(offsetCurve(yardBase, d))} />)}
        </g>
        <path d={toPath(railPts)} className="rail-ties" />
        <path d={toPath(railPts)} className="rail" />
        <path d={toPath(us30)} className="us-road casing" />
        <path d={toPath(us30)} className="us-road" />
        {yard && (
          <text x={(yardFrom + yardTo) / 2} y={rail((yardFrom + yardTo) / 2) + 17} textAnchor="middle" className="poi-label">
            {yard.name}
          </text>
        )}

        {towns.map((t) => {
          const x = t.x;
          const pts = sampleCurve((y) => x + 5 * Math.sin(y / 90), -10, h + 10, 10).map((p) => ({ x: p.y, y: p.x }));
          return (
            <g key={`sr${t.town}`}>
              <path d={toPath(pts)} className="state-road casing" />
              <path d={toPath(pts)} className="state-road" />
            </g>
          );
        })}

        <path d={toPath(roadPts)} className="i80 casing" />
        <path d={toPath(roadPts)} className="i80 fill" />
        <path d={toPath(roadPts)} className="i80 median" />

        {towns.map((t) => {
          const p = projectMilepost(t.mp, f);
          return (
            <g key={`ix${t.mp}`} className="interchange">
              <path d={`M${p.x} ${p.y - 11}L${p.x + 13} ${p.y}L${p.x} ${p.y + 11}L${p.x - 13} ${p.y}Z`} className="ramp casing" />
              <path d={`M${p.x} ${p.y - 11}L${p.x + 13} ${p.y}L${p.x} ${p.y + 11}L${p.x - 13} ${p.y}Z`} className="ramp" />
              <rect x={p.x - 2.5} y={p.y - 9} width={5} height={18} rx={1} className="overpass" />
            </g>
          );
        })}

        {towns.map((t) => (
          <text
            key={`tl${t.town}`}
            x={t.x}
            y={t.cy - t.ry - 10}
            textAnchor="middle"
            className={t.town === 'North Platte' ? 'town-label big' : 'town-label'}
          >
            {t.town}
          </text>
        ))}

        <g className="ticks">
          {milepostTicks(f.segment).map(({ mp, major }) => {
            const p = projectMilepost(mp, f);
            return <line key={mp} x1={p.x} x2={p.x} y1={p.y + 7} y2={p.y + (major ? 12 : 9.5)} className={major ? 'major' : undefined} />;
          })}
        </g>

        {f.segment.shields.map((mp) => (
          <InterstateShield key={mp} x={milepostX(mp, f)} y={road(milepostX(mp, f))} />
        ))}
      </g>
    );
    // The frame is fully determined by the viewport size and the segment.
  }, [f.width, f.height, f.segment]);
}

/* ------------------------------------------------------------------ */
/* Map                                                                 */
/* ------------------------------------------------------------------ */

type Preview = { milepost: number; vendors: Vendor[] } | null;

/** True once the call itself says where the truck is. */
function isLocated(snapshot: StateSnapshot | null): boolean {
  return Boolean(snapshot?.state.verified || snapshot?.activeTicket || snapshot?.state.locationReported);
}

/** A call that knows its location pins the map there; otherwise the selected shift decides the stretch shown. */
export function viewSegment(snapshot: StateSnapshot | null, preview: Preview): Segment {
  if (!isLocated(snapshot) && preview) return segmentFor(preview.milepost);
  return segmentFor(snapshot?.activeTicket?.milepost ?? snapshot?.state.milepost ?? 142);
}

interface Props {
  snapshot: StateSnapshot | null;
  handoff: HandoffPacket | null;
  /** The selected shift's vendors and milepost, shown until a call verifies a unit. */
  preview?: Preview;
  /** "Watch Live Calls": the banner above the map says what is being followed. */
  watching?: boolean;
}

/** A vendor's plate after it was offered the job: what it says now instead of distance and ETA. */
function offerNotes(snapshot: StateSnapshot | null, ticket: DispatchTicket | null): Map<string, { text: string; tone: string }> {
  const notes = new Map<string, { text: string; tone: string }>();
  if (!ticket?.vendorStatus) return notes;
  for (const offer of snapshot?.vendorOffers ?? []) {
    if (offer.ticketId !== ticket.ticketId || offer.vendorId === ticket.vendorId) continue;
    if (offer.status === 'superseded') notes.set(offer.vendorId, { text: `Rev ${offer.rev} cancelled`, tone: 'void' });
    if (offer.status === 'declined') notes.set(offer.vendorId, { text: `Declined Rev ${offer.rev}`, tone: 'void' });
  }
  if (ticket.vendorStatus === 'accepted') {
    notes.set(ticket.vendorId, { text: `Accepted · ETA ${ticket.etaMin} min`, tone: 'accepted' });
  } else if (ticket.vendorStatus === 'declined') {
    notes.set(ticket.vendorId, { text: `Declined Rev ${ticket.rev}`, tone: 'void' });
  } else {
    notes.set(ticket.vendorId, { text: `Awaiting accept · ${ticket.etaMin} min`, tone: 'pending' });
  }
  return notes;
}

export function CorridorMap({ snapshot, handoff, preview = null, watching = false }: Props) {
  const [ref, size] = useSize<HTMLDivElement>();
  const ticket = snapshot?.activeTicket ?? null;
  const unit = snapshot?.unit ?? null;
  const state = snapshot?.state;
  const segment = viewSegment(snapshot, preview);
  const live = Boolean(state?.verified || snapshot?.activeTicket);
  // Before a call verifies, the server still ranks from the default milepost, so show the shift's own vendors.
  const vendors = (!live && preview && segmentFor(preview.milepost) === segment ? preview.vendors : snapshot?.vendors) ?? [];

  const hasIncident = Boolean(ticket || state?.issueType);
  const showUnit = Boolean(unit || state?.unitId || hasIncident);
  const unitMp = ticket?.milepost ?? (isLocated(snapshot) ? state?.milepost : preview?.milepost) ?? state?.milepost ?? 142;
  const direction = (ticket?.direction ?? state?.direction ?? unit?.direction ?? 'EB').toUpperCase();
  const handoffActive = Boolean(handoff || state?.handoffTriggered);
  const reading = state?.reeferTempF ?? null;
  const reefer = reading ?? unit?.reeferTempF ?? null;
  const breach = reading !== null && reading >= REEFER_LIMIT_F;
  const issue = issueShort(ticket?.issueType ?? state?.issueType);
  // A reefer-only fault with a live reading reads better as one phrase than "Reefer · Reefer +42°F".
  const alarm = reading !== null && (issue === null || issue === 'Reefer');
  const sub = handoffActive
    ? 'Supervisor handoff in progress'
    : (alarm
        ? REEFER(reading).replace('Reefer', 'Reefer alarm')
        : [issue, reefer !== null ? REEFER(reefer) : null].filter(Boolean).join(' · ')) || 'Location reported';

  const assigned = vendors.find((v) => isAssigned(v, ticket)) ?? null;
  const etaMin = ticket?.etaMin ?? (assigned ? assigned.liveEtaMin : null);
  const notes = offerNotes(snapshot, ticket);
  const standing = ticket?.vendorStatus ?? null;
  // A check mark once the vendor has confirmed the time.
  const etaText =
    ticket && etaMin !== null && standing !== 'declined' ? `${etaMin} min${standing === 'accepted' ? ' ✓' : ''}` : null;
  const noteKey = [...notes].map(([id, note]) => `${id}:${note.text}`).join('|');
  const ghostMp = ticket && showUnit ? relocationFrom(snapshot?.revisions ?? [], unitMp) : null;

  const scene = useMemo(
    () =>
      buildScene({
        segment,
        width: size.w,
        height: size.h,
        unit: showUnit
          ? { mp: unitMp, direction, title: unitTitle(unit?.unitId ?? state?.unitId), chip: mpLabel(unitMp, direction), sub }
          : null,
        ghostMp,
        vendors: vendors.map((v) => ({
          id: v.id,
          name: vendorLabel(v),
          meta: notes.get(v.id)?.text ?? vendorMeta(v),
          mp: v.milepost,
          assigned: Boolean(ticket) && isAssigned(v, ticket),
        })),
        etaText,
      }),
    [segment, size.w, size.h, showUnit, unitMp, direction, unit?.unitId, state?.unitId, sub, ghostMp, vendors, ticket, etaText, noteKey],
  );

  const f = scene.frame;
  const routeD = scene.route ? toPath(scene.route) : '';

  return (
    <div className="map" ref={ref} aria-label={`I-80 Nebraska corridor map, milepost ${segment.startMp} to ${segment.endMp}`}>
      <svg className="map-svg" width={f.width} height={f.height} viewBox={`0 0 ${f.width} ${f.height}`} role="img" aria-hidden="true">
        {/* Keyed by segment, so a shift change slides the new stretch of highway into place. */}
        <g key={segment.id} className="pan-in">
          <Cartography f={f} />
        </g>

        {scene.vendors.map((v) => {
          const lx = Math.min(v.plate.x + v.plate.w - 12, Math.max(v.plate.x + 12, v.pin.x));
          return (
            <path
              key={`lead-${v.id}`}
              d={`M${v.pin.x} ${v.pin.y + 10}L${v.pin.x} ${v.pin.y + 16}L${lx} ${v.plate.y - 4}L${lx} ${v.plate.y}`}
              className={v.assigned ? 'leader on' : 'leader'}
            />
          );
        })}
        {scene.vendors.map((v) => {
          const road = projectMilepost(v.mp, f);
          return <path key={`yard-${v.id}`} d={`M${road.x} ${road.y + 6}L${v.pin.x} ${v.pin.y - 8}`} className="yard-road" />;
        })}

        {scene.exits.map((e) => (
          <g key={e.mp} className="exit-tab" transform={`translate(${e.rect.x}, ${e.rect.y})`}>
            <rect width={e.rect.w} height={e.rect.h} rx={3.5} />
            <text x={e.rect.w / 2} y={12} textAnchor="middle">
              {e.text}
            </text>
          </g>
        ))}
        {/* A label under the booked vendor's drive-up leg would be struck through by it. */}
        {scene.ticks.filter((t) => !scene.route || Math.abs(t.at.x - scene.route[0].x) > 12).map((t) => (
          <text key={t.mp} x={t.at.x} y={t.at.y} textAnchor="middle" className="tick-label">
            {t.mp}
          </text>
        ))}

        {scene.ghost && (
          <g key={`ghost-${ghostMp}-${unitMp}`} className="trail">
            <path d={toPath(scene.ghost.trail)} className="trail-casing" pathLength={1} />
            <path d={toPath(scene.ghost.trail)} className="trail-line" pathLength={1} />
            <line
              x1={scene.ghost.trail[0].x}
              x2={scene.ghost.trail[0].x}
              y1={scene.ghost.trail[0].y - 4}
              y2={scene.ghost.trail[0].y + 4}
              className="trail-start"
            />
            <path d={arrowHead(scene.ghost.trail)} className="trail-head" />
          </g>
        )}

        {routeD && (
          <g key={`route-${assigned?.id}-${unitMp}`} className={`route${standing === 'awaiting_acceptance' ? ' pending' : ''}`}>
            <path d={routeD} className="route-casing" pathLength={1} />
            <path d={routeD} className="route-line" pathLength={1} />
            <path d={routeD} className="route-flow" />
          </g>
        )}

        {scene.unit && (
          <line
            x1={scene.unit.pin.x}
            x2={scene.unit.pin.x}
            y1={scene.unit.callout.y + scene.unit.callout.h}
            y2={scene.unit.pin.y - 9}
            className="unit-stem"
          />
        )}
      </svg>

      <div className="markers">
        {scene.vendors.map((v) => (
          <div key={`pin-${v.id}`} className={`vendor-pin${v.assigned ? ' on' : ''}`} style={at(v.pin)}>
            <Wrench size={11} strokeWidth={2.4} />
          </div>
        ))}
        {scene.vendors.map((v) => (
          <div
            key={`plate-${v.id}`}
            className={`vendor-plate${v.assigned ? ' on' : ''}${notes.has(v.id) ? ` ${notes.get(v.id)!.tone}` : ''}`}
            style={box(v.plate)}
          >
            <span className="vendor-name" title={vendors.find((x) => x.id === v.id)?.name}>
              {v.name}
            </span>
            <span className="vendor-meta">{v.meta}</span>
          </div>
        ))}

        {scene.ghost && (
          <>
            <div className="ghost-pin" style={at(scene.ghost.pin)} />
            <div className="ghost-chip" style={box(scene.ghost.chip)}>
              <span className="ghost-dot" />
              {scene.ghost.text}
            </div>
          </>
        )}

        {scene.eta && etaText && (
          <div key={`eta-${etaText}`} className={`eta-pill${standing === 'accepted' ? ' accepted' : ''}`} style={box(scene.eta)}>
            <span className="eta-live" />
            {etaText}
          </div>
        )}

        {scene.unit && (
          <>
            <div className={`beacon${hasIncident ? ' live' : ''}${handoffActive ? ' alert' : ''}`} style={at(scene.unit.pin)}>
              {hasIncident && <span className="beacon-ring" />}
              {ghostMp !== null && <span className="beacon-ring late" />}
              <span className="beacon-core" />
            </div>
            <div
              className={`unit-callout${handoffActive ? ' alert' : breach ? ' breach' : ''}`}
              style={
                {
                  ...box(scene.unit.callout),
                  '--caret': `${Math.min(scene.unit.callout.w - 16, Math.max(16, scene.unit.pin.x - scene.unit.callout.x))}px`,
                } as CSSProperties
              }
            >
              <span className="callout-line">
                <span className="callout-title">{unitTitle(unit?.unitId ?? state?.unitId)}</span>
                <span className="callout-mp">{mpLabel(unitMp, direction)}</span>
              </span>
              <span className="callout-sub">{sub}</span>
            </div>
          </>
        )}

        {!showUnit && !watching && (
          <div className="map-hint" style={{ left: (f.x0 + f.x1) / 2, top: f.cy - 150 }}>
            <span className="map-hint-dot" />
            {snapshot ? 'No active incident. Answer the line to take a driver call.' : 'Console offline. Waiting for the dispatch server.'}
          </div>
        )}
      </div>

      <div className="map-legend" aria-hidden="true">
        <span className="lg">
          <span className="lg-unit" /> Stranded unit
        </span>
        <span className="lg">
          <span className="lg-vendor" /> Service vendor
        </span>
        <span className="lg">
          <span className="lg-route" /> Dispatch route
        </span>
        <span className="lg-scale">
          <span className="scale-bar" style={{ width: Math.round(f.pxPerMile * 5) }} />
          <span className="mono">5 mi</span>
        </span>
      </div>
    </div>
  );
}
