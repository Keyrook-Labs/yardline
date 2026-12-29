/** v2.4: the shift brief's Markdown, redaction, export and drawer, and the simulator's console key. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShiftBriefDrawer, ShiftBriefView } from '../components/ShiftBriefDrawer';
import { CONSOLE_KEY_STORAGE_KEY, RelayClient } from '../relayClient';
import {
  escapeMarkdown,
  fetchShiftSummary,
  formatShiftBrief,
  formatUsd,
  redact,
  saveShiftBrief,
  shiftBriefFilename,
  type ShiftDispatch,
  type ShiftIncident,
  type ShiftSummary,
} from './shiftBrief';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tire: ShiftDispatch = {
  ticketId: 'DSP-8421', rev: 2, poNumber: 'PO-8421-2', corridor: 'I-80', mileposts: [142, 146], direction: 'EB',
  fault: 'reefer_and_tire', reeferTempF: null, vendorName: 'Prairie Rapid Tire & Reefer', certifiedTech: false,
  etaMin: 19, slaMinutes: 60, slaMarginMin: 40, bookedInSec: 9, baselineMin: 20, minutesSaved: 19,
  languages: ['en-US', 'es-US'], languageSwitches: 1, risk: 'spoilage', valueProtectedUsd: 240000, valueAtRiskUsd: 0,
  detentionAvoidedUsd: 24,
};

const marco: ShiftIncident = {
  unitId: 'UNIT-418', driverName: 'Marco Ruiz', vehicle: 'Volvo VNL 860',
  cargo: 'Cold-Chain Pharmaceuticals (-4°F · SLA Critical)', loadValueUsd: 240000,
  spoilRisk: 'A temperature excursion rejects the whole pharma load', detentionUsdPerHour: 75,
  status: 'within_sla', live: false, caller: '•••• 0123', simulated: false,
  escalation: { severity: 'EMERGENCY', reason: 'Reported fire or smoke' }, supersededTickets: 1, dispatch: tire,
};

const elena: ShiftIncident = {
  ...marco, unitId: 'UNIT-205', driverName: 'Elena Morales', cargo: 'Fresh Dairy & Produce (perishable · 34°F setpoint)',
  loadValueUsd: 68000, status: 'at_risk', caller: null, simulated: true, escalation: null, supersededTickets: 0,
  dispatch: {
    ...tire, ticketId: 'DSP-8422', fault: 'reefer', reeferTempF: 42, vendorName: 'Platte Valley ThermoKing Mobile',
    mileposts: [184], direction: 'WB', slaMinutes: 45, slaMarginMin: -4, languages: ['es-US'], languageSwitches: 0,
    valueProtectedUsd: 0, valueAtRiskUsd: 68000,
  },
};

const summary: ShiftSummary = {
  schema: 'yardline.shift/v1',
  generatedAt: '2026-12-29T13:05:09Z',
  server: { version: '2.5.0' },
  window: { hours: 12 },
  assumptions: ['Fleet, vendors and manifest values are synthetic demo data.'],
  totals: {
    dispatches: 2, atRisk: 1, bilingualHandoffs: 1, slaMinutesSaved: 38, loadValueProtectedUsd: 240000,
    loadValueAtRiskUsd: 68000, detentionAvoidedUsd: 48, supervisorEscalations: 2, unverifiedEscalations: 1,
  },
  incidents: [marco, elena],
};

describe('shift brief Markdown', () => {
  it('writes totals, follow-ups, one section per unit and the method', () => {
    const text = formatShiftBrief(summary);
    for (const line of [
      '# Yardline shift operations & ROI brief',
      'I-80 Nebraska fleet dispatch · last 12 hours · generated 2026-12-29 13:05 UTC · Yardline 2.5.0',
      '| Dispatches resolved (vendor booked) | 2 |',
      '| Cargo / cold-chain load value protected | $240,000 |',
      '| Load value at risk | $68,000 |',
      '| SLA minutes saved vs manual dispatch | 38 |',
      '| EN↔ES mid-call handoffs, no interpreter hold | 1 |',
      '- Unit 418: supervisor escalation (Emergency), Reported fire or smoke.',
      '- Unit 205: Platte Valley ThermoKing Mobile is booked but 4 min past the 45-min SLA, $68,000 load at risk.',
      '- Supervisor requests from callers who had not verified a PIN: 1.',
      '### Unit 418 · Marco Ruiz · Within SLA',
      '- Location: I-80 MP 142 → MP 146 EB',
      '- Vendor: Prairie Rapid Tire & Reefer · ETA 19 min · 40 min inside the 60-min SLA',
      '- Load: $240,000 declared, Cold-Chain Pharmaceuticals (-4°F · SLA Critical) · spoilage risk · protected',
      '- Spoil risk on the manifest: A temperature excursion rejects the whole pharma load',
      '- Time saved: 19 min against a 20-min manual baseline (booked 9 s after answer)',
      '- Language: EN → ES, 1 mid-call switch',
      '- Caller: •••• 0123',
      '- Earlier tickets for this unit on the shift, not counted twice: 1',
      '### Unit 205 · Elena Morales · At risk',
      '- Fault: Reefer · cargo +42°F',
      '- Caller: browser simulator',
      '## How the figures are computed',
      '_Modeled figures on synthetic demo data. No vendor has been contacted._',
    ]) {
      expect(text).toContain(line);
    }
    expect(text).toContain('**at risk**');
  });

  it('reports a quiet shift without inventing incidents', () => {
    const idle = { ...marco, status: 'no_dispatch' as const, escalation: null, dispatch: null, caller: null };
    const text = formatShiftBrief({
      ...summary, incidents: [idle], totals: { ...summary.totals, unverifiedEscalations: 0 },
    });
    expect(text).toContain('- Nothing open.');
    expect(text).toContain('### Unit 418 · Marco Ruiz · No dispatch this shift');
    expect(text).not.toContain('- Ticket:');
  });

  it('escapes recorded strings so they cannot open a table, link, tag or second line', () => {
    expect(escapeMarkdown('a|b *c* _d_ [e](f) <g> `h` #i ~j \\k')).toBe(
      'a\\|b \\*c\\* \\_d\\_ \\[e\\](f) \\<g\\> \\`h\\` \\#i \\~j \\\\k',
    );
    const hostile = {
      ...marco,
      driverName: 'Marco |\n## Fake <img src=x onerror=alert(1)>',
      escalation: { severity: 'URGENT', reason: '[click](javascript:x) *now*' },
    };
    const text = formatShiftBrief({ ...summary, incidents: [hostile] });
    expect(text).toContain('Marco \\| \\#\\# Fake \\<img src=x onerror=alert(1)\\>');
    expect(text).toContain('\\[click\\](javascript:x) \\*now\\*');
    expect(text).not.toMatch(/^## Fake/m);
    // The angle bracket is backslash-escaped, so no renderer reads it as a tag.
    expect(text).not.toMatch(/(?<!\\)<img/);
  });

  it('masks phone numbers and Twilio and model keys a second time', () => {
    const twilioKey = `SK${'fedcba9876543210'.repeat(2)}`;
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJTSzEyMyJ9.c2lnbmF0dXJl';
    expect(redact('call +1 (308) 555-0123 or 308.555.0144 or 555-0199')).toBe('call •••• 0123 or •••• 0144 or •••• 0199');
    expect(redact(`AC${'0123456789abcdef'.repeat(2)} ${twilioKey} sk-proj-Ab12Cd34Ef56 Bearer abcdefgh12345678 ${jwt}`)).toBe(
      'AC•••• SK•••• sk-•••• Bearer [redacted] [redacted token]',
    );
    // Dispatch facts and already-masked numbers pass unchanged.
    for (const fact of ['DSP-8421', 'PO-8421-2', 'I-80 MP 146 EB', '$240,000', '2026-12-29T13:05:09Z', '•••• 0123']) {
      expect(redact(fact)).toBe(fact);
    }
    const leaky = { ...marco, driverName: 'Marco +13085550123', caller: twilioKey };
    const text = formatShiftBrief({ ...summary, incidents: [leaky] });
    expect(text).not.toMatch(/13085550123|SKfedc/);
    expect(text).toContain('Marco •••• 0123');
  });
});

/* v2.5: an invisible character cannot carry a number or key past redaction. Keys are built here in code. */
describe('redaction across invisible characters', () => {
  const zwsp = '\u200b';
  const hex = '0123456789abcdef'.repeat(2);
  const phone = ['+1', '402', '555', '0123'].join(zwsp);
  const spanish = '¡Espere! Soy la señora Muñoz; el camión está aquí en México, rápido, según último aviso.';

  it.each([
    ['a zero-width space split', phone, '•••• 0123'],
    ['a byte order mark and soft hyphens', '\ufeff308\u00ad-555\u00ad-0123', '•••• 0123'],
    ['joiners, a bidi mark and a control', '(4\u200d02) 55\u20605-01\u202e2\u00003', '•••• 0123'],
    ['no-break and figure spaces', '+1\u00a0402\u202f555\u20070123', '•••• 0123'],
    ['a split account SID', ['AC', hex].join(zwsp), 'AC••••'],
    ['a split API key SID', `SK${hex.slice(0, 7)}\u00ad${hex.slice(7)}`, 'SK••••'],
    ['a split model key', ['sk', '-proj-Ab12Cd34Ef56'].join(zwsp), 'sk-••••'],
    ['a split Google key', `AI\u2060za${'Ab3d'.repeat(8)}`, 'AIza••••'],
    ['a split bearer token', 'Bear\ufeffer abcdefgh\u200b12345678', 'Bearer [redacted]'],
    ['a split JWT', 'eyJhbGciOiJIUzI1NiJ9\u200c.eyJpc3MiOiJTSzEyMyJ9\u200c.c2lnbmF0dXJl', '[redacted token]'],
  ])('masks a value hidden by %s', (_how, hidden, masked) => {
    expect(redact(`dato: ${hidden}, fin`)).toBe(`dato: ${masked}, fin`);
  });

  it('does not let dropping a character weld a number or key onto a neighbor', () => {
    expect(redact('Marco\u200b+14025550123')).toBe('Marco•••• 0123');
    expect(redact('4025550123\u200bext')).toBe('•••• 0123ext');
    expect(redact('4025550123\u200b4025550144')).toBe('•••• 0144');
    expect(redact(`x\u200bAC${hex}`)).toBe('xAC••••');
    expect(redact('x\u200bBearer abcdefgh12345678')).toBe('xBearer [redacted]');
  });

  it('keeps Spanish driver text, composed or decomposed, and the dispatch facts', () => {
    expect(redact(`${spanish} Mi número es ${phone}.`)).toBe(`${spanish} Mi número es •••• 0123.`);
    // A decomposed accent (n followed by U+0303) is part of a letter, not an invisible character.
    const decomposed = spanish.normalize('NFD');
    expect(decomposed).not.toBe(spanish);
    expect(redact(decomposed)).toBe(decomposed);
    expect(redact('DSP-8421\u200b · PO-8421-2 · MP 146 · $240,000\ufeff')).toBe('DSP-8421 · PO-8421-2 · MP 146 · $240,000');
  });

  it('writes no split number or key into the exported brief', () => {
    // Markdown escaping turns U+FEFF into a space, which would show a number that redaction had missed.
    const hostile = {
      ...marco,
      driverName: `Marco Muñoz ${phone}`,
      caller: ['AC', hex].join(zwsp),
      escalation: { severity: 'URGENT', reason: `Llámeme al +1\ufeff402\ufeff555\ufeff0144, está aquí` },
    };
    const text = formatShiftBrief({ ...summary, incidents: [hostile] });
    expect(text).toContain('Marco Muñoz •••• 0123');
    expect(text).toContain('- Caller: AC••••');
    expect(text).toContain('Llámeme al •••• 0144, está aquí');
    expect(text).not.toMatch(/402[\s\u200b]*555|0123456789abcdef|[\u200b\ufeff]/);
  });
});

describe('shift brief export', () => {
  it('names the file by date and saves Markdown', async () => {
    expect(shiftBriefFilename('2026-12-29T13:05:09Z')).toBe('yardline-shift-brief-2026-12-29.md');
    expect(shiftBriefFilename('../../etc')).toBe('yardline-shift-brief.md');
    expect(formatUsd(308000)).toBe('$308,000');
    const save = vi.fn();
    expect(saveShiftBrief(summary, save)).toBe('yardline-shift-brief-2026-12-29.md');
    const [blob, filename] = save.mock.calls[0];
    expect(filename).toBe('yardline-shift-brief-2026-12-29.md');
    expect(blob.type).toBe('text/markdown;charset=utf-8');
    expect(await blob.text()).toBe(formatShiftBrief(summary));
  });

  it('sends the console key, and says why when the server refuses', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(summary)));
    vi.stubGlobal('fetch', fetch);
    await expect(fetchShiftSummary('operator-key')).resolves.toEqual({ ok: true, summary });
    expect(fetch.mock.calls[0][0]).toBe('/api/shift/summary');
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ 'X-Console-Api-Key': 'operator-key' });

    for (const [status, body, message] of [
      [401, '{}', 'console key'],
      [500, '{}', 'status 500'],
      [200, '{"schema":"other"}', 'unexpected'],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
      await expect(fetchShiftSummary('')).resolves.toMatchObject({ ok: false, message: expect.stringContaining(message) });
    }
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))));
    await expect(fetchShiftSummary('')).resolves.toMatchObject({ ok: false, message: expect.stringContaining('unreachable') });
  });
});

describe('shift brief drawer', () => {
  it('shows the headline value, the figures and a status pill per unit', () => {
    const html = renderToStaticMarkup(createElement(ShiftBriefView, { summary }));
    for (const text of [
      '$240,000', '$68,000 still at risk', 'SLA minutes saved', 'Dispatches resolved', 'EN↔ES handoffs',
      'Unit 418', 'Unit 205', '<span class="status ok">Within SLA</span>', '<span class="status risk">At risk</span>',
      '>Emergency</span>', 'MP 142 → MP 146 EB', '•••• 0123', 'How the figures are computed',
    ]) {
      expect(html).toContain(text);
    }
  });

  it('offers no export before the ledger has loaded', () => {
    const html = renderToStaticMarkup(createElement(ShiftBriefDrawer, { open: true, onClose: () => undefined }));
    expect(html).toContain('Export Shift Brief (.md)');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Export Shift Brief/);
    expect(html).toContain('Reading the shift ledger');
  });
});

describe('simulator socket', () => {
  const sockets: { url: string; protocols?: string[] }[] = [];
  class Socket {
    static readonly OPEN = 1;
    readyState = 0;
    constructor(url: string, protocols?: string[]) {
      sockets.push({ url, protocols });
    }
  }

  it('opens /ws/sim, with the console key as a subprotocol when one is set', () => {
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('window', { location: { protocol: 'https:', host: 'yardline.example' } });
    const handlers = { onFrame: () => undefined, onStatus: () => undefined };
    new RelayClient('SIM-ABCDEFGH', handlers).connect();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => (k === CONSOLE_KEY_STORAGE_KEY ? 'operator-key' : null) });
    new RelayClient('SIM-ABCDEFGH', handlers).connect();
    expect(sockets).toEqual([
      { url: 'wss://yardline.example/ws/sim', protocols: undefined },
      { url: 'wss://yardline.example/ws/sim', protocols: ['yardline', 'auth.operator-key'] },
    ]);
  });
});
