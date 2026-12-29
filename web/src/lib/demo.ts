/**
 * Guided demo replays: a fixed four-step dispatch call per shift, played over the live /ws/sim simulator.
 * The utterances live in demoScript*.json, which the backend tests replay frame for frame.
 */
import { createSessionId } from '../relayClient';
import type { DockTab, LanguageCode } from '../types';
import script from './demoScript.json';
import reeferScript from './demoScript205.json';
import { SHIFTS, type ShiftId } from './shifts';

export interface DemoLine {
  lang: LanguageCode;
  text: string;
}

export interface DemoScript {
  digits: string;
  report: DemoLine;
  /** The driver cuts the dispatcher off right after hearing this phrase. */
  bargeInAfter: string;
  correction: DemoLine;
  escalation: DemoLine;
}

export const DEMO_SCRIPT = script as DemoScript;
export const REEFER_DEMO_SCRIPT = reeferScript as DemoScript;

export const DEMO_STEPS = [
  'Incoming call · PIN 4812 verifies Unit 418',
  'Blowout at MP 142 · Miller is offered the job and accepts',
  'Spanish barge-in · MP 146 and reefer · Miller voided, Prairie Rapid accepts',
  'Smoke · supervisor whisper brief, then warm transfer',
] as const;

export const REEFER_DEMO_STEPS = [
  'Incoming call · PIN 7390 verifies Unit 205',
  'Reefer alarm +38°F · certified ThermoKing is offered and accepts',
  'Barge-in: +42°F and a flat · acceptance voided, Rev 2 accepted',
  'Load at risk · supervisor whisper brief, then warm transfer',
] as const;

export const DEMOS: Record<ShiftId, { script: DemoScript; steps: readonly string[] }> = {
  'UNIT-418': { script: DEMO_SCRIPT, steps: DEMO_STEPS },
  'UNIT-205': { script: REEFER_DEMO_SCRIPT, steps: REEFER_DEMO_STEPS },
};

/** Dwell times in ms. With the dispatcher's voicing pace, the whole call runs just under 30 seconds. */
export const DEMO_TIMING = {
  ring: 1400,
  greeting: 900,
  digit: 260,
  beat: 350,
  ticket: 1800,
  /** The vendor's answer stays on screen this long before the driver cuts in. */
  accept: 800,
  bargeToSpeech: 1200,
  rollback: 2600,
  handoff: 600,
  poll: 40,
  timeout: 30000,
};

/** The shift whose replay the URL asks for: exactly `?demo=1` or `?demo=2`. */
export function requestedDemo(search: string): ShiftId | null {
  const value = new URLSearchParams(search).get('demo');
  return Object.values(SHIFTS).find((s) => s.demo === value)?.id ?? null;
}

export function isDemoRequested(search: string): boolean {
  return requestedDemo(search) !== null;
}

/** A new session per run. It is never written to storage, so the operator's session is untouched. */
export function createDemoSessionId(): string {
  return createSessionId().replace(/^SIM-/, 'SIM-DEMO-');
}

/** How many characters of `reply` the driver hears before cutting in. */
export function bargeInIndex(reply: string, phrase: string): number {
  const at = reply.indexOf(phrase);
  return at < 0 ? Math.floor(reply.length * 0.4) : at + phrase.length;
}

/** What the replay needs from the console. */
export interface DemoHost {
  /** Rings the incoming line and returns a function that silences it. */
  ring(): () => void;
  answer(): Promise<boolean>;
  dial(digit: string): Promise<boolean>;
  say(text: string, lang: LanguageCode): Promise<boolean>;
  /** Number of dispatcher replies started so far. */
  replies(): number;
  /** Text of the newest dispatcher reply. */
  replyText(): string;
  spokenChars(): number;
  speaking(): boolean;
  bargeIn(atChars: number): void;
  verified(): boolean;
  ticketRev(): number;
  handedOff(): boolean;
  /** The vendor on the current revision texts back ACCEPT. */
  vendorReply(): Promise<boolean>;
  show(tab: DockTab): void;
  step(n: number): void;
}

export type DemoOutcome = 'done' | 'stopped' | 'failed';

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

export const abortableSleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(id);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const id = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

class Halt extends Error {
  constructor(readonly outcome: DemoOutcome) {
    super(outcome);
  }
}

export async function runDemo(
  host: DemoHost,
  { signal, sleep = abortableSleep, script = DEMO_SCRIPT }: { signal: AbortSignal; sleep?: Sleep; script?: DemoScript },
): Promise<DemoOutcome> {
  const t = DEMO_TIMING;
  const check = () => {
    if (signal.aborted) throw new Halt('stopped');
  };
  const pause = async (ms: number) => {
    check();
    await sleep(ms, signal);
    check();
  };
  const until = async (ready: () => boolean) => {
    for (let waited = 0; !ready(); waited += t.poll) {
      if (waited >= t.timeout) throw new Halt('failed');
      await pause(t.poll);
    }
  };
  const attempt = async (action: Promise<boolean>) => {
    const ok = await action;
    check();
    if (!ok) throw new Halt('failed');
  };
  /** Speaks as the driver, then waits for the dispatcher to start answering. */
  const say = async (line: DemoLine, landed: () => boolean) => {
    const seen = host.replies();
    await attempt(host.say(line.text, line.lang));
    await until(() => host.replies() > seen && landed());
  };
  const finishSpeaking = async () => {
    await until(() => !host.speaking());
    await pause(t.beat);
  };

  try {
    check();
    // 1. The line rings, the dispatcher answers, the driver keys the PIN over the greeting.
    host.step(1);
    host.show('dispatch');
    const hush = host.ring();
    try {
      await pause(t.ring);
    } finally {
      hush();
    }
    const beforeGreeting = host.replies();
    await attempt(host.answer());
    await until(() => host.replies() > beforeGreeting);
    await pause(t.greeting);
    const beforePin = host.replies();
    for (const digit of script.digits) {
      await attempt(host.dial(digit));
      await pause(t.digit);
    }
    await until(() => host.verified() && host.replies() > beforePin);
    await finishSpeaking();

    // 2. Blowout report: revision 1 and its SMS card.
    host.step(2);
    await say(script.report, () => host.ticketRev() >= 1 && host.replyText().includes(script.bargeInAfter));
    await pause(t.ticket);
    await host.vendorReply();
    await pause(t.accept);

    // 3. Barge in mid-sentence and correct the report in Spanish.
    host.step(3);
    host.show('transcript');
    const cut = bargeInIndex(host.replyText(), script.bargeInAfter);
    await until(() => host.spokenChars() >= cut);
    host.bargeIn(cut);
    await pause(t.bargeToSpeech);
    await say(script.correction, () => host.ticketRev() >= 2);
    await pause(t.rollback);
    host.show('dispatch');
    await finishSpeaking();
    // Rev 1's acceptance was voided, so the Rev 2 vendor answers on its own.
    await host.vendorReply();
    await pause(t.beat);

    // 4. Smoke: the supervisor brief appears, the driver hears the notice, then the transfer.
    host.step(4);
    await say(script.escalation, () => host.handedOff());
    await finishSpeaking();
    await pause(t.handoff);
    return 'done';
  } catch (err) {
    if (err instanceof Halt) return err.outcome;
    return signal.aborted ? 'stopped' : 'failed';
  }
}
