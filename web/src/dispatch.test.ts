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
  getConsoleKey,
  getStableSessionId,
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
  MAP_PAD_X,
  META_FONT,
  NAME_FONT,
  etaPillX,
  layoutTags,
  milepostTicks,
  plateWidth,
  projectMilepost,
  relocationFrom,
  spanLabelX,
  vendorLabel,
  vendorMeta,
} from './components/CorridorMap';
import { parseChange } from './components/DispatchBoard';
import { splitInterrupted } from './components/CallTranscript';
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
    expect(first).toMatch(/^YL-[A-Z0-9]{8}$/);
    expect(getStableSessionId(store)).toBe(first);
    mem.set(SESSION_STORAGE_KEY, '<script>');
    expect(getStableSessionId(store)).not.toBe('<script>');
    expect(getStableSessionId(null)).toMatch(/^YL-/);
  });
});

describe('CorridorMap projection', () => {
  const width = 840;

  it('maps corridor ends to the padded edges and MP 145 to the center', () => {
    expect(projectMilepost(CORRIDOR_START_MP, width)).toBe(MAP_PAD_X);
    expect(projectMilepost(CORRIDOR_END_MP, width)).toBe(width - MAP_PAD_X);
    expect(projectMilepost(145, width)).toBe(width / 2);
  });

  it('moves the unit 4 miles from MP 142 to MP 146 by 4/50 of the strip', () => {
    const delta = projectMilepost(146, width) - projectMilepost(142, width);
    expect(delta).toBeCloseTo(((width - 2 * MAP_PAD_X) * 4) / 50, 6);
    expect(projectMilepost(130, width)).toBeLessThan(projectMilepost(144, width));
    expect(projectMilepost(144, width)).toBeLessThan(projectMilepost(152, width));
  });

  it('clamps out-of-corridor mileposts', () => {
    expect(projectMilepost(90, width)).toBe(MAP_PAD_X);
    expect(projectMilepost(240, width)).toBe(width - MAP_PAD_X);
  });

  it('ticks every mile with majors every five', () => {
    const ticks = milepostTicks();
    expect(ticks).toHaveLength(51);
    expect(ticks.filter((t) => t.major).map((t) => t.mp)).toEqual([120, 125, 130, 135, 140, 145, 150, 155, 160, 165, 170]);
  });

  it('lays out vendor tags without overlap', () => {
    const slots = layoutTags(
      [
        { id: 'apex', x: projectMilepost(152, 600) },
        { id: 'prairie', x: projectMilepost(144, 600) },
        { id: 'miller', x: projectMilepost(130, 600) },
      ],
      112,
      6,
    );
    expect(slots.map((s) => s.id)).toEqual(['miller', 'prairie', 'apex']);
    for (let i = 1; i < slots.length; i += 1) expect(slots[i].x - slots[i - 1].x).toBeGreaterThanOrEqual(117.999);
  });
});

describe('CorridorMap callouts', () => {
  // The server's demo vendors, as find_nearest_vendors returns them at MP 142.
  const vendors = [
    { id: 'VND-MILLER', name: 'Miller Heavy Wrecker', shortName: 'Miller Wrecker', milepost: 130, liveEtaMin: 59 },
    { id: 'VND-PRAIRIE', name: 'Prairie Rapid Tire & Reefer', shortName: 'Prairie Rapid', milepost: 144, liveEtaMin: 19 },
    { id: 'VND-APEX', name: 'Apex Cold-Chain Mobile Tech', shortName: 'Apex Cold-Chain', milepost: 152, liveEtaMin: 36 },
  ];

  it('labels vendors with full short names that fit their plates', () => {
    expect(vendors.map(vendorLabel)).toEqual(['Miller Wrecker', 'Prairie Rapid', 'Apex Cold-Chain']);
    for (const v of vendors) {
      const w = plateWidth(vendorLabel(v), vendorMeta(v));
      expect(w).toBeGreaterThanOrEqual(vendorLabel(v).length * NAME_FONT.charW + 16);
      expect(w).toBeGreaterThanOrEqual(vendorMeta(v).length * META_FONT.charW + 16);
      expect(vendorLabel(v)).not.toContain('…');
    }
  });

  it.each([1280 - 390 - 32, 700, 560])('places every plate without overlap inside a %ipx strip', (width) => {
    const plates = vendors.map((v) => ({
      id: v.id,
      x: projectMilepost(v.milepost, width),
      width: plateWidth(vendorLabel(v), vendorMeta(v)),
    }));
    const slots = layoutTags(plates, 0, 8, width - 4, 4);
    expect(slots[0].x).toBeGreaterThanOrEqual(4);
    expect(slots[slots.length - 1].x + slots[slots.length - 1].width).toBeLessThanOrEqual(width - 4 + 1e-6);
    for (let i = 1; i < slots.length; i += 1) {
      expect(slots[i].x).toBeGreaterThanOrEqual(slots[i - 1].x + slots[i - 1].width + 8 - 1e-6);
    }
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

  it('centers span labels that fit and sets the rest outside the ghost end', () => {
    expect(spanLabelX(100, 300, 80)).toEqual({ x: 200, anchor: 'middle' });
    expect(spanLabelX(383, 445, 96)).toEqual({ x: 377, anchor: 'end' });
    expect(spanLabelX(445, 383, 96)).toEqual({ x: 451, anchor: 'start' });
  });

  it('keeps the ETA pill on the route but clear of the unit marker', () => {
    expect(etaPillX(200, 600, 80, 40, 820)).toBe(400);
    expect(etaPillX(414, 445, 80, 40, 820)).toBe(445 - 10 - 40);
    expect(etaPillX(500, 445, 80, 40, 820)).toBe(445 + 10 + 40);
    expect(etaPillX(41, 45, 80, 40, 820)).toBe(80);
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

  it('separates rolled-back tails from spoken text', () => {
    expect(splitInterrupted({ text: 'Copy that, Apex is', interrupted_tail: 'Apex is' })).toEqual({ spoken: 'Copy that,', tail: 'Apex is' });
    expect(splitInterrupted({ text: 'Copy that,', interrupted_tail: 'Apex is' })).toEqual({ spoken: 'Copy that,', tail: 'Apex is' });
    expect(splitInterrupted({ text: 'Done.', interrupted_tail: null })).toEqual({ spoken: 'Done.', tail: null });
  });

  it('summarizes tool args compactly', () => {
    expect(summarizeArgs({ pin: '4812', unitId: 'UNIT-418', milepost: 142, extra: true })).toBe('pin=4812 · unitId=UNIT-418 · milepost=142 · +1');
  });
});

describe('source hygiene', () => {
  const sources = import.meta.glob(['./**/*.{ts,tsx,css}', '!./dispatch.test.ts'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  const files = Object.entries(sources);

  it('scans the whole frontend', () => {
    const names = files.map(([n]) => n);
    expect(names).toEqual(expect.arrayContaining(['./styles.css', './App.tsx', './voice.ts', './components/CorridorMap.tsx']));
  });

  it('has no colored left-border severity stripes', () => {
    for (const [name, src] of files) {
      expect(src, name).not.toMatch(/border-left|borderLeft|border-inline-start|borderInlineStart/);
    }
  });

  it('has no generic blurred drop shadows', () => {
    const css = sources['./styles.css'];
    for (const match of css.matchAll(/box-shadow:\s*([^;]+);/g)) {
      expect(match[1], match[0]).toMatch(/^(none|inset\s)/);
    }
    expect(css).not.toMatch(/filter:\s*drop-shadow/);
  });

  it('never truncates corridor labels with an ellipsis', () => {
    expect(sources['./components/CorridorMap.tsx']).not.toMatch(/…|\.slice\(0,/);
  });

  it('has no console.log and no raw HTML injection', () => {
    for (const [name, src] of files) {
      expect(src, name).not.toMatch(/console\.log/);
      expect(src, name).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML\s*=|outerHTML|insertAdjacentHTML/);
    }
  });

  it('keeps signal colors to the defined palette', () => {
    const css = sources['./styles.css'];
    expect(css).toContain('--orange: #e8541e');
    expect(css).toContain('--emerald: #15803d');
    expect(css).toContain('--amber: #b45309');
    expect(css).toContain('--ground: #f4f3ef');
    expect(css).not.toMatch(/#0{3,6}\b|neon|#39ff14|#00ffff/i);
  });
});
