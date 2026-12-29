/** v2.6: Watch Live Calls, the vendor acceptance loop, honest transfer and SMS states, masked PIN counts. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveBanner, WatchButton } from './App';
import { CorridorMap } from './components/CorridorMap';
import {
  DispatchBoard, SMS_LABEL, TRANSFER_LABEL, describeChange, offerHistory, transferLabel,
} from './components/DispatchBoard';
import { coldChainImpact, impactCopy } from './lib/impact';
import { LISTENING } from './lib/live';
import { formatShiftBrief, redact, type ShiftSummary } from './lib/shiftBrief';
import { commitKeys } from './lib/telemetry';
import { buildWorkOrder, dispatchBrief } from './lib/workOrder';
import { slaClock } from './lib/workflow';
import { ConsoleLiveClient, normalizeSnapshot, parseConsoleMessage } from './relayClient';
import type { HandoffStatus, VendorStatus } from './types';

afterEach(() => vi.unstubAllGlobals());

const OPENED = 1_900_000_000;

const ticket = (rev: 1 | 2, vendorStatus: VendorStatus, extra: Record<string, unknown> = {}) => ({
  ticketId: 'DSP-8421', rev, unitId: 'UNIT-418', milepost: rev === 1 ? 142 : 146, direction: 'EB',
  issueType: rev === 1 ? 'tire' : 'reefer_and_tire',
  vendorId: rev === 1 ? 'VND-MILLER' : 'VND-PRAIRIE',
  vendorName: rev === 1 ? 'Miller Heavy Wrecker' : 'Prairie Rapid Tire & Reefer',
  priority: 'CRITICAL', etaMin: rev === 1 ? 59 : 19, slaMinutes: 60, openedAt: OPENED, dispatchedAt: OPENED,
  vendorStatus, secondaryServices: [], ...extra,
});

const offer = (rev: 1 | 2, status: string) => ({
  ticketId: 'DSP-8421', rev, status,
  vendorId: rev === 1 ? 'VND-MILLER' : 'VND-PRAIRIE',
  vendorName: rev === 1 ? 'Miller Heavy Wrecker' : 'Prairie Rapid Tire & Reefer',
  quotedEtaMin: rev === 1 ? 59 : 19, replyCode: rev === 1 ? 'BKTM' : 'QRVN',
  supersededByRev: status === 'superseded' ? 2 : null,
});

const vendors = [
  { vendorId: 'VND-MILLER', name: 'Miller Heavy Wrecker', shortName: 'Miller Wrecker', milepost: 130 },
  { vendorId: 'VND-PRAIRIE', name: 'Prairie Rapid Tire & Reefer', shortName: 'Prairie Rapid', milepost: 144 },
];

const snapshot = (over: Record<string, unknown> = {}) =>
  normalizeSnapshot({
    sessionId: 'SIM-TEST0001',
    state: { verified: true, unitId: 'UNIT-418', milepost: 146, direction: 'EB', issueType: 'reefer_and_tire' },
    vendors,
    activeTicket: ticket(2, 'awaiting_acceptance'),
    revisions: [
      { ticketId: 'DSP-8421', rev: 1, changes: [], snapshot: ticket(1, 'awaiting_acceptance') },
      { ticketId: 'DSP-8421', rev: 2, changes: ['milepost: 142 -> 146'], snapshot: ticket(2, 'awaiting_acceptance') },
    ],
    vendorOffers: [offer(1, 'superseded'), offer(2, 'awaiting_acceptance')],
    ...over,
  });

const board = (snap = snapshot(), props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(
    createElement(DispatchBoard, { snapshot: snap, handoff: snap.handoffPacket, toolCalls: [], ...props }),
  );

describe('PIN digits', () => {
  it('reads only the count from a snapshot, whatever else a server might send', () => {
    const snap = normalizeSnapshot({ state: { pin_digits_entered: 3, pinBuffer: '937' } });
    expect(snap.state.pinDigitsEntered).toBe(3);
    expect(JSON.stringify(snap)).not.toContain('937');
    expect(normalizeSnapshot({ state: {} }).state.pinDigitsEntered).toBe(0);
  });
});

describe('Watch Live Calls', () => {
  it('has a header button that shows whether it is on', () => {
    const button = (watching: boolean) =>
      renderToStaticMarkup(createElement(WatchButton, { watching, onWatch: () => undefined, onStop: () => undefined }));
    expect(button(false)).toContain('Watch Live Calls');
    expect(button(false)).toContain('aria-pressed="false"');
    expect(button(true)).toContain('aria-pressed="true"');
  });

  it('says it is listening until a phone call arrives, then whose call it shows', () => {
    const banner = (onCall: boolean, active: boolean, transfer: HandoffStatus | null = null) =>
      renderToStaticMarkup(
        createElement(LiveBanner, {
          caller: onCall ? '•••• 0123' : null, active, onCall, transfer, phoneNumber: '+18005550100', onStop: () => undefined,
        }),
      );
    expect(LISTENING).toBe('Listening for live Twilio PSTN calls...');
    expect(banner(false, false)).toContain(LISTENING);
    expect(banner(true, true)).toContain('Live PSTN call');
    expect(banner(true, true)).toContain('•••• 0123');
    expect(banner(true, false)).toContain('Call ended');
    // A caller being bridged to the supervisor is still on the phone.
    expect(banner(true, false, 'bridging')).toContain('Call transferring');
    expect(banner(true, false, 'answered')).not.toContain('Call ended');
    expect(banner(true, false, 'unavailable')).toContain('Call ended');
    // The banner carries the status, so the map drops its simulator hint.
    const map = renderToStaticMarkup(createElement(CorridorMap, { snapshot: null, handoff: null, watching: true }));
    expect(map).not.toContain('Answer the line');
  });

  it('parses the live feed and connects to it', () => {
    expect(parseConsoleMessage('{"type":"live","snapshot":null,"caller":null}')).toEqual({
      type: 'live', snapshot: null, caller: null,
    });
    const message = parseConsoleMessage(
      JSON.stringify({ type: 'live', caller: '•••• 0123', snapshot: { sessionId: 'LIVE-abc', state: {} } }),
    );
    expect(message?.type === 'live' && message.snapshot?.sessionId).toBe('LIVE-abc');
    const urls: string[] = [];
    class Socket {
      static readonly CONNECTING = 0;
      readyState = 0;
      constructor(url: string) {
        urls.push(url);
      }
      close(): void {}
    }
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('window', { location: { protocol: 'https:', host: 'yardline.example' } });
    const live = ConsoleLiveClient.live({ onMessage: () => undefined, onStatus: () => undefined });
    live.start();
    live.stop();
    expect(urls).toEqual(['wss://yardline.example/ws/live']);
  });
});

describe('vendor acceptance loop', () => {
  it('starts honestly, offers the 1-click reply, and keeps the voided revision in view', () => {
    const html = board(snapshot(), { onReply: () => undefined });
    expect(html).toContain('Dispatched · Awaiting Vendor Acceptance');
    expect(html).toContain('Offered to');
    expect(html).toContain('Vendor texts “ACCEPT 22”');
    expect(html).toContain('“DECLINE”');
    expect(html).toContain('ACCEPT QRVN');
    expect(html).toContain('Superseded / Invalidated (Rev 2 Re-Dispatched)');
    expect(html).not.toContain('Vendor Accepted');
  });

  it('gives no reply buttons to a console that may not answer', () => {
    const html = board(snapshot());
    expect(html).not.toContain('Vendor texts');
    expect(html).toContain('ACCEPT QRVN');
    expect(board(snapshot({ vendorPhoneRegistered: true }))).toContain('Offer texted to the registered vendor phone.');
  });

  it('confirms only after the vendor answers', () => {
    const accepted = snapshot({
      activeTicket: ticket(2, 'accepted', { etaMin: 22, acceptedAt: OPENED + 60 }),
      vendorOffers: [offer(1, 'superseded'), { ...offer(2, 'accepted'), repliedAt: OPENED + 60, repliedVia: 'sms' }],
    });
    const html = board(accepted, { onReply: () => undefined });
    expect(html).toContain('Vendor Accepted · ETA Confirmed');
    expect(html).toContain('Booked vendor');
    expect(html).toContain('min confirmed');
    expect(html).not.toContain('Vendor texts');
    expect(commitKeys(accepted)).toContain('accepted:DSP-8421:2');
    expect(commitKeys(snapshot())).not.toContain('accepted:DSP-8421:2');
  });

  it('shows the second unit a cold-chain dispatch still needs', () => {
    const dual = snapshot({ activeTicket: ticket(2, 'awaiting_acceptance', { secondaryServices: ['tire'] }) });
    expect(board(dual)).toContain('Second unit needed for the tire. <strong>Not booked yet.</strong>');
    expect(offerHistory({ status: 'declined', supersededByRev: null })).toBe('Declined');
    expect(describeChange('secondUnit: none -> tire')).toEqual({ label: 'Second unit', from: 'None', to: 'Tire' });
  });

  it('marks the offered, accepted and voided vendors on the map', () => {
    const map = (snap = snapshot()) => renderToStaticMarkup(createElement(CorridorMap, { snapshot: snap, handoff: null }));
    expect(map()).toContain('Awaiting accept · 19 min');
    expect(map()).toContain('Rev 1 cancelled');
    expect(map()).toContain('class="route pending"');
    const done = map(snapshot({ activeTicket: ticket(2, 'accepted', { etaMin: 22 }) }));
    expect(done).toContain('Accepted · ETA 22 min');
    expect(done).toContain('22 min ✓');
    expect(done).not.toContain('route pending');
  });

  it('measures the time saved against the ETA the first vendor confirmed', () => {
    const answered = { ...offer(1, 'superseded'), etaMin: 42, repliedAt: OPENED };
    expect(coldChainImpact(snapshot())).toMatchObject({ etaFromMin: 59, savedMin: 40 });
    expect(coldChainImpact(snapshot({ vendorOffers: [answered] }))).toMatchObject({ etaFromMin: 42, savedMin: 23 });
  });

  it('quotes one earlier ETA on the whole card: the confirmed one', () => {
    const toolCalls = [59, 19].map((etaMin, id) => ({
      id, name: 'create_or_update_dispatch', args: {}, result: { etaMin }, status: 'ok', latencyMs: 1, createdAt: '',
    }));
    const snap = snapshot({ vendorOffers: [{ ...offer(1, 'superseded'), etaMin: 42 }, offer(2, 'awaiting_acceptance')] });
    const html = board(snap, { toolCalls });
    expect(html).toContain('<span class="chip-from">42</span>');
    expect(html).not.toContain('<span class="chip-from">59</span>');
  });

  it('runs the ETA from acceptance and prevents nothing until then', () => {
    const base = { openedAt: OPENED, dispatchedAt: OPENED, slaMinutes: 45, etaMin: 20 };
    expect(slaClock({ ...base, acceptedAt: OPENED + 600 }, OPENED * 1000, 45).arrivalAt).toBe(OPENED + 1800);
    expect(slaClock(base, OPENED * 1000, 45).arrivalAt).toBe(OPENED + 1200);
    const warm = (status: VendorStatus) => {
      const snap = snapshot({
        vendors: [{ vendorId: 'VND-PRAIRIE', services: ['thermoking'] }],
        activeTicket: ticket(2, status, { reeferTempF: 42 }),
      });
      return impactCopy(coldChainImpact(snap)!).lines[2];
    };
    expect(warm('awaiting_acceptance')).toBe('Protects the load once the vendor accepts');
    expect(warm('accepted')).toBe('Prevents cargo rejection and spoilage');
  });

  it('writes the work order and brief without claiming an answer that has not come', () => {
    const order = buildWorkOrder(snapshot(), null, OPENED * 1000)!;
    expect(order.summary.en).toContain('has not accepted yet');
    expect(order.summary.es).toContain('todavía sin confirmar');
    expect(dispatchBrief(order)).toContain('Awaiting vendor acceptance');
  });
});

describe('warm transfer state', () => {
  const packet = { severity: 'EMERGENCY', reason: 'Reported fire or smoke', summary: 'EMERGENCY' };
  const card = (handoffStatus: HandoffStatus) => board(snapshot({ handoffPacket: packet, handoffStatus }));

  it('says it is bridging while dialing and connected only once answered', () => {
    expect(card('bridging')).toContain('Bridging to Supervisor…');
    for (const early of ['announcing', 'bridging', 'unavailable', 'simulated', 'no_number'] as const) {
      expect(card(early), early).not.toMatch(/Warm Transfer · Connected|Supervisor Answered/);
    }
    expect(card('answered')).toContain('Warm Transfer · Connected');
    expect(card('completed')).toContain('Supervisor Answered');
    expect(card('unavailable')).toContain('Transfer Unavailable · Fallback Spoken');
    expect(card('simulated')).toContain('Simulator · No supervisor dialed');
    expect(transferLabel('announcing', 'URGENT')).toBe('Telling the driver…');
    expect(TRANSFER_LABEL.announcing).toBe('Speaking safety notice…');
  });
});

describe('SMS delivery state', () => {
  it('names each state, and says delivered only for a delivery report', () => {
    expect(SMS_LABEL.sending).toBe('Sending SMS');
    expect(SMS_LABEL.sent).toBe('SMS Sent');
    expect(SMS_LABEL.delivered).toBe('SMS Delivered');
    expect(SMS_LABEL.sms_failed).toBe('SMS Failed');
    const sms = (status: string) => board(snapshot({ smsLog: [{ ticketId: 'DSP-8421', rev: 2, body: 'x', status }] }));
    expect(sms('sending')).toContain('<span class="pending">Sending SMS</span>');
    expect(sms('sms_failed')).toContain('<span class="failed">SMS Failed</span>');
  });
});

describe('shift brief', () => {
  it('masks a call SID, even split by invisible characters', () => {
    const sid = `CA${'0f1e2d3c'.repeat(4)}`;
    expect(redact(`call ${sid}`)).toBe('call CA••••');
    expect(redact(`call C\u200bA${sid.slice(2, 10)}\u{e0041}${sid.slice(10)}`)).toBe('call CA••••');
  });

  it('follows up on a vendor that has not accepted and a unit that is not booked', () => {
    const summary = {
      schema: 'yardline.shift/v1', generatedAt: '2026-12-29T05:00:00Z', server: { version: '2.6.0' },
      window: { hours: 12 }, assumptions: [],
      totals: {
        dispatches: 1, atRisk: 0, bilingualHandoffs: 0, slaMinutesSaved: 0, loadValueProtectedUsd: 0,
        loadValueAtRiskUsd: 0, detentionAvoidedUsd: 0, supervisorEscalations: 0, unverifiedEscalations: 0,
      },
      incidents: [{
        unitId: 'UNIT-205', driverName: 'Elena Morales', vehicle: '', cargo: 'Dairy', loadValueUsd: 68000,
        spoilRisk: '', detentionUsdPerHour: 75, status: 'within_sla', live: false, caller: null, simulated: true,
        escalation: null, supersededTickets: 0,
        dispatch: {
          ticketId: 'DSP-8421', rev: 2, poNumber: null, corridor: 'I-80', mileposts: [184], direction: 'WB',
          fault: 'reefer_and_tire', reeferTempF: 42, vendorName: 'ThermoKing', certifiedTech: true, etaMin: 31,
          slaMinutes: 45, slaMarginMin: 13, bookedInSec: null, baselineMin: 15, minutesSaved: 0, languages: ['es-US'],
          languageSwitches: 0, risk: 'spoilage', valueProtectedUsd: 68000, valueAtRiskUsd: 0, detentionAvoidedUsd: 0,
          vendorStatus: 'awaiting_acceptance', secondaryServices: ['tire'],
        },
      }],
    } satisfies ShiftSummary;
    const brief = formatShiftBrief(summary);
    expect(brief).toContain('- Unit 205: ThermoKing has not accepted yet.');
    expect(brief).toContain('- Unit 205: a second unit for the tire is not booked.');
    expect(brief).toContain('- Vendor acceptance: awaiting acceptance');
  });
});
