import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DemoButton } from './App';
import { CallTranscript, liveView } from './components/CallTranscript';
import { CorridorMap } from './components/CorridorMap';
import { DispatchBoard } from './components/DispatchBoard';
import { ProtocolInspector } from './components/ProtocolInspector';
import { commitKeys, countRollbacks, languageSwitches } from './lib/telemetry';
import { arrowHead, buildScene, overlaps, sceneRects, vendorLabel, vendorMeta } from './mapScene';
import { normalizeSnapshot } from './relayClient';
import css from './styles.css?raw';

const HEARD = 'Dispatch DSP-8421, revision 1. Miller Heavy Wrecker,';
const TAIL = ' estimated arrival in 59 minutes at I-80, milepost 142 EB.';

const vendors = (mp: number) =>
  [
    ['VND-MILLER', 'Miller Heavy Wrecker', 'Miller Wrecker', 130, 42],
    ['VND-PRAIRIE', 'Prairie Rapid Tire & Reefer', 'Prairie Rapid', 144, 16],
    ['VND-APEX', 'Apex Cold-Chain Mobile Tech', 'Apex Cold-Chain', 152, 22],
  ].map(([vendorId, name, shortName, at, base]) => {
    const distanceMiles = Math.abs((at as number) - mp);
    return { vendorId, name, shortName, milepost: at, distanceMiles, liveEtaMin: (base as number) + Math.round(distanceMiles * 1.4) };
  });

/** The server's snapshot at the end of the replay. */
const final = normalizeSnapshot({
  sessionId: 'YL-DEMO-AAAAAAAA',
  state: { verified: true, unitId: 'UNIT-418', milepost: 146, direction: 'EB', issueType: 'reefer_and_tire', language: 'es-US' },
  unit: { unitId: 'UNIT-418', driverName: 'Marco Ruiz', reeferTempF: -4, milepost: 142, direction: 'EB' },
  vendors: vendors(146),
  activeTicket: {
    ticketId: 'DSP-8421', rev: 2, unitId: 'UNIT-418', milepost: 146, direction: 'EB', issueType: 'reefer_and_tire',
    vendorId: 'VND-PRAIRIE', vendorName: 'Prairie Rapid Tire & Reefer', etaMin: 19, priority: 'CRITICAL',
  },
  revisions: [
    { ticketId: 'DSP-8421', rev: 1, changes: [] },
    { ticketId: 'DSP-8421', rev: 2, changes: ['milepost: 142 -> 146', 'issueType: tire -> reefer_and_tire', 'vendor: Miller -> Prairie Rapid'] },
  ],
  smsLog: [{ ticketId: 'DSP-8421', rev: 1 }, { ticketId: 'DSP-8421', rev: 2 }],
  transcripts: [
    { turnIndex: 0, role: 'assistant', text: HEARD, interruptedTail: TAIL, latencyMs: 12 },
    { turnIndex: 1, role: 'user', text: 'Hola, cambia a milla 146.', language: 'es-US' },
    { turnIndex: 2, role: 'assistant', text: 'Me interrumpió.', language: 'es-US', latencyMs: 18 },
  ],
  protocolEvents: [
    { type: 'setup', data: {} },
    { type: 'rollback', data: {} },
    { type: 'language', data: { language: 'es-US' } },
  ],
  handoffPacket: { severity: 'EMERGENCY', reason: 'Reported fire or smoke', summary: 'EMERGENCY: Reported fire or smoke.' },
});

describe('relay telemetry', () => {
  it('counts rollbacks and language switches from the snapshot', () => {
    expect(countRollbacks(final.transcripts)).toBe(1);
    expect(languageSwitches(final.protocolEvents)).toEqual({ count: 1, route: 'en-US → es-US' });
    expect(languageSwitches([])).toEqual({ count: 0, route: 'en-US' });
    const back = [...final.protocolEvents, { frame_type: 'language', payload: { language: 'en-US' } }];
    expect(languageSwitches(back)).toEqual({ count: 2, route: 'es-US → en-US' });
  });

  it('chimes once per ticket revision and once for the supervisor brief', () => {
    expect(commitKeys(final)).toEqual(['DSP-8421:2', 'DSP-8421:1', 'handoff']);
    expect(commitKeys(normalizeSnapshot({ sessionId: 'x', state: {} }))).toEqual([]);
  });

  const inspector = (hmacVerified: boolean, signatureEnforced: boolean, liveReady?: boolean) =>
    renderToStaticMarkup(
      createElement(ProtocolInspector, {
        open: true,
        onClose: () => undefined,
        sessionId: final.sessionId,
        health: {
          status: 'ok', twilioConfigured: false, voiceSdkConfigured: false, outboundEnabled: false, smsEnabled: false,
          phoneNumber: null, llmProvider: 'mock', activeCalls: 1, version: '2.10.0', signatureEnforced,
        },
        latency: final.latency,
        events: final.protocolEvents,
        transcripts: final.transcripts,
        hmacVerified,
        consoleStatus: 'open',
        relayStatus: 'open',
        placeOutbound: async () => ({ ok: true, message: '' }),
        consoleKey: '',
        setConsoleKey: () => undefined,
        onSimulateGlitch: () => undefined,
        onSimulateSilenceNudge: () => true,
        onSimulatePartialCaption: () => true,
        initialPreflight: liveReady === undefined ? null : {
          version: '2.10.0',
          liveReady,
          checks: {
            twilioWebhookSignature: { enforced: liveReady, ready: liveReady },
            conversationRelayWss: { path: '/ws/relay', registered: true, httpsConfigured: liveReady, ready: liveReady },
            voiceSdkBrowserToken: { path: '/api/twilio/token', configured: liveReady, ready: liveReady },
            smsVendorAcceptWebhook: { path: '/twilio/vendor-reply', registered: true, ready: true },
            llmProvider: { provider: liveReady ? 'openai' : 'mock', mode: liveReady ? 'live' : 'mock', ready: liveReady },
            sqliteWrite: { ready: true },
          },
        },
      }),
    );

  it('shows the live counters in the Protocol Inspector header', () => {
    const html = inspector(false, false, false);
    expect(html).toContain('Protocol Inspector');
    for (const text of ['TTFT', '18 ms', 'Barge-in Rollbacks', 'Language Switches', 'en-US → es-US']) expect(html).toContain(text);
    expect(html).toMatch(/id="sim-line-glitch"[^>]*>Test Line Glitch<\/button><button[^>]*id="sim-silence-nudge"[^>]*>Test Silence Nudge/);
    expect(html).toContain('id="sim-partial-caption"');
    expect(html).toContain('Test Live Caption');
    expect(html).toContain('id="preflight-card"');
    expect(html).toContain('id="preflight-refresh"');
    expect(html).toContain('DEMO MODE');
    expect(html).toContain('SQLite WAL · ok');
    expect(html).toContain('Hide tokens');
    expect(inspector(true, true, true)).toContain('LIVE READY');
  });

  it('filters verbose outbound text tokens when initialHideTokens is enabled', () => {
    const html = renderToStaticMarkup(
      createElement(ProtocolInspector, {
        open: true,
        onClose: () => undefined,
        sessionId: final.sessionId,
        health: null,
        latency: final.latency,
        events: [
          { id: 1, direction: 'inbound', frame_type: 'prompt', payload: { voicePrompt: 'Unit 418 blowout' }, created_at: '2026-12-30T10:00:00Z' },
          { id: 2, direction: 'outbound', frame_type: 'text', payload: { token: 'Dispatching' }, created_at: '2026-12-30T10:00:01Z' },
        ],
        transcripts: final.transcripts,
        hmacVerified: false,
        consoleStatus: 'open',
        relayStatus: 'open',
        placeOutbound: async () => ({ ok: true, message: '' }),
        consoleKey: '',
        setConsoleKey: () => undefined,
        initialHideTokens: true,
      }),
    );
    expect(html).toContain('Hide tokens (1)');
    expect(html).toContain('prompt');
    expect(html).not.toContain('>text<');
  });

  it('claims HMAC Verified only for a verified call', () => {
    expect(inspector(true, true)).toContain('HMAC Verified');
    expect(inspector(false, true)).toContain('HMAC required');
    expect(inspector(false, false)).toContain('HMAC off · simulator');
    expect(inspector(false, false)).not.toContain('HMAC Verified');
    expect(normalizeSnapshot({ state: {}, hmacVerified: 'yes' }).hmacVerified).toBe(false);
  });
});

describe('replay surfaces', () => {
  it('strikes the unheard tail and stamps it ROLLED BACK', () => {
    const html = renderToStaticMarkup(
      createElement(CallTranscript, { transcripts: final.transcripts, streaming: null, interruptions: 1, partialPrompt: null }),
    );
    expect(html).toContain(`class="rolled" title="Rolled back by barge-in, never heard by the driver">${TAIL.trim()}<`);
    expect(html).toContain('ROLLED BACK');
    expect(html).toContain('utteranceUntilInterrupt');
  });

  it('renders redacted interim speech before any finalized turns', () => {
    const { partialPrompt } = normalizeSnapshot({ partialPrompt: 'Driver PIN ••' });
    const html = renderToStaticMarkup(
      createElement(CallTranscript, { transcripts: [], streaming: null, interruptions: 0, partialPrompt }),
    );
    expect(html).toContain('Driver speaking…');
    expect(html).toContain('Driver PIN ••');
    expect(normalizeSnapshot({}).partialPrompt).toBeNull();
  });

  it('shows one copy of a reply while it is voiced, then the stored rollback', () => {
    const full = HEARD + TAIL;
    const stored = { role: 'assistant' as const, text: full, interrupted_tail: null };
    const user = { role: 'user' as const, text: 'hi', interrupted_tail: null };
    expect(liveView([user, stored], { text: full, interrupted: false })).toEqual({ turns: [user], live: true });
    expect(liveView([user], { text: full, interrupted: false })).toEqual({ turns: [user], live: true });
    expect(liveView([stored, user], null)).toEqual({ turns: [stored, user], live: false });
    expect(liveView([stored, user], { text: full, interrupted: false })).toEqual({ turns: [stored, user], live: false });
    expect(liveView([user, stored], { text: full, interrupted: true })).toEqual({ turns: [user], live: true });
    const rolled = { ...stored, text: HEARD, interrupted_tail: TAIL };
    expect(liveView([rolled, user], { text: full, interrupted: true })).toEqual({ turns: [rolled, user], live: false });
  });

  it('presents the supervisor brief before the warm transfer', () => {
    const board = (briefing: boolean) =>
      renderToStaticMarkup(
        createElement(DispatchBoard, { snapshot: final, handoff: final.handoffPacket, toolCalls: [], briefing }),
      );
    const before = board(true);
    expect(before).toContain('Supervisor Whisper Brief');
    expect(before).toContain('Yardline handoff briefing. EMERGENCY: Reported fire or smoke.');
    expect(before).toContain('<li class="now"><span>Whisper brief</span></li><li><span>Warm transfer</span></li>');
    expect(board(false)).toContain('<li class="done"><span>Whisper brief</span></li><li class="now"><span>Warm transfer</span></li>');
  });

  it('folds the revision diff into the work order beside the brief', () => {
    const toolCalls = [59, 19].map((etaMin, id) => ({
      id, name: 'create_or_update_dispatch', args: {}, result: { etaMin }, status: 'ok', latencyMs: 1, createdAt: '',
    }));
    const board = (handoff: boolean) =>
      renderToStaticMarkup(
        createElement(DispatchBoard, { snapshot: final, handoff: handoff ? final.handoffPacket : null, toolCalls }),
      );
    for (const html of [board(true), board(false)]) {
      for (const text of ['MP 142', 'MP 146', 'Reefer + tire', 'Miller', 'Prairie Rapid', '19 min']) expect(html).toContain(text);
      expect(html.split('class="chips"')).toHaveLength(2);
    }
    expect(board(true)).not.toContain('<section class="changes">');
    expect(board(false)).toContain('<section class="changes">');
  });

  it('labels the demo button and gates it on signed deployments', () => {
    const button = (running: boolean, unavailable: boolean) =>
      renderToStaticMarkup(createElement(DemoButton, { running, unavailable, onStart: () => undefined, onStop: () => undefined }));
    expect(button(false, false)).toContain('Demo Call');
    expect(button(false, false)).not.toContain('disabled');
    expect(button(false, true)).toContain('disabled=""');
    expect(button(true, false)).toContain('Stop demo');
    expect(button(true, true)).not.toContain('disabled');
  });
});

describe('MP 142 to MP 146 relocation', () => {
  const html = renderToStaticMarkup(createElement(CorridorMap, { snapshot: final, handoff: final.handoffPacket }));

  it('draws the vector trail, the swapped route and a pulsing pin', () => {
    expect(html).toContain('MP 142 → MP 146');
    expect(html).toContain('class="trail-line" pathLength="1"');
    expect(html).toContain('class="trail-head"');
    expect(html).toContain('class="route-line" pathLength="1"');
    expect(html).toContain('class="beacon-ring late"');
    expect(html).toContain('class="vendor-plate on"');
  });

  it('points the arrow the way the unit moved', () => {
    expect(arrowHead([{ x: 0, y: 0 }, { x: 10, y: 0 }])).toBe('M10.0 0.0L2.0 4.8L2.0 -4.8Z');
    expect(arrowHead([{ x: 0, y: 0 }])).toBe('');
  });

  it('turns every map animation off for reduced motion', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const rule of ['animation-duration: 1ms', 'animation-delay: 0ms', 'transition-duration: 1ms', 'transition-delay: 0ms']) {
      expect(reduced).toContain(`${rule} !important`);
    }
    // Drawn paths rest fully drawn, so cutting the animation short leaves them visible.
    expect(css).toMatch(/@keyframes draw\s*{\s*from\s*{\s*stroke-dashoffset: 1;/);
  });

  for (const [name, mp, assigned, ghostMp, eta] of [
    ['Rev 1 booked with Miller', 142, 'VND-MILLER', null, '59 min'],
    ['Rev 2 swapped to Prairie Rapid', 146, 'VND-PRAIRIE', 142, '19 min'],
  ] as const) {
    it(`keeps every plate unclipped and clear at 1280×800: ${name}`, () => {
      const scene = buildScene({
        width: 1280,
        height: 800,
        unit: { mp, direction: 'EB', title: 'Unit 418', chip: `MP ${mp} EB`, sub: 'Reefer + tire · Reefer −4°F' },
        ghostMp,
        vendors: normalizeSnapshot({ state: {}, vendors: vendors(mp) }).vendors.map((v) => ({
          id: v.id, name: vendorLabel(v), meta: vendorMeta(v), mp: v.milepost, assigned: v.id === assigned,
        })),
        etaText: eta,
      });
      expect(scene.route).not.toBeNull();
      expect(scene.eta).not.toBeNull();
      expect(scene.ghost === null).toBe(ghostMp === null);
      const rects = sceneRects(scene);
      for (const [i, { id, rect }] of rects.entries()) {
        expect(rect.x + rect.w, id).toBeLessThanOrEqual(1264);
        expect(rect.y + rect.h, id).toBeLessThanOrEqual(scene.frame.bottom);
        for (const other of rects.slice(i + 1)) expect(overlaps(rect, other.rect), `${id} × ${other.id}`).toBe(false);
      }
    });
  }
});
