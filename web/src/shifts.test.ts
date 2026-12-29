/** v2.2: the Unit 205 cold-chain shift, the switcher, the workflow ribbon and the printable work order. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CorridorMap, viewSegment } from './components/CorridorMap';
import { describeChange } from './components/DispatchBoard';
import { REEFER_CUE_STEPS, nextCueStep } from './components/DispatchDock';
import { ShiftRibbon } from './components/ShiftRibbon';
import { WorkOrderPaper } from './components/WorkOrderSheet';
import { fmtClock } from './format';
import {
  DEMOS,
  DEMO_SCRIPT,
  REEFER_DEMO_SCRIPT,
  REEFER_DEMO_STEPS,
  createDemoSessionId,
  isDemoRequested,
  requestedDemo,
  runDemo,
  type DemoHost,
} from './lib/demo';
import { SHIFTS, isShiftId, shiftOnLine, shiftStorageKey } from './lib/shifts';
import { buildWorkOrder, dispatchBrief, formatReading, slaStatusText } from './lib/workOrder';
import { REEFER_LIMIT_F, formatCountdown, slaClock, workflowSteps } from './lib/workflow';
import {
  EAST_SEGMENT,
  MAP_CLEAR_LEFT,
  WEST_SEGMENT,
  buildScene,
  mapFrame,
  milepostTicks,
  overlaps,
  placeNear,
  projectMilepost,
  sceneRects,
  segmentFor,
  vendorLabel,
  vendorMeta,
} from './mapScene';
import {
  ConsoleLiveClient,
  RelayClient,
  SESSION_STORAGE_KEY,
  buildSetupFrame,
  getStableSessionId,
  normalizeShifts,
  normalizeSnapshot,
  parseHandoffData,
} from './relayClient';
import { SpeechEngine } from './voice';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const OPENED = 1_900_000_000;

const eastVendors = [
  ['VND-SANDHILLS', 'Sandhills Road & Tire', 'Sandhills Road', 176, 8, 23, '+1-308-555-0121'],
  ['VND-OVERLAND', 'Overland Heavy Towing', 'Overland Towing', 189, 5, 27, '+1-308-555-0133'],
  ['VND-THERMOKING', 'Platte Valley ThermoKing Mobile', 'ThermoKing Mobile', 196, 12, 31, '+1-308-555-0177'],
].map(([vendorId, name, shortName, milepost, distanceMiles, liveEtaMin, phone]) => ({
  vendorId, name, shortName, milepost, distanceMiles, liveEtaMin, phone,
}));

const reeferTicket = (rev: 1 | 2) => ({
  ticketId: 'DSP-8421',
  rev,
  unitId: 'UNIT-205',
  milepost: 184,
  direction: 'WB',
  issueType: 'reefer',
  vendorId: rev === 1 ? 'VND-SANDHILLS' : 'VND-THERMOKING',
  vendorName: rev === 1 ? 'Sandhills Road & Tire' : 'Platte Valley ThermoKing Mobile',
  priority: 'CRITICAL',
  etaMin: rev === 1 ? 23 : 31,
  poNumber: `PO-8421-${rev}`,
  slaMinutes: 45,
  openedAt: OPENED,
  dispatchedAt: OPENED + (rev - 1) * 60,
  reeferTempF: rev === 1 ? 38 : 42,
});

/** The server's snapshot at the end of the Unit 205 replay. */
const reeferSnapshot = normalizeSnapshot({
  sessionId: 'YL-DEMO-BBBBBBBB',
  active: false,
  state: {
    verified: true, unitId: 'UNIT-205', driverName: 'Elena Morales', milepost: 184, direction: 'WB', issueType: 'reefer',
    language: 'es-US', pinMethod: 'keypad', verifiedAt: OPENED - 20, locationReported: true, reeferTempF: 42,
  },
  unit: {
    unitId: 'UNIT-205', driverName: 'Elena Morales', vehicle: 'Freightliner Cascadia', reeferTempF: 38, reeferAlarm: true,
    cargo: 'Fresh Dairy & Produce (perishable · 34°F setpoint)', slaPriority: 'CRITICAL', milepost: 184, direction: 'WB',
  },
  vendors: eastVendors,
  activeTicket: reeferTicket(2),
  revisions: [
    { ticketId: 'DSP-8421', rev: 1, changes: [], snapshot: reeferTicket(1) },
    {
      ticketId: 'DSP-8421', rev: 2, snapshot: reeferTicket(2),
      changes: ['vendor: Sandhills -> ThermoKing', 'reeferTemp: +38°F -> +42°F'],
    },
  ],
  smsLog: [],
  handoffPacket: { severity: 'URGENT', reason: 'Requested a human dispatcher', summary: 'URGENT', reeferTempF: 42 },
});

const tireTicket = (rev: 1 | 2) => ({
  ticketId: 'DSP-8421',
  rev,
  unitId: 'UNIT-418',
  milepost: rev === 1 ? 142 : 146,
  direction: 'EB',
  issueType: rev === 1 ? 'tire' : 'reefer_and_tire',
  vendorId: rev === 1 ? 'VND-MILLER' : 'VND-PRAIRIE',
  vendorName: rev === 1 ? 'Miller Heavy Wrecker' : 'Prairie Rapid Tire & Reefer',
  priority: 'CRITICAL',
  etaMin: rev === 1 ? 59 : 19,
  poNumber: `PO-8421-${rev}`,
  slaMinutes: 60,
  openedAt: OPENED,
  dispatchedAt: OPENED + (rev - 1) * 60,
});

const tireSnapshot = normalizeSnapshot({
  sessionId: 'YL-DEMO-AAAAAAAA',
  state: {
    verified: true, unitId: 'UNIT-418', milepost: 146, direction: 'EB', language: 'es-US', pinMethod: 'keypad',
    locationReported: true,
  },
  unit: { unitId: 'UNIT-418', driverName: 'Marco Ruiz', vehicle: 'Volvo VNL 860', reeferTempF: -4, milepost: 142 },
  activeTicket: tireTicket(2),
  revisions: [
    { ticketId: 'DSP-8421', rev: 1, changes: [], snapshot: tireTicket(1) },
    {
      ticketId: 'DSP-8421', rev: 2, snapshot: tireTicket(2),
      changes: ['milepost: 142 -> 146', 'issueType: tire -> reefer_and_tire', 'vendor: Miller -> Prairie Rapid'],
    },
  ],
  handoffPacket: { severity: 'EMERGENCY', reason: 'Reported fire or smoke', summary: 'EMERGENCY' },
});

describe('shift selection and ?demo=2', () => {
  it('maps each demo parameter to its shift', () => {
    expect(requestedDemo('?demo=1')).toBe('UNIT-418');
    expect(requestedDemo('?demo=2')).toBe('UNIT-205');
    expect(requestedDemo('?foo=1&demo=2')).toBe('UNIT-205');
    for (const search of ['', '?demo=3', '?demo=20', '?demo=', '?Demo=2']) expect(requestedDemo(search), search).toBeNull();
    expect(isDemoRequested('?demo=2')).toBe(true);
    expect(isShiftId('UNIT-205')).toBe(true);
    expect(isShiftId('UNIT-999')).toBe(false);
  });

  it('describes the two shifts and gives each its own script', () => {
    expect(SHIFTS['UNIT-205']).toMatchObject({ driver: 'Elena Morales', pin: '7390', language: 'es-US', slaMinutes: 45 });
    expect(SHIFTS['UNIT-418']).toMatchObject({ driver: 'Marco Ruiz', pin: '4812', language: 'en-US', slaMinutes: 60 });
    expect(DEMOS['UNIT-418'].script).toBe(DEMO_SCRIPT);
    expect(DEMOS['UNIT-205'].script).toBe(REEFER_DEMO_SCRIPT);
    expect(REEFER_DEMO_SCRIPT).toMatchObject({ digits: '7390', language: 'es-US' });
    expect(REEFER_DEMO_STEPS).toHaveLength(4);
    expect(REEFER_CUE_STEPS.map((s) => s.cue.text)).toEqual([
      REEFER_DEMO_SCRIPT.report.text, REEFER_DEMO_SCRIPT.correction.text, REEFER_DEMO_SCRIPT.escalation.text,
    ]);
    expect(nextCueStep({ verified: true, rev: 1, handoff: false })).toBe(1);
  });

  it('keeps one stable session per shift', () => {
    const saved = new Map<string, string>();
    const store = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) };
    expect(shiftStorageKey('UNIT-418')).toBe(SESSION_STORAGE_KEY);
    expect(shiftStorageKey('UNIT-205')).toBe(`${SESSION_STORAGE_KEY}.UNIT-205`);
    const tire = getStableSessionId(store, shiftStorageKey('UNIT-418'));
    const reefer = getStableSessionId(store, shiftStorageKey('UNIT-205'));
    expect(reefer).not.toBe(tire);
    expect(getStableSessionId(store, shiftStorageKey('UNIT-418'))).toBe(tire);
    expect(getStableSessionId(store, shiftStorageKey('UNIT-205'))).toBe(reefer);
  });

  it('follows the unit on a verified call, and the operator otherwise', () => {
    expect(shiftOnLine('UNIT-418', { verified: true, unitId: 'UNIT-205' })).toBe('UNIT-205');
    expect(shiftOnLine('UNIT-205', { verified: false, unitId: 'UNIT-418' })).toBe('UNIT-205');
    expect(shiftOnLine('UNIT-205', { verified: true, unitId: 'UNIT-999' })).toBe('UNIT-205');
    expect(shiftOnLine('UNIT-418', null)).toBe('UNIT-418');
  });

  it('names the driver language in the setup frame only when asked', () => {
    expect(buildSetupFrame('YL-TEST01', 'SIM-1', 'es-US').customParameters).toEqual({ sessionId: 'YL-TEST01', language: 'es-US' });
    expect(buildSetupFrame('YL-TEST01', 'SIM-1').customParameters).toEqual({ sessionId: 'YL-TEST01' });
  });
});

/** The dispatcher's replies to the Unit 205 script, as the backend replay test receives them. */
const REPLIES = {
  greeting: 'Central de flota Yardline. Diga o marque su PIN de cuatro dígitos, o dígame si es una emergencia.',
  verified: 'Unidad 205 verificada. La telemetría marca una alarma del refrigerador a 38 grados. ¿Qué pasó y en qué milla está?',
  rev1: 'Alarma del refrigerador activa: envío un técnico certificado. Reporte DSP-8421, revisión 1. Platte Valley ThermoKing Mobile, llegada estimada en 31 minutos a I-80, milla 184 WB, pendiente de su confirmación. La tarjeta está en la consola.',
  rev2: 'Me interrumpió. Ajusto el reporte. La carga llegó a 42 grados y el límite es 40. Reporte DSP-8421, revisión 2. Platte Valley ThermoKing Mobile, llegada estimada en 31 minutos a I-80, milla 184 WB, pendiente de nueva confirmación. Falta otra unidad para la llanta, aún sin reservar. La tarjeta está en la consola.',
  notice: 'Voy a pasar el reporte al supervisor.',
};

describe('Unit 205 guided replay', () => {
  it('sends the Spanish-first frame sequence and barges in after the first vendor', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const sleep = async (ms: number) => void (await vi.advanceTimersByTimeAsync(ms));
    const engine = new SpeechEngine();
    const state = { replies: 0, text: '', verified: false, rev: 0, handedOff: false, digits: '' };
    const sent: Record<string, unknown>[] = [];

    class Socket {
      static readonly OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      private reply(token: string): void {
        this.onmessage?.({ data: JSON.stringify({ type: 'text', token, last: true }) });
      }
      send(data: string): void {
        const frame = JSON.parse(data) as Record<string, string>;
        sent.push(frame);
        if (frame.type === 'setup') this.reply(REPLIES.greeting);
        if (frame.type === 'dtmf') {
          state.digits += frame.digit;
          if (state.digits.length === 4) {
            state.verified = true;
            this.reply(REPLIES.verified);
          }
        }
        if (frame.type !== 'prompt') return;
        if (frame.voicePrompt === REEFER_DEMO_SCRIPT.report.text) {
          state.rev = 1;
          this.reply(REPLIES.rev1);
        } else if (frame.voicePrompt === REEFER_DEMO_SCRIPT.correction.text) {
          state.rev = 2;
          this.reply(REPLIES.rev2);
        } else {
          state.handedOff = true;
          this.reply(REPLIES.notice);
        }
      }
      close(): void {
        this.readyState = 3;
      }
    }
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('window', { location: { protocol: 'http:', host: 'localhost:8092' } });

    const session = createDemoSessionId();
    let line: RelayClient | null = null;
    const host: DemoHost = {
      ring: () => () => undefined,
      answer: () =>
        new Promise((resolve) => {
          line = new RelayClient(
            session,
            {
              onFrame: (frame) => {
                if (frame.type !== 'text') return;
                state.replies += 1;
                state.text = frame.token;
                engine.beginTurn();
                engine.pushToken(frame.token);
                engine.finishTurn();
              },
              onStatus: (status) => status === 'open' && resolve(true),
            },
            'es-US',
          );
          line.connect();
        }),
      dial: async (digit) => line!.dtmf(digit),
      say: async (text, lang) => line!.prompt(text, lang),
      replies: () => state.replies,
      replyText: () => state.text,
      spokenChars: () => engine.spokenChars(),
      speaking: () => engine.isSpeaking,
      bargeIn: (at) => {
        const slice = engine.interrupt(at);
        line!.interrupt(slice.utteranceUntilInterrupt, slice.durationUntilInterruptMs);
      },
      verified: () => state.verified,
      ticketRev: () => state.rev,
      handedOff: () => state.handedOff,
      vendorReply: async () => true,
      show: () => undefined,
      step: () => undefined,
    };

    const started = Date.now();
    const outcome = await runDemo(host, { signal: new AbortController().signal, sleep, script: REEFER_DEMO_SCRIPT });
    expect(outcome).toBe('done');
    const seconds = (Date.now() - started) / 1000;
    expect(seconds).toBeGreaterThan(30);
    expect(seconds).toBeLessThan(50);

    const prompt = (l: { text: string; lang: string }) => ({ type: 'prompt', voicePrompt: l.text, lang: l.lang, last: true });
    expect(sent).toEqual([
      { type: 'setup', callSid: expect.stringMatching(/^SIM-/), customParameters: { sessionId: session, language: 'es-US' } },
      ...'7390'.split('').map((digit) => ({ type: 'dtmf', digit })),
      prompt(REEFER_DEMO_SCRIPT.report),
      {
        type: 'interrupt',
        utteranceUntilInterrupt:
          'Alarma del refrigerador activa: envío un técnico certificado. Reporte DSP-8421, revisión 1. Platte Valley ThermoKing Mobile,',
        durationUntilInterruptMs: expect.any(Number),
      },
      prompt(REEFER_DEMO_SCRIPT.correction),
      prompt(REEFER_DEMO_SCRIPT.escalation),
    ]);
    expect(engine.muted).toBe(true);
  });
});

describe('console socket on a shift or session change', () => {
  it('closes a still-connecting socket only once it has opened', () => {
    const sockets: { close: ReturnType<typeof vi.fn>; onopen: (() => void) | null; readyState: number }[] = [];
    class Socket {
      static readonly CONNECTING = 0;
      readyState = 0;
      onopen: (() => void) | null = null;
      close = vi.fn();
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('window', { location: { protocol: 'http:', host: 'localhost:8092' } });
    const statuses: string[] = [];
    const live = new ConsoleLiveClient('YL-TEST01', { onMessage: () => undefined, onStatus: (s) => statuses.push(s) });
    live.start();
    live.stop();
    expect(sockets[0].close).not.toHaveBeenCalled();
    sockets[0].onopen!();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(['connecting']);
  });
});

describe('dispatch workflow steps', () => {
  const states = (facts: Parameters<typeof workflowSteps>[0]) => workflowSteps(facts).map((s) => s.state);
  const none = { verified: false, located: false, vendorLocked: false, whispered: false };

  it('walks verify, locate, lock, then whisper', () => {
    expect(workflowSteps(none).map((s) => s.label)).toEqual(['Verify PIN', 'Locate milepost', 'Vendor accepts', 'Dispatch & whisper']);
    expect(states(none)).toEqual(['now', 'next', 'next', 'next']);
    expect(states({ ...none, verified: true })).toEqual(['done', 'now', 'next', 'next']);
    expect(states({ ...none, verified: true, located: true })).toEqual(['done', 'done', 'now', 'next']);
    expect(states({ ...none, verified: true, located: true, vendorLocked: true })).toEqual(['done', 'done', 'done', 'now']);
    expect(states({ verified: true, located: true, vendorLocked: true, whispered: true })).toEqual(['done', 'done', 'done', 'done']);
  });

  it('keeps PIN open when an unverified emergency reaches the supervisor', () => {
    expect(states({ ...none, whispered: true })).toEqual(['now', 'next', 'next', 'done']);
  });
});

describe('SLA countdown', () => {
  const ticket = { openedAt: OPENED, dispatchedAt: OPENED + 60, slaMinutes: 45, etaMin: 31 };
  const at = (seconds: number) => (OPENED + seconds) * 1000;

  it('holds the full window until a ticket opens', () => {
    expect(slaClock(null, at(0), 45)).toMatchObject({ status: 'waiting', clock: '45:00', dueAt: null });
    expect(slaClock(null, at(0), 60).clock).toBe('60:00');
  });

  it('counts down from the first booking and judges the promised arrival', () => {
    expect(slaClock(ticket, at(0), 60)).toMatchObject({
      status: 'on-track', clock: '45:00', minutes: 45, dueAt: OPENED + 2700, arrivalAt: OPENED + 1920, marginMin: 13,
    });
    expect(slaClock(ticket, at(75), 60).clock).toBe('43:45');
    expect(slaClock({ ...ticket, etaMin: 50 }, at(75), 45)).toMatchObject({ status: 'at-risk', marginMin: -6 });
    expect(slaClock(ticket, at(2766), 45)).toMatchObject({ status: 'breached', clock: '+01:06' });
  });

  it('formats countdowns and status text', () => {
    expect([formatCountdown(0), formatCountdown(59), formatCountdown(3600), formatCountdown(-5)]).toEqual([
      '00:00', '00:59', '60:00', '+00:05',
    ]);
    expect(slaStatusText(slaClock(ticket, at(0), 45))).toBe('Within SLA · 13 min margin');
    expect(slaStatusText(slaClock({ ...ticket, etaMin: 50 }, at(0), 45))).toBe('At risk · arrival 6 min past deadline');
    expect(slaStatusText(slaClock(ticket, at(3000), 45))).toBe('Over the 45-minute SLA');
    expect(slaStatusText(slaClock(null, at(0), 45))).toBe('Clock starts when the ticket opens');
  });
});

describe('snapshot fields for v2.2', () => {
  it('keeps the SLA, purchase order, temperature and revision history', () => {
    expect(reeferSnapshot.activeTicket).toMatchObject({ poNumber: 'PO-8421-2', slaMinutes: 45, openedAt: OPENED, reeferTempF: 42 });
    expect(reeferSnapshot.state).toMatchObject({ pinMethod: 'keypad', reeferTempF: 42, locationReported: true });
    expect(reeferSnapshot.unit).toMatchObject({ truckModel: 'Freightliner Cascadia', reeferAlarm: true });
    expect(reeferSnapshot.revisions.map((r) => r.snapshot?.vendorId)).toEqual(['VND-SANDHILLS', 'VND-THERMOKING']);
    expect(parseHandoffData({ reeferTempF: 42 })?.reeferTempF).toBe(42);
    const old = normalizeSnapshot({ state: {}, activeTicket: { ticketId: 'DSP-1' }, revisions: [{ rev: 1 }] });
    expect(old.activeTicket).toMatchObject({ poNumber: null, openedAt: null, reeferTempF: null });
    expect(old.state).toMatchObject({ pinMethod: null, reeferTempF: null, locationReported: false });
    expect(old.revisions[0].snapshot).toBeNull();
  });

  it('reads the shift roster', () => {
    const roster = normalizeShifts({ shifts: [{ unitId: 'UNIT-205', milepost: 184, vendors: eastVendors }] });
    expect(roster).toHaveLength(1);
    expect(roster[0].unit).toMatchObject({ unitId: 'UNIT-205', milepost: 184 });
    expect(roster[0].vendors.map((v) => v.shortName)).toEqual(['Sandhills Road', 'Overland Towing', 'ThermoKing Mobile']);
    expect(normalizeShifts(null)).toEqual([]);
  });

  it('shows a temperature change as a diff chip', () => {
    expect(describeChange('reeferTemp: +38°F -> +42°F')).toEqual({ label: 'Reefer', from: '+38°F', to: '+42°F' });
    expect(describeChange('reeferTemp: +42°F')).toEqual({ label: 'Reefer', from: null, to: '+42°F' });
  });

  it('reads SQLite timestamps as UTC', () => {
    expect(fmtClock('2026-01-02 03:04:05')).toBe(fmtClock('2026-01-02T03:04:05Z'));
    expect(fmtClock('2026-01-02 03:04:05')).toBe(fmtClock(Date.UTC(2026, 0, 2, 3, 4, 5) / 1000));
  });
});

describe('dispatch work order', () => {
  const order = buildWorkOrder(reeferSnapshot, reeferSnapshot.handoffPacket, (OPENED + 90) * 1000)!;

  it('gathers the reefer incident', () => {
    expect(order).toMatchObject({
      incidentId: 'DSP-8421', rev: 2, unit: 'Unit 205', driver: 'Elena Morales', milepost: 184, direction: 'WB',
      place: 'Gothenburg, NE', mileposts: [184], fault: 'Reefer', readings: [38, 42], overLimit: true,
      released: [{ name: 'Sandhills Road & Tire', po: 'PO-8421-1' }],
      vendor: { name: 'Platte Valley ThermoKing Mobile', phone: '+1-308-555-0177', etaMin: 31, po: 'PO-8421-2' },
    });
    expect(order.sla).toMatchObject({ status: 'on-track', minutes: 45, marginMin: 13 });
    expect(order.log.map((e) => e.rev)).toEqual([1, 2]);
    expect(order.log[0].text).toBe('Opened at MP 184 WB · Reefer · Sandhills Road & Tire');
    expect(order.log[1].text).toBe('Vendor Sandhills → ThermoKing · Reefer +38°F → +42°F');
  });

  it('summarizes the call in English and Spanish from recorded facts', () => {
    expect(order.summary.en).toBe(
      'Elena Morales (Unit 205) reported a reefer compressor alarm at I-80 MP 184 WB near Gothenburg, NE. ' +
        'Cargo temperature went from +38°F to +42°F, over the 40°F limit. ' +
        'Platte Valley ThermoKing Mobile is dispatched, ETA 31 min. Sandhills Road & Tire released. ' +
        'Supervisor briefed: requested a human dispatcher.',
    );
    expect(order.summary.es).toBe(
      'Elena Morales (Unidad 205) reportó una alarma del compresor del refrigerador en la I-80, milla 184 oeste, ' +
        'cerca de Gothenburg, NE. La temperatura de la carga pasó de +38°F a +42°F, sobre el límite de 40°F. ' +
        'Se envió a Platte Valley ThermoKing Mobile, llegada estimada en 31 min. ' +
        'Se canceló el servicio de Sandhills Road & Tire. Supervisor informado: pidió un despachador.',
    );
    expect(REEFER_LIMIT_F).toBe(40);
  });

  it('records the Unit 418 milepost revision', () => {
    const tire = buildWorkOrder(tireSnapshot, tireSnapshot.handoffPacket, (OPENED + 90) * 1000)!;
    expect(tire.mileposts).toEqual([142, 146]);
    expect(tire.readings).toEqual([]);
    expect(tire.place).toBeNull();
    expect(tire.sla).toMatchObject({ status: 'on-track', minutes: 60 });
    expect(tire.summary.en).toBe(
      'Marco Ruiz (Unit 418) reported a tire failure at I-80 MP 142 EB. Then added a reefer failure. ' +
        'Location corrected to MP 146 EB. Prairie Rapid Tire & Reefer is dispatched, ETA 19 min. ' +
        'Miller Heavy Wrecker released. Supervisor briefed: reported fire or smoke.',
    );
    expect(tire.summary.es).toContain('Luego añadió una falla del refrigerador. Ubicación corregida a la milla 146 este.');
  });

  it('writes a brief ready to paste', () => {
    expect(dispatchBrief(order).split('\n')).toEqual([
      'YARDLINE DSP-8421 Rev 2 · Unit 205 · Elena Morales',
      'I-80 MP 184 WB near Gothenburg, NE',
      'Reefer · cargo +42°F (was +38°F) · Critical priority',
      'Vendor: Platte Valley ThermoKing Mobile (+1-308-555-0177) · ETA 31 min · PO-8421-2',
      'Released: Sandhills Road & Tire (PO-8421-1)',
      `SLA 45 min: due ${fmtClock(OPENED + 2700).slice(0, 5)} · Within SLA · 13 min margin`,
      'PIN verified (keypad) · call language Spanish',
      'Supervisor briefed (Urgent): Requested a human dispatcher',
    ]);
    const tire = buildWorkOrder(tireSnapshot, null, OPENED * 1000)!;
    expect(dispatchBrief(tire)).toContain('I-80 MP 146 EB (moved MP 142 → MP 146)');
    expect(dispatchBrief(tire)).not.toContain('Supervisor briefed');
  });

  it('prints every required field on the sheet', () => {
    const html = renderToStaticMarkup(createElement(WorkOrderPaper, { order }));
    for (const text of [
      'Fleet Breakdown Dispatch Work Order', 'DSP-8421', 'Elena Morales', 'Unit 205', 'MP 184', 'PIN verified', 'Keypad',
      'Platte Valley ThermoKing Mobile', '31 min', 'PO-8421-2', '45-minute SLA', 'Within SLA', 'Call summary',
      'Resumen de la llamada', 'Briefed · Urgent', '+38°F → +42°F',
    ]) {
      expect(html).toContain(text);
    }
    expect(html).toContain('lang="es"');
    const tire = renderToStaticMarkup(createElement(WorkOrderPaper, { order: buildWorkOrder(tireSnapshot, null, OPENED * 1000)! }));
    expect(tire).toContain('Milepost revision');
    expect(tire).toContain('MP 142 → MP 146');
    expect(tire).toContain('−4°F (telematics)');
  });

  it('waits for a ticket', () => {
    expect(buildWorkOrder(null, null, 0)).toBeNull();
    expect(buildWorkOrder(normalizeSnapshot({ state: {} }), null, 0)).toBeNull();
    expect([formatReading(38), formatReading(-4), formatReading(0)]).toEqual(['+38°F', '−4°F', '0°F']);
  });
});

describe('shift ribbon', () => {
  it('marks the shift, the current step and the SLA window', () => {
    const html = renderToStaticMarkup(
      createElement(ShiftRibbon, {
        shift: 'UNIT-205',
        onSelect: () => undefined,
        steps: workflowSteps({ verified: true, located: false, vendorLocked: false, whispered: false }),
        ticket: null,
      }),
    );
    expect(html).toContain('aria-pressed="true" class="on" title="Unit 205 · Elena Morales · 45-minute SLA"');
    expect(html).toMatch(/class="flow-now" aria-current="step"><span class="flow-num">2<\/span><span class="flow-label">Locate milepost/);
    expect(html).toContain('45:00');
  });
});

describe('east corridor segment', () => {
  const vendorInputs = normalizeSnapshot({ state: {}, vendors: eastVendors }).vendors.map((v) => ({
    id: v.id, name: vendorLabel(v), meta: vendorMeta(v), mp: v.milepost, assigned: v.id === 'VND-THERMOKING',
  }));

  it('splits I-80 at MP 170 and leaves the west window as it was', () => {
    expect(segmentFor(170)).toBe(WEST_SEGMENT);
    expect(segmentFor(184)).toBe(EAST_SEGMENT);
    expect([WEST_SEGMENT.startMp, WEST_SEGMENT.endMp]).toEqual([120, 170]);
    expect(milepostTicks(EAST_SEGMENT)).toHaveLength(31);
    expect(placeNear(184)).toBe('Gothenburg, NE');
    expect(placeNear(146)).toBeNull();
    const f = mapFrame(1280, 800, EAST_SEGMENT);
    expect(projectMilepost(170, f).x).toBe(f.x0);
    expect(projectMilepost(200, f).x).toBe(f.x1);
  });

  for (const [width, height] of [[1280, 800], [1440, 900], [1180, 760]]) {
    it(`keeps every Unit 205 marker clear at ${width}×${height}`, () => {
      const scene = buildScene({
        segment: EAST_SEGMENT, width, height,
        unit: { mp: 184, direction: 'WB', title: 'Unit 205', chip: 'MP 184 WB', sub: 'Reefer alarm +42°F' },
        ghostMp: null, vendors: vendorInputs, etaText: '31 min',
      });
      expect(scene.route).not.toBeNull();
      expect(scene.eta).not.toBeNull();
      const rects = sceneRects(scene);
      for (const [i, { id, rect }] of rects.entries()) {
        expect(rect.x, id).toBeGreaterThanOrEqual(MAP_CLEAR_LEFT - 1e-6);
        expect(rect.x + rect.w, id).toBeLessThanOrEqual(width - 16 + 1e-6);
        expect(rect.y, id).toBeGreaterThanOrEqual(scene.frame.top);
        for (const other of rects.slice(i + 1)) expect(overlaps(rect, other.rect), `${id} × ${other.id}`).toBe(false);
      }
    });
  }

  it('repositions the map with the shift and follows a verified call', () => {
    const preview = { milepost: 184, vendors: reeferSnapshot.vendors };
    const idle = normalizeSnapshot({ state: {}, vendors: [] });
    expect(viewSegment(idle, preview)).toBe(EAST_SEGMENT);
    expect(viewSegment(idle, null)).toBe(WEST_SEGMENT);
    expect(viewSegment(tireSnapshot, preview)).toBe(WEST_SEGMENT);
    // An unverified caller: without a milepost the shift's stretch holds; with one the map follows it.
    const report = (locationReported: boolean) =>
      normalizeSnapshot({ state: { issueType: 'reefer', milepost: locationReported ? 146 : 142, locationReported } });
    expect(viewSegment(report(false), preview)).toBe(EAST_SEGMENT);
    expect(viewSegment(report(true), preview)).toBe(WEST_SEGMENT);
    const waiting = renderToStaticMarkup(createElement(CorridorMap, { snapshot: report(false), handoff: null, preview }));
    expect(waiting).toContain('MP 184 EB');
    const html = renderToStaticMarkup(createElement(CorridorMap, { snapshot: reeferSnapshot, handoff: null }));
    expect(html).toContain('milepost 170 to 200');
    for (const text of ['Gothenburg', 'Dawson County', 'Lake Helen', 'ThermoKing Mobile', 'Reefer alarm +42°F']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('class="unit-callout breach"');
    expect(html).not.toContain('Bailey Yard');
    const west = renderToStaticMarkup(createElement(CorridorMap, { snapshot: tireSnapshot, handoff: null }));
    for (const text of ['milepost 120 to 170', 'Ogallala', 'Bailey Yard', 'Lake McConaughy', 'Reefer + tire · Reefer −4°F']) {
      expect(west).toContain(text);
    }
  });
});
