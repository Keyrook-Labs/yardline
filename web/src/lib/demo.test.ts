import { afterEach, describe, expect, it, vi } from 'vitest';
import { RelayClient, SESSION_STORAGE_KEY } from '../relayClient';
import { SpeechEngine } from '../voice';
import {
  DEMO_SCRIPT,
  DEMO_STEPS,
  abortableSleep,
  bargeInIndex,
  createDemoSessionId,
  isDemoRequested,
  runDemo,
  type DemoHost,
} from './demo';

/** The dispatcher's replies, word for word as the backend replay test receives them. */
const REPLIES = {
  greeting:
    'Yardline fleet dispatch. Say or enter your four-digit driver PIN, or tell me if this is an emergency.',
  verified: 'Unit 418 verified. What happened on the road?',
  rev1: 'Dispatch DSP-8421, revision 1. Miller Heavy Wrecker, estimated arrival in 59 minutes at I-80, milepost 142 EB, pending their acceptance. The dispatch card is in the console.',
  rev2: 'Me interrumpió. Ajusto el reporte. Reporte DSP-8421, revisión 2. Prairie Rapid Tire & Reefer, llegada estimada en 19 minutos a I-80, milla 146 EB, pendiente de su confirmación. La revisión 1 de Miller queda cancelada. La tarjeta está en la consola.',
  notice: 'Si hay peligro inmediato, llame al 911. Voy a pasar el reporte al supervisor.',
};
const HEARD = 'Dispatch DSP-8421, revision 1. Miller Heavy Wrecker,';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('?demo=1 gating', () => {
  it('starts only for an exact demo=1 parameter', () => {
    expect(isDemoRequested('?demo=1')).toBe(true);
    expect(isDemoRequested('?foo=2&demo=1')).toBe(true);
    for (const search of ['', '?demo', '?demo=0', '?demo=10', '?demo=true', '?Demo=1', '?q=demo%3D1']) {
      expect(isDemoRequested(search), search).toBe(false);
    }
  });

  it('gives every run a fresh session that is never stored', () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => 'YL-OPERATOR', setItem });
    const runs = Array.from({ length: 20 }, createDemoSessionId);
    for (const id of runs) expect(id).toMatch(/^SIM-DEMO-[A-Z0-9]{8}$/);
    expect(new Set(runs).size).toBe(runs.length);
    expect(setItem).not.toHaveBeenCalledWith(SESSION_STORAGE_KEY, expect.anything());
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('replay script', () => {
  it('cuts in right after the vendor name, mid-reply', () => {
    expect(REPLIES.rev1.slice(0, bargeInIndex(REPLIES.rev1, DEMO_SCRIPT.bargeInAfter))).toBe(HEARD);
    expect(bargeInIndex('a'.repeat(50), DEMO_SCRIPT.bargeInAfter)).toBe(20);
  });

  it('wakes an abortable sleep as soon as the run is stopped', async () => {
    const run = new AbortController();
    const slept = abortableSleep(60_000, run.signal);
    run.abort();
    await slept;
    await abortableSleep(60_000, run.signal);
  });
});

/** A dispatcher that answers like the server, voiced by the console's real speech engine. */
function rig(log: string[]) {
  const engine = new SpeechEngine();
  const state = { replies: 0, text: '', verified: false, rev: 0, handedOff: false, digits: '' };
  const sent: Record<string, unknown>[] = [];
  const urls: string[] = [];

  class Socket {
    static readonly OPEN = 1;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(url: string) {
      urls.push(url);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    private push(frame: object): void {
      this.onmessage?.({ data: JSON.stringify(frame) });
    }

    private reply(token: string): void {
      this.push({ type: 'text', token, last: true });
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
      if (frame.voicePrompt === DEMO_SCRIPT.report.text) {
        state.rev = 1;
        this.reply(REPLIES.rev1);
      } else if (frame.voicePrompt === DEMO_SCRIPT.correction.text) {
        this.push({ type: 'language', ttsLanguage: 'es-US', transcriptionLanguage: 'es-US' });
        state.rev = 2;
        this.reply(REPLIES.rev2);
      } else {
        this.reply(REPLIES.notice);
        this.push({ type: 'end', handoffData: JSON.stringify({ ticketId: 'DSP-8421', severity: 'EMERGENCY' }) });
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
    ring: () => {
      log.push('ring');
      return () => log.push('hush');
    },
    answer: () =>
      new Promise((resolve) => {
        log.push('answer');
        line = new RelayClient(session, {
          onFrame: (frame) => {
            if (frame.type === 'end') state.handedOff = true;
            if (frame.type !== 'text') return;
            state.replies += 1;
            state.text = frame.token;
            engine.beginTurn();
            engine.pushToken(frame.token);
            engine.finishTurn();
          },
          onStatus: (status) => status === 'open' && resolve(true),
        });
        line.connect();
      }),
    dial: async (digit) => {
      log.push(`dtmf ${digit}`);
      return line!.dtmf(digit);
    },
    say: async (text, lang) => {
      log.push(`say ${lang} ${text}`);
      return line!.prompt(text, lang);
    },
    replies: () => state.replies,
    replyText: () => state.text,
    spokenChars: () => engine.spokenChars(),
    speaking: () => engine.isSpeaking,
    bargeIn: (at) => {
      const slice = engine.interrupt(at);
      log.push(`barge-in ${slice.utteranceUntilInterrupt}`);
      line!.interrupt(slice.utteranceUntilInterrupt, slice.durationUntilInterruptMs);
    },
    verified: () => state.verified,
    ticketRev: () => state.rev,
    handedOff: () => state.handedOff,
    vendorReply: async () => {
      log.push(`vendor accepts rev ${state.rev}`);
      return true;
    },
    show: (tab) => log.push(`show ${tab}`),
    step: (n) => log.push(`step ${n}`),
  };
  return { host, session, sent, urls };
}

function fakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  return async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
}

describe('guided replay', () => {
  it('plays the four steps in order', async () => {
    const sleep = fakeClock();
    const log: string[] = [];
    const { host } = rig(log);
    expect(await runDemo(host, { signal: new AbortController().signal, sleep })).toBe('done');
    const { report, correction, escalation } = DEMO_SCRIPT;
    expect(DEMO_STEPS).toHaveLength(4);
    expect(log).toEqual([
      'step 1', 'show dispatch', 'ring', 'hush', 'answer', 'dtmf 4', 'dtmf 8', 'dtmf 1', 'dtmf 2',
      'step 2', `say en-US ${report.text}`, 'vendor accepts rev 1',
      'step 3', 'show transcript', `barge-in ${HEARD}`, `say es-US ${correction.text}`, 'show dispatch',
      'vendor accepts rev 2', 'step 4', `say es-US ${escalation.text}`,
    ]);
  });

  it('sends the exact frame sequence to /ws/sim in about 35 seconds', async () => {
    const sleep = fakeClock();
    const { host, session, sent, urls } = rig([]);
    const started = Date.now();
    expect(await runDemo(host, { signal: new AbortController().signal, sleep })).toBe('done');
    const seconds = (Date.now() - started) / 1000;
    expect(seconds).toBeGreaterThanOrEqual(30);
    expect(seconds).toBeLessThanOrEqual(40);

    expect(urls).toEqual(['ws://localhost:8092/ws/sim']);
    const prompt = (line: { text: string; lang: string }) => ({ type: 'prompt', voicePrompt: line.text, lang: line.lang, last: true });
    expect(sent).toEqual([
      { type: 'setup', callSid: expect.stringMatching(/^SIM-/), customParameters: { sessionId: session } },
      { type: 'dtmf', digit: '4' },
      { type: 'dtmf', digit: '8' },
      { type: 'dtmf', digit: '1' },
      { type: 'dtmf', digit: '2' },
      prompt(DEMO_SCRIPT.report),
      { type: 'interrupt', utteranceUntilInterrupt: HEARD, durationUntilInterruptMs: expect.any(Number) },
      prompt(DEMO_SCRIPT.correction),
      prompt(DEMO_SCRIPT.escalation),
    ]);
  });

  it('sends nothing more once stopped', async () => {
    const sleep = fakeClock();
    const log: string[] = [];
    const { host, sent } = rig(log);
    const run = new AbortController();
    const stopAtReport: DemoHost = {
      ...host,
      say: async (text, lang) => {
        const ok = await host.say(text, lang);
        run.abort();
        return ok;
      },
    };
    expect(await runDemo(stopAtReport, { signal: run.signal, sleep })).toBe('stopped');
    expect(sent.at(-1)).toMatchObject({ type: 'prompt', voicePrompt: DEMO_SCRIPT.report.text });
    expect(log.at(-1)).toBe(`say en-US ${DEMO_SCRIPT.report.text}`);
  });

  it('reports failure when the line cannot open', async () => {
    const sleep = fakeClock();
    const log: string[] = [];
    const { host } = rig(log);
    const deaf: DemoHost = { ...host, answer: async () => false };
    expect(await runDemo(deaf, { signal: new AbortController().signal, sleep })).toBe('failed');
    expect(log).not.toContain('dtmf 4');
  });
});
