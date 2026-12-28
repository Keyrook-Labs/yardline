/** v2.3: cold-chain and SLA impact of a revised dispatch, for both demo shifts. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DispatchBoard } from '../components/DispatchBoard';
import { WorkOrderPaper } from '../components/WorkOrderSheet';
import { normalizeSnapshot } from '../relayClient';
import { IMPACT_MODEL_TAG, coldChainImpact, impactCopy } from './impact';
import { buildWorkOrder, slaStatusText } from './workOrder';

const OPENED = 1_900_000_000;
const HANDOFF = { severity: 'URGENT', reason: 'Requested a human dispatcher', summary: 'URGENT' };

interface Booking {
  vendorId: string;
  vendorName: string;
  etaMin: number;
  reeferTempF?: number;
}

/** Rev 2 is booked twelve seconds after Rev 1, about what the guided replay takes. */
function revised(unitId: string, slaMinutes: number, bookings: Booking[], certified: string[] = []) {
  const tickets = bookings.map((booking, i) => ({
    ticketId: 'DSP-8421', rev: i + 1, unitId, milepost: 184, direction: 'WB', issueType: 'reefer', priority: 'CRITICAL',
    slaMinutes, openedAt: OPENED, dispatchedAt: OPENED + i * 12, ...booking,
  }));
  return normalizeSnapshot({
    state: { verified: true, unitId },
    unit: { unitId, reeferTempF: -4 },
    vendors: bookings.map((b) => ({
      vendorId: b.vendorId, name: b.vendorName, shortName: b.vendorName.replace('Platte Valley ', ''),
      services: certified.includes(b.vendorId) ? ['reefer', 'thermoking'] : ['tire', 'reefer'],
    })),
    activeTicket: tickets[tickets.length - 1],
    revisions: tickets.map((snapshot) => ({
      ticketId: snapshot.ticketId, rev: snapshot.rev, snapshot,
      changes: snapshot.rev === 1 ? [] : ['vendor: Sandhills -> ThermoKing', 'reeferTemp: +38°F -> +42°F'],
    })),
  });
}

const MILLER = { vendorId: 'VND-MILLER', vendorName: 'Miller Heavy Wrecker', etaMin: 59 };
const PRAIRIE = { vendorId: 'VND-PRAIRIE', vendorName: 'Prairie Rapid Tire & Reefer', etaMin: 19 };
const SANDHILLS = { vendorId: 'VND-SANDHILLS', vendorName: 'Sandhills Road & Tire', etaMin: 23, reeferTempF: 38 };
const THERMOKING = {
  vendorId: 'VND-THERMOKING', vendorName: 'Platte Valley ThermoKing Mobile', etaMin: 31, reeferTempF: 42,
};

const unit418 = revised('UNIT-418', 60, [MILLER, PRAIRIE]);
const unit205 = revised('UNIT-205', 45, [SANDHILLS, THERMOKING], ['VND-THERMOKING']);

describe('Unit 418 pharmaceuticals', () => {
  it('computes the ETA saved and the SLA margin from the recorded revisions', () => {
    expect(coldChainImpact(unit418)).toMatchObject({
      fromRev: 1, toRev: 2, etaFromMin: 59, etaToMin: 19, savedMin: 40, slaMinutes: 60, marginFromMin: 1,
      marginMin: 40, overLimit: false, outcome: 'within-sla',
    });
  });

  it('reports the margin, not a saving, when the same vendor keeps the job', () => {
    const impact = coldChainImpact(revised('UNIT-418', 60, [PRAIRIE, PRAIRIE]))!;
    expect(impact.savedMin).toBe(0);
    expect(impactCopy(impact)).toEqual({
      figure: '40 min',
      caption: 'SLA margin',
      lines: ['ETA holds at 19 min, Rev 1 → Rev 2', 'Arrival stays inside the 60-min SLA'],
    });
  });

  it('states 40 minutes saved', () => {
    expect(impactCopy(coldChainImpact(unit418)!)).toEqual({
      figure: '40 min',
      caption: 'saved',
      lines: ['ETA 59 → 19 min, Rev 1 → Rev 2', 'SLA margin 40 of 60 min, was 1 on Rev 1'],
    });
  });
});

describe('Unit 205 dairy and produce', () => {
  it('keeps the certified swap inside the 45-minute SLA', () => {
    expect(coldChainImpact(unit205)).toMatchObject({
      etaFromMin: 23, etaToMin: 31, savedMin: -8, slaMinutes: 45, marginFromMin: 22, marginMin: 13,
      tempFromF: 38, tempToF: 42, certified: true, overLimit: true, outcome: 'protected',
      vendorName: 'ThermoKing Mobile',
    });
  });

  it('states the margin, the breach and what the swap prevents', () => {
    expect(impactCopy(coldChainImpact(unit205)!)).toEqual({
      figure: '13 min',
      caption: 'SLA margin',
      lines: [
        'Certified ThermoKing Mobile, 45-min SLA',
        '+38°F → +42°F, over the 40°F limit',
        'Prevents cargo rejection and spoilage',
      ],
    });
  });

  it('claims nothing is prevented when the technician is late', () => {
    const late = revised('UNIT-205', 45, [SANDHILLS, { ...THERMOKING, etaMin: 50 }], ['VND-THERMOKING']);
    const impact = coldChainImpact(late)!;
    expect(impact).toMatchObject({ marginMin: -6, outcome: 'at-risk' });
    const copy = impactCopy(impact);
    expect([copy.figure, copy.caption]).toEqual(['6 min', 'past SLA']);
    expect(copy.lines.join(' ')).toContain('Load at risk');
    expect(copy.lines.join(' ')).not.toContain('Prevents');
  });

  it('claims nothing is prevented without a certified technician', () => {
    const impact = coldChainImpact(revised('UNIT-205', 45, [SANDHILLS, THERMOKING]))!;
    expect(impact).toMatchObject({ certified: false, outcome: 'at-risk' });
    expect(impactCopy(impact).lines).toContain('ThermoKing Mobile is not reefer certified');
    expect(impactCopy(impact).lines).not.toContain('Prevents cargo rejection and spoilage');
  });

  it('makes no certification claim when the booked vendor is not on the map', () => {
    expect(coldChainImpact({ ...unit205, vendors: [] })).toBeNull();
    expect(coldChainImpact({ ...unit418, vendors: [] })).toMatchObject({ savedMin: 40, outcome: 'within-sla' });
  });

  it('treats 40°F as over the limit and 39°F as under it', () => {
    const at = (reeferTempF: number) =>
      coldChainImpact(revised('UNIT-205', 45, [SANDHILLS, { ...THERMOKING, reeferTempF }], ['VND-THERMOKING']))!;
    expect(at(40).outcome).toBe('protected');
    expect(at(39)).toMatchObject({ overLimit: false, outcome: 'within-sla' });
  });
});

describe('impact surfaces', () => {
  const board = (snapshot: typeof unit418, handoff = true) =>
    renderToStaticMarkup(
      createElement(DispatchBoard, {
        snapshot,
        handoff: handoff ? normalizeSnapshot({ state: {}, handoffPacket: HANDOFF }).handoffPacket : null,
        toolCalls: snapshot.revisions.map((r) => ({
          id: r.rev, name: 'create_or_update_dispatch', args: {}, result: { etaMin: r.snapshot!.etaMin }, status: 'ok',
          latencyMs: 1, createdAt: '',
        })),
      }),
    );

  it('waits for a second revision', () => {
    expect(coldChainImpact(null)).toBeNull();
    const first = revised('UNIT-418', 60, [MILLER]);
    expect(coldChainImpact(first)).toBeNull();
    expect(board(first, false)).not.toContain('class="impact');
    expect(coldChainImpact({ ...unit418, revisions: unit418.revisions.slice(1) })).toBeNull();
  });

  it('puts the tagged strip on the Rev 2 dispatch card', () => {
    for (const handoff of [true, false]) {
      const html = board(unit418, handoff);
      for (const text of ['Cold-chain &amp; SLA impact', IMPACT_MODEL_TAG, '40 min', 'saved']) expect(html).toContain(text);
      expect(board(unit205, handoff)).toContain('Prevents cargo rejection and spoilage');
    }
  });

  it('keeps the diff inside the card from repeating the strip', () => {
    // 418: the strip has the ETAs. 205: it has the temperatures, so the ETA chip stays.
    expect(board(unit418)).not.toContain('<span class="chip-label">ETA</span>');
    expect(board(unit205)).toContain('<span class="chip-label">ETA</span>');
    expect(board(unit205)).not.toContain('<span class="chip-label">Reefer</span>');
    // Outside the card there is room for the whole diff.
    expect(board(unit205, false)).toContain('<span class="chip-label">Reefer</span>');
  });

  it('prints it on the work order with the margin the SLA line shows', () => {
    for (const [snapshot, margin] of [[unit418, 40], [unit205, 13]] as const) {
      const order = buildWorkOrder(snapshot, null, OPENED * 1000)!;
      expect(order.impact!.marginMin).toBe(margin);
      expect(slaStatusText(order.sla)).toBe(`Within SLA · ${margin} min margin`);
      const html = renderToStaticMarkup(createElement(WorkOrderPaper, { order }));
      expect(html).toContain('paper has-impact');
      expect(html).toContain(IMPACT_MODEL_TAG);
    }
  });
});
