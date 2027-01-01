import { describe, expect, it } from 'vitest';
import {
  DTMF_COL_HZ,
  DTMF_KEYPAD,
  DTMF_ROW_HZ,
  SpeechEngine,
  SpokenPrefixTracker,
  dtmfFrequencies,
  sliceAtSpokenIndex,
  splitSpeakable,
} from './voice';
import {
  CONSOLE_KEY_STORAGE_KEY,
  SESSION_STORAGE_KEY,
  buildDtmfFrame,
  buildInterruptFrame,
  buildPromptFrame,
  buildSetupFrame,
  consoleHeaders,
  consoleSubprotocols,
  createCallSessionId,
  createSessionId,
  getConsoleKey,
  getStableSessionId,
  isSimSessionId,
  normalizeSnapshot,
  setConsoleKey,
  parseConsoleMessage,
  parseHandoffData,
  parseRelayFrame,
  wsUrl,
} from './relayClient';
import {
  CORRIDOR_END_MP,
  CORRIDOR_START_MP,
  DOCK_RIGHT,
  MAP_CLEAR_LEFT,
  META_FONT,
  NAME_FONT,
  buildScene,
  layoutTags,
  mapFrame,
  milepostTicks,
  mpLabel,
  overlaps,
  plateWidth,
  projectMilepost,
  relocationFrom,
  riverY,
  roadY,
  sceneRects,
  unitTitle,
  vendorLabel,
  vendorMeta,
  type SceneInput,
} from './mapScene';
import { describeChange, etaChange, parseChange, sentence } from './components/DispatchBoard';
import { splitInterrupted } from './components/CallTranscript';
import { nextCueStep } from './components/DispatchDock';
import { lockSecondsLeft, summarizeArgs } from './format';

describe('DTMF (ITU-T Q.23)', () => {
  it('maps every keypad key to its row/column frequency pair', () => {
    DTMF_KEYPAD.forEach((row, r) =>
      row.forEach((key, c) => expect(dtmfFrequencies(key)).toEqual([DTMF_ROW_HZ[r], DTMF_COL_HZ[c]])),
    );
  });

  it('uses the standard low and high group frequencies', () => {
    expect([...DTMF_ROW_HZ]).toEqual([697, 770, 852, 941]);
    expect([...DTMF_COL_HZ]).toEqual([1209, 1336, 1477, 1633]);
  });

  it('produces the PIN 4812 tone pairs and rejects non-keypad input', () => {
    expect('4812'.split('').map(dtmfFrequencies)).toEqual([
      [770, 1209],
      [852, 1336],
      [697, 1209],
      [697, 1336],
    ]);
    expect(dtmfFrequencies('#')).toEqual([941, 1477]);
    expect(dtmfFrequencies('d')).toEqual([941, 1633]);
    expect(dtmfFrequencies('x')).toBeNull();
  });
});

describe('spoken-prefix interrupt slicing', () => {
  const line = 'Copy that, Prairie Rapid is rolling to mile 146 now.';

  it('counts a partially voiced word as spoken', () => {
    expect(sliceAtSpokenIndex(line, 7)).toEqual({
      spoken: 'Copy that,',
      unspoken: 'Prairie Rapid is rolling to mile 146 now.',
    });
  });

  it('handles the start, exact word edges and overshoot', () => {
    expect(sliceAtSpokenIndex(line, 0)).toEqual({ spoken: '', unspoken: line });
    expect(sliceAtSpokenIndex(line, 5).spoken).toBe('Copy');
    expect(sliceAtSpokenIndex(line, 999)).toEqual({ spoken: line, unspoken: '' });
  });

  it('prefers exact boundary events over the timer estimate', () => {
    const t = new SpokenPrefixTracker(1); // timer alone would claim 1 char/ms
    const off = t.append(line);
    t.beginSegment(off, line.length, 0);
    t.boundary(0, 4);
    t.boundary(5, 5); // "that,"
    const slice = t.interrupt(5000);
    expect(slice.utteranceUntilInterrupt).toBe('Copy that,');
    expect(slice.unspokenTail).toBe('Prairie Rapid is rolling to mile 146 now.');
    expect(slice.durationUntilInterruptMs).toBe(5000);
  });

  it('falls back to the rate timer when the voice emits no boundaries', () => {
    const t = new SpokenPrefixTracker(0.01); // 10 chars per second
    t.append(line);
    t.beginSegment(0, line.length, 1000);
    expect(t.spokenChars(1000)).toBe(0);
    expect(t.interrupt(2000).utteranceUntilInterrupt).toBe('Copy that,');
  });

  it('accumulates across sentence segments and derives boundary length when missing', () => {
    const t = new SpokenPrefixTracker();
    const a = 'Unit verified. ';
    const b = 'Booking Apex Towing.';
    t.append(a);
    t.append(b);
    t.beginSegment(0, a.length, 100);
    t.endSegment();
    t.beginSegment(a.length, b.length, 900);
    t.boundary(8); // "Apex", no charLength
    const slice = t.interrupt(1400);
    expect(slice.utteranceUntilInterrupt).toBe('Unit verified. Booking Apex');
    expect(slice.unspokenTail).toBe('Towing.');
    expect(slice.durationUntilInterruptMs).toBe(1300);
  });

  it('chunks streamed tokens into sentences without splitting decimals', () => {
    expect(splitSpeakable('Reefer at -4.')).toEqual([[], 'Reefer at -4.']);
    expect(splitSpeakable('Reefer at -4.5 F. ETA nine')).toEqual([['Reefer at -4.5 F. '], 'ETA nine']);
  });

  it('SpeechEngine barge-in returns the unspoken tail for an unvoiced turn', () => {
    const engine = new SpeechEngine();
    engine.muted = true;
    engine.beginTurn();
    engine.pushToken('Dispatching Apex Towing ');
    engine.pushToken('to mile 146');
    const slice = engine.interrupt();
    expect(slice.utteranceUntilInterrupt).toBe('');
    expect(slice.unspokenTail).toBe('Dispatching Apex Towing to mile 146');
    expect(engine.isSpeaking).toBe(false);
  });
});

describe('ConversationRelay frames', () => {
  it('assembles setup, prompt, dtmf and interrupt frames', () => {
    const setup = buildSetupFrame('YL-TEST01');
    expect(setup.type).toBe('setup');
    expect(setup.callSid).toMatch(/^SIM-[A-Z0-9]{10}$/);
    expect(setup.customParameters).toEqual({ sessionId: 'YL-TEST01' });
    expect(buildPromptFrame('  Hola, cambia a milla 146 ', 'es-US')).toEqual({
      type: 'prompt',
      voicePrompt: 'Hola, cambia a milla 146',
      lang: 'es-US',
      last: true,
    });
    expect(buildDtmfFrame('7')).toEqual({ type: 'dtmf', digit: '7' });
    expect(() => buildDtmfFrame('77')).toThrow();
    expect(buildInterruptFrame('Copy that,', 1234.6)).toEqual({
      type: 'interrupt',
      utteranceUntilInterrupt: 'Copy that,',
      durationUntilInterruptMs: 1235,
    });
  });

  it('parses text and language frames', () => {
    expect(parseRelayFrame('{"type":"text","token":"Copy ","last":false}')).toEqual({
      type: 'text',
      token: 'Copy ',
      last: false,
    });
    expect(parseRelayFrame('{"type":"language","ttsLanguage":"es-US","transcriptionLanguage":"es-US"}')).toEqual({
      type: 'language',
      ttsLanguage: 'es-US',
      transcriptionLanguage: 'es-US',
    });
    expect(parseRelayFrame('not json')).toBeNull();
    expect(parseRelayFrame('{"type":"mystery"}')).toBeNull();
  });

  it('parses end frames whose handoffData is a JSON string', () => {
    const handoffData = JSON.stringify({
      ticketId: 'DSP-8421',
      rev: 2,
      unitId: 'UNIT-418',
      driverName: 'Marco Ruiz',
      corridor: 'I-80',
      milepost: 146,
      direction: 'EB',
      issueType: 'reefer_compressor_smoke',
      vendorName: 'Prairie Rapid Road Service',
      etaMin: 11,
      severity: 'CRITICAL',
      reason: 'hazmat_suspected',
      summary: 'Smoke at reefer compressor.',
      toolCount: 7,
    });
    const frame = parseRelayFrame(JSON.stringify({ type: 'end', handoffData }));
    expect(frame?.type).toBe('end');
    if (frame?.type !== 'end') throw new Error('expected end frame');
    expect(frame.handoffData?.ticketId).toBe('DSP-8421');
    expect(frame.handoffData?.milepost).toBe(146);
    expect(frame.handoffData?.severity).toBe('CRITICAL');
    expect(frame.handoffData?.toolCount).toBe(7);
  });

  it('normalizes object, nested and empty handoffData', () => {
    expect(parseHandoffData({ handoffPacket: { ticketId: 'DSP-1', rev: '3' }, reasonCode: 'live-agent-handoff' })).toMatchObject({
      ticketId: 'DSP-1',
      rev: 3,
      reason: 'live-agent-handoff',
      severity: 'UNSPECIFIED',
    });
    expect(parseHandoffData('')).toBeNull();
    expect(parseHandoffData('{broken')).toBeNull();
    expect(parseRelayFrame('{"type":"end"}')).toEqual({ type: 'end', handoffData: null });
  });

  it('accepts only well-formed console messages', () => {
    expect(parseConsoleMessage('{"type":"tool","toolCall":{"id":1}}')?.type).toBe('tool');
    expect(parseConsoleMessage('{"type":"state"}')).toBeNull();
    expect(parseConsoleMessage('[]')).toBeNull();
  });

  it('derives ws/wss URLs from the page origin', () => {
    expect(wsUrl('/ws/relay', { protocol: 'https:', host: 'yardline.example' })).toBe('wss://yardline.example/ws/relay');
    expect(wsUrl('ws/console/YL-1', { protocol: 'http:', host: 'localhost:5175' })).toBe('ws://localhost:5175/ws/console/YL-1');
  });

  it('keeps a stable sessionId in storage', () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    const first = getStableSessionId(store);
    expect(first).toMatch(/^SIM-[A-Z0-9]{8}$/);
    expect(getStableSessionId(store)).toBe(first);
    mem.set(SESSION_STORAGE_KEY, '<script>');
    expect(getStableSessionId(store)).not.toBe('<script>');
    expect(getStableSessionId(null)).toMatch(/^SIM-/);
  });

  it('keeps a stored ID that watches phone calls, whatever its shape', () => {
    for (const watched of ['YL-DEMO01', 'YL-X4254C2Q', 'dispatch-desk-1']) {
      expect(getStableSessionId({ getItem: () => watched, setItem: () => undefined })).toBe(watched);
    }
  });

  it('keeps simulator and real-call IDs in separate namespaces', () => {
    expect(isSimSessionId(createSessionId())).toBe(true);
    const real = createCallSessionId();
    expect(real).toMatch(/^YL-CALL-[A-Z0-9]{8}$/);
    expect(isSimSessionId(real)).toBe(false);
  });
});

// The server's demo vendors, as find_nearest_vendors returns them at MP 142.
const DEMO_VENDORS = [
  { id: 'VND-MILLER', name: 'Miller Heavy Wrecker', shortName: 'Miller Wrecker', milepost: 130, distanceMiles: 12, liveEtaMin: 59 },
  { id: 'VND-PRAIRIE', name: 'Prairie Rapid Tire & Reefer', shortName: 'Prairie Rapid', milepost: 144, distanceMiles: 2, liveEtaMin: 19 },
  { id: 'VND-APEX', name: 'Apex Cold-Chain Mobile Tech', shortName: 'Apex Cold-Chain', milepost: 152, distanceMiles: 10, liveEtaMin: 36 },
];

function sceneInput(width: number, height: number, overrides: Partial<SceneInput> = {}): SceneInput {
  return {
    width,
    height,
    unit: { mp: 146, direction: 'EB', title: 'Unit 418', chip: 'MP 146 EB', sub: 'Reefer + tire · Reefer −4°F' },
    ghostMp: 142,
    vendors: DEMO_VENDORS.map((v) => ({
      id: v.id,
      name: vendorLabel(v),
      meta: vendorMeta(v),
      mp: v.milepost,
      assigned: v.id === 'VND-PRAIRIE',
    })),
    etaText: '19 min',
    ...overrides,
  };
}

describe('corridor projection', () => {
  const f = mapFrame(1280, 800);

  it('clears the floating dock and the viewport edge', () => {
    expect(DOCK_RIGHT).toBe(406);
    expect(MAP_CLEAR_LEFT).toBeGreaterThan(DOCK_RIGHT);
    expect(f.x0).toBeGreaterThanOrEqual(MAP_CLEAR_LEFT);
    expect(f.x1).toBeLessThanOrEqual(1280 - 16);
  });

  it('maps corridor ends to the frame edges and MP 145 to the middle', () => {
    expect(projectMilepost(CORRIDOR_START_MP, f).x).toBe(f.x0);
    expect(projectMilepost(CORRIDOR_END_MP, f).x).toBe(f.x1);
    expect(projectMilepost(145, f).x).toBeCloseTo((f.x0 + f.x1) / 2, 6);
  });

  it('puts every projected milepost on the interstate curve', () => {
    for (let mp = CORRIDOR_START_MP; mp <= CORRIDOR_END_MP; mp += 0.5) {
      const p = projectMilepost(mp, f);
      expect(p.y).toBeCloseTo(roadY(p.x, f), 6);
    }
  });

  it('moves the unit 4 miles from MP 142 to MP 146 by 4/50 of the corridor', () => {
    const delta = projectMilepost(146, f).x - projectMilepost(142, f).x;
    expect(delta).toBeCloseTo(((f.x1 - f.x0) * 4) / 50, 6);
    expect(f.pxPerMile).toBeCloseTo((f.x1 - f.x0) / 50, 6);
  });

  it('is monotonic eastbound and clamps out-of-corridor mileposts', () => {
    for (let mp = CORRIDOR_START_MP; mp < CORRIDOR_END_MP; mp += 1) {
      expect(projectMilepost(mp, f).x).toBeLessThan(projectMilepost(mp + 1, f).x);
    }
    expect(projectMilepost(90, f).x).toBe(f.x0);
    expect(projectMilepost(240, f).x).toBe(f.x1);
  });

  it('keeps the interstate gently curved and the river clear of it', () => {
    for (let x = 0; x <= 1280; x += 2) {
      const slope = Math.abs(roadY(x + 1, f) - roadY(x, f));
      expect(slope).toBeLessThan(0.25);
      expect(roadY(x, f) - riverY(x, f)).toBeGreaterThan(20);
    }
  });

  it('ticks every mile with majors every five', () => {
    const ticks = milepostTicks();
    expect(ticks).toHaveLength(51);
    expect(ticks.filter((t) => t.major).map((t) => t.mp)).toEqual([120, 125, 130, 135, 140, 145, 150, 155, 160, 165, 170]);
  });
});

describe('map labels', () => {
  it('formats unit and milepost labels in sentence case', () => {
    expect(unitTitle('UNIT-418')).toBe('Unit 418');
    expect(unitTitle(null)).toBe('Unknown unit');
    expect(mpLabel(146, 'eb')).toBe('MP 146 EB');
    expect(mpLabel(146.5, 'WB')).toBe('MP 146.5 WB');
  });

  it('labels vendors with full short names, distance and live ETA that fit their plates', () => {
    expect(DEMO_VENDORS.map(vendorLabel)).toEqual(['Miller Wrecker', 'Prairie Rapid', 'Apex Cold-Chain']);
    expect(vendorMeta(DEMO_VENDORS[1])).toBe('MP 144 · 2 mi · 19 min');
    for (const v of DEMO_VENDORS) {
      const w = plateWidth(vendorLabel(v), vendorMeta(v));
      expect(w).toBeGreaterThanOrEqual(vendorLabel(v).length * NAME_FONT.charW + 24);
      expect(w).toBeGreaterThanOrEqual(vendorMeta(v).length * META_FONT.charW + 24);
      expect(vendorLabel(v)).not.toContain('…');
    }
  });

  it('lays out tags without overlap', () => {
    const slots = layoutTags(
      [
        { id: 'apex', x: 700 },
        { id: 'prairie', x: 640 },
        { id: 'miller', x: 500 },
      ],
      112,
      6,
    );
    expect(slots.map((s) => s.id)).toEqual(['miller', 'prairie', 'apex']);
    for (let i = 1; i < slots.length; i += 1) expect(slots[i].x - slots[i - 1].x).toBeGreaterThanOrEqual(117.999);
  });

  it('pulls crowded plates back inside the right edge', () => {
    const slots = layoutTags([{ id: 'a', x: 590 }, { id: 'b', x: 595 }], 100, 6, 600);
    expect(slots[1].x + 100).toBe(600);
    expect(slots[1].x - (slots[0].x + 100)).toBe(6);
  });

  it('finds the relocation ghost from the latest milepost amendment', () => {
    const revisions = [
      { rev: 1, changes: [] },
      { rev: 2, changes: ['milepost: 142 -> 146', 'issueType: tire -> reefer_and_tire'] },
    ];
    expect(relocationFrom(revisions, 146)).toBe(142);
    expect(relocationFrom([...revisions, { rev: 3, changes: ['vendor: Prairie Rapid -> Apex'] }], 146)).toBe(142);
    expect(relocationFrom([...revisions, { rev: 3, changes: ['milepost: 146 -> 149'] }], 149)).toBe(146);
    expect(relocationFrom(revisions, 149)).toBeNull();
    expect(relocationFrom([{ rev: 1, changes: [] }], 142)).toBeNull();
  });
});

describe('map scene placement', () => {
  const sizes: [number, number][] = [
    [1280, 800],
    [1440, 900],
    [1920, 1080],
    [1180, 760],
  ];
  const states: [string, Partial<SceneInput>][] = [
    ['idle', { unit: null, ghostMp: null, etaText: null, vendors: sceneInput(0, 0).vendors.map((v) => ({ ...v, assigned: false })) }],
    ['rev 1 at MP 142', { unit: { mp: 142, direction: 'EB', title: 'Unit 418', chip: 'MP 142 EB', sub: 'Tire · Reefer −4°F' }, ghostMp: null }],
    ['rev 2 relocated to MP 146', {}],
    ['handoff', { unit: { mp: 146, direction: 'EB', title: 'Unit 418', chip: 'MP 146 EB', sub: 'Supervisor handoff in progress' } }],
    ['booked far vendor', { vendors: sceneInput(0, 0).vendors.map((v) => ({ ...v, assigned: v.id === 'VND-APEX' })), etaText: '36 min' }],
    ['westbound unit', { unit: { mp: 156, direction: 'WB', title: 'Unit 205', chip: 'MP 156 WB', sub: 'Tire' }, ghostMp: 160 }],
  ];

  for (const [w, h] of sizes) {
    for (const [name, overrides] of states) {
      it(`keeps every marker clear of the dock and of each other at ${w}×${h} (${name})`, () => {
        const scene = buildScene(sceneInput(w, h, overrides));
        const rects = sceneRects(scene);
        for (const { id, rect } of rects) {
          expect(rect.x, id).toBeGreaterThanOrEqual(MAP_CLEAR_LEFT - 1e-6);
          expect(rect.x + rect.w, id).toBeLessThanOrEqual(w - 16 + 1e-6);
          expect(rect.y, id).toBeGreaterThanOrEqual(scene.frame.top - 1e-6);
          expect(rect.y + rect.h, id).toBeLessThanOrEqual(scene.frame.bottom + 1e-6);
        }
        for (let i = 0; i < rects.length; i += 1) {
          for (let j = i + 1; j < rects.length; j += 1) {
            expect(overlaps(rects[i].rect, rects[j].rect), `${rects[i].id} × ${rects[j].id}`).toBe(false);
          }
        }
      });
    }
  }

  it('draws the relocation trail, route and ETA pill for the Rev 2 story', () => {
    const scene = buildScene(sceneInput(1280, 800));
    expect(scene.unit).not.toBeNull();
    expect(scene.ghost?.text).toBe('MP 142 → MP 146');
    expect(scene.ghost!.pin.x).toBeLessThan(scene.unit!.pin.x);
    expect(scene.route).not.toBeNull();
    const booked = scene.vendors.find((v) => v.assigned)!;
    expect(scene.route![0]).toEqual(booked.pin);
    expect(scene.route![scene.route!.length - 1].x).toBeCloseTo(scene.unit!.pin.x, 6);
    expect(scene.eta).not.toBeNull();
    // The unit sits on the eastbound (south) carriageway.
    expect(scene.unit!.pin.y).toBeGreaterThan(projectMilepost(146, scene.frame).y);
  });

  it('places vendor plates in order with real gaps', () => {
    const scene = buildScene(sceneInput(1280, 800));
    const plates = [...scene.vendors].sort((a, b) => a.plate.x - b.plate.x);
    expect(plates.map((p) => p.id)).toEqual(['VND-MILLER', 'VND-PRAIRIE', 'VND-APEX']);
    for (let i = 1; i < plates.length; i += 1) {
      expect(plates[i].plate.x).toBeGreaterThanOrEqual(plates[i - 1].plate.x + plates[i - 1].plate.w + 10 - 1e-6);
    }
  });

  it('omits the route and ghost when nothing is booked or moved', () => {
    const scene = buildScene(sceneInput(1280, 800, { unit: null, ghostMp: 142 }));
    expect(scene.ghost).toBeNull();
    expect(scene.route).toBeNull();
    expect(scene.eta).toBeNull();
  });
});

describe('operator console key', () => {
  function memoryStore() {
    const data = new Map<string, string>();
    return {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
      data,
    };
  }

  it('stores a trimmed token-safe key and clears empty or unsafe input', () => {
    const store = memoryStore();
    expect(setConsoleKey('  op-key_2.x~  ', store)).toBe('op-key_2.x~');
    expect(store.data.get(CONSOLE_KEY_STORAGE_KEY)).toBe('op-key_2.x~');
    expect(getConsoleKey(store)).toBe('op-key_2.x~');
    expect(setConsoleKey('has space', store)).toBe('');
    expect(store.data.has(CONSOLE_KEY_STORAGE_KEY)).toBe(false);
    expect(setConsoleKey('', store)).toBe('');
    expect(getConsoleKey(null)).toBe('');
  });

  it('sends the key as a REST header and a WebSocket subprotocol only when set', () => {
    expect(consoleHeaders('op-key')).toEqual({ 'X-Console-Api-Key': 'op-key' });
    expect(consoleHeaders('')).toEqual({});
    expect(consoleSubprotocols('op-key')).toEqual(['yardline', 'auth.op-key']);
    expect(consoleSubprotocols('')).toEqual([]);
  });
});

describe('PIN lockout and vendor snapshot fields', () => {
  it('normalizes lockout state and vendor short names', () => {
    const snap = normalizeSnapshot({
      sessionId: 'YL-TEST01',
      state: { pinAttemptsRemaining: 0, pinLockedUntil: 1000060.5 },
      vendors: [
        { vendorId: 'VND-APEX', name: 'Apex Cold-Chain Mobile Tech', shortName: 'Apex Cold-Chain' },
        { vendorId: 'VND-X', name: 'Northern Plains Diesel Works' },
      ],
    });
    expect(snap.state.pinAttemptsRemaining).toBe(0);
    expect(snap.state.pinLockedUntil).toBe(1000060.5);
    expect(snap.vendors.map((v) => v.shortName)).toEqual(['Apex Cold-Chain', 'Northern Plains']);
    const idle = normalizeSnapshot({ sessionId: 'YL-TEST01', state: {} });
    expect(idle.state.pinLockedUntil).toBeNull();
    expect(idle.state.pinAttemptsRemaining).toBe(5);
  });

  it('normalizes a server ticket that has no status field', () => {
    const snap = normalizeSnapshot({
      sessionId: 'YL-TEST01',
      state: {},
      activeTicket: {
        ticketId: 'DSP-8421', rev: 2, unitId: 'UNIT-418', corridor: 'I-80', milepost: 146, direction: 'EB',
        issueType: 'reefer_and_tire', vendorId: 'VND-PRAIRIE', vendorName: 'Prairie Rapid Tire & Reefer',
        priority: 'CRITICAL', etaMin: 19,
      },
    });
    expect(snap.activeTicket).toMatchObject({ ticketId: 'DSP-8421', rev: 2, milepost: 146, status: 'DISPATCHED' });
  });

  it('counts down whole seconds of lockout', () => {
    expect(lockSecondsLeft(null, 0)).toBe(0);
    expect(lockSecondsLeft(1060, 1_000_000)).toBe(60);
    expect(lockSecondsLeft(1060, 1_059_100)).toBe(1);
    expect(lockSecondsLeft(1060, 1_061_000)).toBe(0);
  });
});

describe('board and transcript helpers', () => {
  it('parses revision diffs', () => {
    expect(parseChange('milepost: 142 -> 146')).toEqual({ field: 'milepost', from: '142', to: '146' });
    expect(parseChange('vendor: Apex Towing → Prairie Rapid')).toEqual({ field: 'vendor', from: 'Apex Towing', to: 'Prairie Rapid' });
    expect(parseChange('Reefer trip added to issue')).toEqual({ field: null, from: null, to: 'Reefer trip added to issue' });
  });

  it('turns server changes into sentence-case diff chips', () => {
    expect(describeChange('milepost: 142 -> 146')).toEqual({ label: null, from: 'MP 142', to: 'MP 146' });
    expect(describeChange('issueType: tire -> reefer_and_tire')).toEqual({ label: 'Fault', from: 'Tire', to: 'Reefer + tire' });
    expect(describeChange('vendor: Miller -> Prairie Rapid')).toEqual({ label: 'Vendor', from: 'Miller', to: 'Prairie Rapid' });
    expect(sentence('CRITICAL')).toBe('Critical');
    expect(sentence('reefer_compressor_smoke')).toBe('Reefer compressor smoke');
  });

  it('reads the ETA change from audited dispatch results', () => {
    const call = (etaMin: number) => ({ name: 'create_or_update_dispatch', result: { etaMin } });
    expect(etaChange([call(26), { name: 'find_nearest_vendors', result: {} }, call(19)])).toEqual({ from: 26, to: 19 });
    expect(etaChange([call(19), call(19)])).toBeNull();
    expect(etaChange([call(19)])).toBeNull();
  });

  it('advances the three demo cues from server state', () => {
    expect(nextCueStep({ verified: false, rev: 0, handoff: false })).toBe(0);
    expect(nextCueStep({ verified: true, rev: 1, handoff: false })).toBe(1);
    expect(nextCueStep({ verified: true, rev: 2, handoff: false })).toBe(2);
    expect(nextCueStep({ verified: true, rev: 3, handoff: true })).toBe(3);
  });

  it('separates rolled-back tails from spoken text', () => {
    expect(splitInterrupted({ text: 'Copy that, Apex is', interrupted_tail: 'Apex is' })).toEqual({ spoken: 'Copy that,', tail: 'Apex is' });
    expect(splitInterrupted({ text: 'Copy that,', interrupted_tail: 'Apex is' })).toEqual({ spoken: 'Copy that,', tail: 'Apex is' });
    expect(splitInterrupted({ text: 'Done.', interrupted_tail: null })).toEqual({ spoken: 'Done.', tail: null });
  });

  it('summarizes tool args compactly', () => {
    expect(summarizeArgs({ pin: '4812', unitId: 'UNIT-418', milepost: 142, extra: true })).toBe('pin=4812 · unitId=UNIT-418 · milepost=142 · +1');
  });
});

describe('browser voice default', () => {
  it('keeps OS speech synthesis muted until the operator turns it on', () => {
    expect(new SpeechEngine().muted).toBe(true);
  });
});

describe('source hygiene', () => {
  const sources = import.meta.glob(['./**/*.{ts,tsx,css}', '!./**/*.test.ts'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  const files = Object.entries(sources);
  const css = sources['./styles.css'];

  it('scans the whole frontend', () => {
    const names = files.map(([n]) => n);
    expect(names).toEqual(
      expect.arrayContaining([
        './styles.css', './App.tsx', './voice.ts', './mapScene.ts', './lib/demo.ts', './lib/foley.ts',
        './components/CorridorMap.tsx', './components/DispatchDock.tsx', './components/ProtocolInspector.tsx',
      ]),
    );
  });

  it('has no colored left-border severity stripes', () => {
    for (const [name, src] of files) {
      expect(src, name).not.toMatch(/border-left|borderLeft|border-inline-start|borderInlineStart/);
    }
  });

  it('has no neon, purple or glow colors', () => {
    const hue = (hex: string) => {
      const n = hex.length === 4 ? hex.slice(1).split('').map((c) => c + c).join('') : hex.slice(1, 7);
      const [r, g, b] = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      if (d === 0) return { h: 0, s: 0 };
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return { h: (h * 60 + 360) % 360, s: d / (1 - Math.abs(max + min - 1)) };
    };
    for (const [name, src] of files) {
      expect(src, name).not.toMatch(/neon|purple|violet|magenta|fuchsia|#39ff14|#0ff\b|#00ffff/i);
      for (const [hex] of src.matchAll(/#[0-9a-f]{6}\b|#[0-9a-f]{3}\b/gi)) {
        const { h, s } = hue(hex);
        expect(s > 0.25 && h >= 255 && h <= 330, `${name} ${hex}`).toBe(false);
      }
    }
    // A glow is a blurred, unoffset shadow. Spread-only rings (0 0 0 Npx) are allowed.
    for (const m of css.matchAll(/box-shadow:\s*([^;]+);/g)) {
      expect(m[1], m[0]).not.toMatch(/(^|,)\s*(inset\s+)?0(px)?\s+0(px)?\s+[1-9]/);
    }
    expect(css).not.toMatch(/text-shadow|filter:\s*drop-shadow/);
  });

  it('keeps the drawer and marker shadows, and crisp chassis geometry on the dock', () => {
    expect(css).toContain('--shadow-dock: 0 12px 36px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06);');
    expect(css).toContain('--shadow-marker: 0 6px 20px rgba(15, 23, 42, 0.16);');
    expect(css).toMatch(/\.topbar\s*{[^}]*backdrop-filter:\s*blur\(12px\)/);
    expect(css).toMatch(/\.dock\s*{[^}]*width:\s*390px[^}]*border-radius:\s*6px/);
  });

  it('uses sentence case: no uppercase transforms and no shouted labels in markup', () => {
    expect(css).not.toMatch(/text-transform:\s*uppercase/);
    for (const [name, src] of files) {
      if (!name.endsWith('.tsx')) continue;
      // JSX text nodes of several all-caps words read as tracked section headers.
      // The one exception is the barge-in stamp, a requested status mark on a struck-through tail.
      const markup = src.replace('<span className="rolled-stamp">ROLLED BACK</span>', '');
      expect(markup, name).not.toMatch(/>\s*[A-Z]{3,}(?:\s+[A-Z]{3,}){1,}\s*</);
    }
  });

  it('never truncates map labels', () => {
    for (const name of ['./mapScene.ts', './components/CorridorMap.tsx']) {
      expect(sources[name], name).not.toMatch(/…|\.slice\(0,/);
    }
    expect(css).not.toMatch(/text-overflow:\s*ellipsis/);
  });

  it('keeps OS speech muted by default in the controller', () => {
    expect(sources['./useDispatch.ts']).toMatch(/\[muted, setMutedState\] = useState\(true\)/);
    expect(sources['./voice.ts']).toMatch(/muted = true;/);
  });

  it('has no console.log and no raw HTML injection', () => {
    for (const [name, src] of files) {
      expect(src, name).not.toMatch(/console\.log/);
      expect(src, name).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML\s*=|outerHTML|insertAdjacentHTML/);
    }
  });

  it('keeps the daylight palette', () => {
    expect(css).toContain('--land: #f2f1ec');
    expect(css).toContain('--sage: #e5eae0');
    expect(css).toContain('--river: #bfd9e8');
    expect(css).toContain('--grid: #e4e2db');
    expect(css).toContain('--orange: #ea580c');
    expect(css).toContain('--obsidian: #131720');
    expect(css).not.toMatch(/#0{3,6}\b/i);
  });
});
