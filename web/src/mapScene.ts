// Pure geometry for the full-bleed I-80 corridor map. Everything here is deterministic so the
// renderer and the tests share one source of truth for placement and collision rules.
import type { TicketRevision, Vendor } from './types';

export const CORRIDOR_START_MP = 120;
export const CORRIDOR_END_MP = 170;

/** The floating dispatch dock: 390px wide, inset 16px from the viewport edge. */
export const DOCK_INSET = 16;
export const DOCK_WIDTH = 390;
export const DOCK_RIGHT = DOCK_INSET + DOCK_WIDTH;
/** No interactive map element may start left of this x. */
export const MAP_CLEAR_LEFT = DOCK_RIGHT + 16;
/** Height reserved for the floating top-right control bar. */
export const TOP_CLEAR = 76;
/** Height reserved for the legend and scale bar. */
export const BOTTOM_CLEAR = 64;
/** Lateral offset of each carriageway from the centerline. EB runs on the south side. */
export const LANE_OFFSET = 4;

export interface Pt {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Interchange {
  mp: number;
  town: string;
  route: string;
}

export const INTERCHANGES: readonly Interchange[] = [
  { mp: 126, town: 'Ogallala', route: '61' },
  { mp: 158, town: 'North Platte', route: '83' },
  { mp: 167, town: 'Gothenburg', route: '47' },
];

/** One map window on I-80 with its own landmarks. The geography is stylized, not surveyed. */
export interface Segment {
  id: 'west' | 'east';
  startMp: number;
  endMp: number;
  interchanges: readonly Interchange[];
  countyLine: { mp: number; west: string; east: string };
  shields: readonly number[];
  lake: { name: string; mp: number; scale: number };
  riverLabelMp: number;
  yard: { name: string; mp: number } | null;
}

export const WEST_SEGMENT: Segment = {
  id: 'west',
  startMp: CORRIDOR_START_MP,
  endMp: CORRIDOR_END_MP,
  interchanges: INTERCHANGES,
  countyLine: { mp: 137.5, west: 'Keith County', east: 'Lincoln County' },
  shields: [121.8, 163.3],
  lake: { name: 'Lake McConaughy', mp: 126, scale: 1 },
  riverLabelMp: 147,
  yard: { name: 'Bailey Yard', mp: 158 },
};

export const EAST_SEGMENT: Segment = {
  id: 'east',
  startMp: 170,
  endMp: 200,
  interchanges: [
    { mp: 173, town: 'Brady', route: '92' },
    { mp: 186, town: 'Gothenburg', route: '47' },
    { mp: 196, town: 'Cozad', route: '21' },
  ],
  countyLine: { mp: 178, west: 'Lincoln County', east: 'Dawson County' },
  shields: [171.8, 198],
  lake: { name: 'Lake Helen', mp: 184, scale: 0.42 },
  riverLabelMp: 188,
  yard: null,
};

export function segmentFor(mp: number): Segment {
  return mp > WEST_SEGMENT.endMp ? EAST_SEGMENT : WEST_SEGMENT;
}

/** The town whose interchange is within 4 miles, if any. */
export function placeNear(mp: number): string | null {
  const near = segmentFor(mp).interchanges.find((ix) => Math.abs(ix.mp - mp) <= 4);
  return near ? `${near.town}, NE` : null;
}

export interface MapFrame {
  segment: Segment;
  width: number;
  height: number;
  /** x of the segment's first and last mileposts. */
  x0: number;
  x1: number;
  cy: number;
  pxPerMile: number;
  /** Bounds every marker must stay inside. */
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function mapFrame(width: number, height: number, segment: Segment = WEST_SEGMENT): MapFrame {
  const x0 = MAP_CLEAR_LEFT + 40;
  const x1 = Math.max(x0 + 240, width - 72);
  return {
    segment,
    width,
    height,
    x0,
    x1,
    cy: Math.round(height * 0.5),
    pxPerMile: (x1 - x0) / (segment.endMp - segment.startMp),
    left: MAP_CLEAR_LEFT,
    right: width - 16,
    top: TOP_CLEAR,
    bottom: height - BOTTOM_CLEAR,
  };
}

/* ------------------------------------------------------------------ */
/* Terrain curves                                                      */
/* ------------------------------------------------------------------ */

/** I-80 centerline. Gentle sweeps, never steeper than about 12 degrees. */
export function roadY(x: number, f: Pick<MapFrame, 'cy'>): number {
  return f.cy + 30 * Math.sin(x / 300 + 0.4) + 9 * Math.sin(x / 130 + 2.2);
}

/** Platte River main channel, meandering north of the interstate without touching it. */
export function riverY(x: number, f: Pick<MapFrame, 'cy'>): number {
  return roadY(x, f) - 60 + 20 * Math.sin(x / 83 + 0.7) + 8 * Math.sin(x / 37);
}

/** Union Pacific main line, with US-30 running alongside it. */
export function railY(x: number, f: Pick<MapFrame, 'cy'>): number {
  return roadY(x, f) - 116 + 6 * Math.sin(x / 200);
}

export function milepostX(mp: number, f: Pick<MapFrame, 'x0' | 'x1' | 'segment'>): number {
  const { startMp, endMp } = f.segment;
  const clamped = Math.min(endMp, Math.max(startMp, mp));
  return f.x0 + ((clamped - startMp) / (endMp - startMp)) * (f.x1 - f.x0);
}

/** Projects a milepost onto the interstate centerline; clamps to the corridor. */
export function projectMilepost(mp: number, f: MapFrame): Pt {
  const x = milepostX(mp, f);
  return { x, y: roadY(x, f) };
}

export function sampleCurve(fn: (x: number) => number, from: number, to: number, step = 5): Pt[] {
  const out: Pt[] = [];
  const dir = to >= from ? 1 : -1;
  const n = Math.max(1, Math.ceil(Math.abs(to - from) / step));
  for (let i = 0; i <= n; i += 1) {
    const x = from + (dir * Math.abs(to - from) * i) / n;
    out.push({ x, y: fn(x) });
  }
  return out;
}

/** Offsets a polyline along its normal; positive `d` moves south when the line runs east. */
export function offsetCurve(points: Pt[], d: number): Pt[] {
  return points.map((p, i) => {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(points.length - 1, i + 1)];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const sign = dx >= 0 ? 1 : -1;
    return { x: p.x - (sign * d * dy) / len, y: p.y + (sign * d * dx) / len };
  });
}

export function toPath(points: Pt[]): string {
  return points.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join('');
}

/** Triangle capping a polyline, pointing the way it travels. */
export function arrowHead(points: Pt[], size = 8): string {
  if (points.length < 2) return '';
  const tip = points[points.length - 1];
  const from = points[points.length - 2];
  const len = Math.hypot(tip.x - from.x, tip.y - from.y) || 1;
  const ux = (tip.x - from.x) / len;
  const uy = (tip.y - from.y) / len;
  const base = { x: tip.x - ux * size, y: tip.y - uy * size };
  const half = size * 0.6;
  return `${toPath([tip, { x: base.x - uy * half, y: base.y + ux * half }, { x: base.x + uy * half, y: base.y - ux * half }])}Z`;
}

/** Major ticks every 5 miles, minor every mile. */
export function milepostTicks(segment: Segment = WEST_SEGMENT): { mp: number; major: boolean }[] {
  const out: { mp: number; major: boolean }[] = [];
  for (let mp = segment.startMp; mp <= segment.endMp; mp += 1) out.push({ mp, major: mp % 5 === 0 });
  return out;
}

/* ------------------------------------------------------------------ */
/* Text metrics                                                        */
/* ------------------------------------------------------------------ */

export interface FontSpec {
  css: string;
  /** Conservative per-character advance used when canvas metrics are unavailable. */
  charW: number;
}

const SANS = 'Inter, "SF Pro Text", -apple-system, "Segoe UI", system-ui, sans-serif';
const MONO = '"IBM Plex Mono", ui-monospace, "SF Mono", Menlo, monospace';

export const TITLE_FONT: FontSpec = { css: `650 14px ${SANS}`, charW: 8.4 };
export const NAME_FONT: FontSpec = { css: `600 13px ${SANS}`, charW: 7.7 };
export const BODY_FONT: FontSpec = { css: `500 12px ${SANS}`, charW: 7.0 };
export const META_FONT: FontSpec = { css: `500 11px ${MONO}`, charW: 6.7 };
export const TAB_FONT: FontSpec = { css: `600 10.5px ${SANS}`, charW: 6.6 };

let measureCtx: CanvasRenderingContext2D | null | undefined;

/** Text width in px. Uses canvas metrics when available, never less than the estimate. */
export function textWidth(text: string, font: FontSpec): number {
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

/* ------------------------------------------------------------------ */
/* Labels                                                              */
/* ------------------------------------------------------------------ */

export const PLATE_PAD_X = 12;
export const PLATE_H = 48;
export const CALLOUT_PAD_X = 14;
export const CALLOUT_H = 52;
export const MP_CHIP_PAD = 14;
export const CHIP_H = 24;
export const ETA_H = 26;

/** Plate width that fits every line in full, so labels never need an ellipsis. */
export function plateWidth(name: string, meta: string): number {
  return Math.ceil(Math.max(textWidth(name, NAME_FONT), textWidth(meta, META_FONT)) + PLATE_PAD_X * 2);
}

export function vendorLabel(v: Pick<Vendor, 'name' | 'shortName'>): string {
  return v.shortName || v.name;
}

export function vendorMeta(v: Pick<Vendor, 'milepost' | 'liveEtaMin'> & { distanceMiles?: number }): string {
  const dist = v.distanceMiles !== undefined && Number.isFinite(v.distanceMiles) ? ` · ${v.distanceMiles} mi` : '';
  return `MP ${v.milepost}${dist} · ${v.liveEtaMin} min`;
}

/** "UNIT-418" -> "Unit 418". */
export function unitTitle(unitId: string | null | undefined): string {
  if (!unitId) return 'Unknown unit';
  const m = /^unit[-\s]?(.+)$/i.exec(unitId.trim());
  return m ? `Unit ${m[1]}` : unitId;
}

export function mpLabel(mp: number, direction: string): string {
  return `MP ${mp % 1 ? mp.toFixed(1) : mp} ${direction.toUpperCase()}`;
}

export function calloutWidth(title: string, chip: string, sub: string): number {
  const line1 = textWidth(title, TITLE_FONT) + 8 + textWidth(chip, META_FONT) + MP_CHIP_PAD;
  return Math.ceil(Math.max(line1, textWidth(sub, BODY_FONT)) + CALLOUT_PAD_X * 2);
}

export function chipWidth(text: string): number {
  return Math.ceil(textWidth(text, META_FONT) + 26);
}

export function etaWidth(text: string): number {
  return Math.ceil(textWidth(text, NAME_FONT) + 32);
}

export function exitTabWidth(text: string): number {
  return Math.ceil(textWidth(text, TAB_FONT) + 12);
}

/* ------------------------------------------------------------------ */
/* Layout primitives                                                   */
/* ------------------------------------------------------------------ */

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

export function overlaps(a: Rect, b: Rect, gap = 0): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

export function inside(r: Rect, f: Pick<MapFrame, 'left' | 'right' | 'top' | 'bottom'>): boolean {
  return r.x >= f.left - 1e-6 && r.x + r.w <= f.right + 1e-6 && r.y >= f.top - 1e-6 && r.y + r.h <= f.bottom + 1e-6;
}

function around(p: Pt, r: number): Rect {
  return { x: p.x - r, y: p.y - r, w: r * 2, h: r * 2 };
}

function clampX(x: number, w: number, f: MapFrame): number {
  return Math.min(f.right - w, Math.max(f.left, x));
}

/** First candidate inside the frame that clears every obstacle by `gap`. */
function firstFree(candidates: Rect[], obstacles: Rect[], f: MapFrame, gap = 6): Rect | null {
  return candidates.find((c) => inside(c, f) && obstacles.every((o) => !overlaps(c, o, gap))) ?? null;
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

/* ------------------------------------------------------------------ */
/* Scene                                                               */
/* ------------------------------------------------------------------ */

export interface ExitTab {
  mp: number;
  text: string;
  node: Pt;
  rect: Rect;
}

export function exitTabs(f: MapFrame): ExitTab[] {
  return f.segment.interchanges.map((ix) => {
    const node = projectMilepost(ix.mp, f);
    const text = `Exit ${ix.mp}`;
    const w = exitTabWidth(text);
    return { mp: ix.mp, text, node, rect: { x: node.x + 12, y: node.y - 34, w, h: 17 } };
  });
}

/** Label boxes for the major milepost numbers printed under the south shoulder. */
export function tickLabels(f: MapFrame): { mp: number; at: Pt; rect: Rect }[] {
  return milepostTicks(f.segment)
    .filter((t) => t.major)
    .map(({ mp }) => {
      const p = projectMilepost(mp, f);
      const at = { x: p.x, y: p.y + 21 };
      return { mp, at, rect: { x: at.x - 11, y: at.y - 9, w: 22, h: 12 } };
    });
}

export interface SceneVendor {
  id: string;
  name: string;
  meta: string;
  mp: number;
  assigned: boolean;
}

export interface SceneInput {
  segment?: Segment;
  width: number;
  height: number;
  unit: { mp: number; direction: string; title: string; chip: string; sub: string } | null;
  ghostMp: number | null;
  vendors: SceneVendor[];
  etaText: string | null;
}

export interface PlacedVendor extends SceneVendor {
  pin: Pt;
  plate: Rect;
}

export interface Scene {
  frame: MapFrame;
  exits: ExitTab[];
  ticks: { mp: number; at: Pt; rect: Rect }[];
  unit: { pin: Pt; callout: Rect } | null;
  ghost: { pin: Pt; chip: Rect; trail: Pt[]; text: string } | null;
  vendors: PlacedVendor[];
  route: Pt[] | null;
  eta: Rect | null;
}

/** Offset between a vendor yard and the interstate, on the south side. */
export const YARD_OFFSET = 38;
export const TRAIL_OFFSET = -14;

/** Every floating label rect in a scene, keyed for overlap checks. */
export function sceneRects(scene: Scene): { id: string; rect: Rect }[] {
  const out: { id: string; rect: Rect }[] = [];
  if (scene.unit) {
    out.push({ id: 'unit-callout', rect: scene.unit.callout });
    out.push({ id: 'unit-pin', rect: around(scene.unit.pin, 11) });
  }
  if (scene.ghost) out.push({ id: 'ghost-chip', rect: scene.ghost.chip });
  for (const v of scene.vendors) {
    out.push({ id: `plate-${v.id}`, rect: v.plate });
    out.push({ id: `pin-${v.id}`, rect: around(v.pin, 11) });
  }
  if (scene.eta) out.push({ id: 'eta', rect: scene.eta });
  for (const e of scene.exits) out.push({ id: `exit-${e.mp}`, rect: e.rect });
  return out;
}

export function buildScene(input: SceneInput): Scene {
  const f = mapFrame(input.width, input.height, input.segment);
  const exits = exitTabs(f);
  const ticks = tickLabels(f);
  const obstacles: Rect[] = [...exits.map((e) => e.rect), ...ticks.map((t) => t.rect)];

  // 1. Stranded unit and its elevated callout.
  let unit: Scene['unit'] = null;
  if (input.unit) {
    const c = projectMilepost(input.unit.mp, f);
    const lane = input.unit.direction.toUpperCase() === 'WB' ? -LANE_OFFSET : LANE_OFFSET;
    const pin = { x: c.x, y: c.y + lane };
    const w = calloutWidth(input.unit.title, input.unit.chip, input.unit.sub);
    const y = pin.y - 34 - CALLOUT_H;
    // Lean the callout away from the relocation ghost so the trail chip can sit beside it.
    const ghostSide = input.ghostMp === null || input.ghostMp === input.unit.mp ? 0 : input.ghostMp < input.unit.mp ? -1 : 1;
    const lean = ghostSide < 0 ? [pin.x - 34] : ghostSide > 0 ? [pin.x - w + 34] : [];
    const xs = [...lean, pin.x - w / 2, pin.x - 34, pin.x - w + 34, pin.x - w / 2 + 60, pin.x - w / 2 - 60];
    const candidates = xs.map((x) => ({ x: clampX(x, w, f), y, w, h: CALLOUT_H }));
    const callout = firstFree(candidates, obstacles, f, 4) ?? candidates[0];
    unit = { pin, callout };
    obstacles.push(callout, around(pin, 11));
  }

  // 2. Vendor yards south of the road, plates in one non-overlapping row beneath them.
  const pins = input.vendors.map((v) => {
    const p = projectMilepost(v.mp, f);
    return { ...v, pin: { x: p.x, y: p.y + YARD_OFFSET } };
  });
  const rowY = pins.length ? Math.max(...pins.map((p) => p.pin.y)) + 26 : 0;
  const slots = layoutTags(
    pins.map((p) => ({ id: p.id, x: p.pin.x, width: plateWidth(p.name, p.meta) })),
    0,
    10,
    f.right,
    f.left,
  );
  const vendors: PlacedVendor[] = pins.map((p) => {
    const slot = slots.find((s) => s.id === p.id) ?? { x: p.pin.x, width: 0 };
    return { ...p, plate: { x: slot.x, y: rowY, w: slot.width, h: PLATE_H } };
  });
  for (const v of vendors) obstacles.push(v.plate, around(v.pin, 11));

  // 3. Relocation ghost and its dimension chip.
  let ghost: Scene['ghost'] = null;
  if (unit && input.unit && input.ghostMp !== null && input.ghostMp !== input.unit.mp) {
    const g = projectMilepost(input.ghostMp, f);
    const pin = { x: g.x, y: g.y + (unit.pin.y - projectMilepost(input.unit.mp, f).y) };
    const trail = offsetCurve(sampleCurve((x) => roadY(x, f), g.x, unit.pin.x, 4), TRAIL_OFFSET);
    const text = `MP ${input.ghostMp} → MP ${input.unit.mp}`;
    const w = chipWidth(text);
    const h = CHIP_H;
    const west = g.x <= unit.pin.x;
    const outer = west ? pin.x - w - 14 : pin.x + 14;
    const candidates: Rect[] = [
      { x: outer, y: pin.y - h - 20, w, h },
      { x: outer, y: pin.y - h / 2 - 8, w, h },
      { x: outer, y: pin.y - h - 46, w, h },
      { x: outer, y: pin.y + 12, w, h },
      { x: pin.x - w / 2, y: pin.y - h - 24, w, h },
    ];
    const chip = firstFree(candidates, obstacles, f, 4);
    if (chip) {
      ghost = { pin, chip, trail, text };
      obstacles.push(chip, around(pin, 9));
    }
  }

  // 4. Dispatch route along the unit's carriageway, with a live ETA pill.
  let route: Pt[] | null = null;
  let eta: Rect | null = null;
  const booked = vendors.find((v) => v.assigned);
  if (unit && input.unit && booked && Math.abs(booked.pin.x - unit.pin.x) > 1) {
    const lane = unit.pin.y - projectMilepost(input.unit.mp, f).y;
    const along = offsetCurve(sampleCurve((x) => roadY(x, f), booked.pin.x, unit.pin.x, 4), lane);
    along[along.length - 1] = unit.pin;
    route = [booked.pin, ...along];
    if (input.etaText) {
      const w = etaWidth(input.etaText);
      const h = ETA_H;
      const candidates: Rect[] = [];
      for (const t of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        const p = along[Math.round(t * (along.length - 1))];
        candidates.push({ x: p.x - w / 2, y: p.y - h - 18, w, h }, { x: p.x - w / 2, y: p.y + 10, w, h });
      }
      const outward = booked.pin.x <= unit.pin.x ? -1 : 1;
      candidates.push(
        { x: outward < 0 ? booked.pin.x - w - 16 : booked.pin.x + 16, y: booked.pin.y - h / 2, w, h },
        { x: outward < 0 ? unit.pin.x + 18 : unit.pin.x - w - 18, y: unit.pin.y - h / 2, w, h },
        { x: outward < 0 ? booked.pin.x + 16 : booked.pin.x - w - 16, y: booked.pin.y - h / 2, w, h },
      );
      // Short routes leave no room on the line itself: spiral out from the route midpoint.
      const mid = along[Math.round((along.length - 1) / 2)];
      for (const r of [34, 48, 62, 78, 96]) {
        for (let k = 0; k < 12; k += 1) {
          const a = (k * Math.PI) / 6;
          candidates.push({ x: mid.x + r * Math.cos(a) * 1.6 - w / 2, y: mid.y + r * Math.sin(a) - h / 2, w, h });
        }
      }
      eta = firstFree(candidates, obstacles, f, 4);
      if (eta) obstacles.push(eta);
    }
  }

  return { frame: f, exits, ticks, unit, ghost, vendors, route, eta };
}
