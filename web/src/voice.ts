import type { LanguageCode } from './types';

/* ------------------------------------------------------------------ */
/* DTMF (ITU-T Q.23 dual-tone multi-frequency)                         */
/* ------------------------------------------------------------------ */

export const DTMF_ROW_HZ = [697, 770, 852, 941] as const;
export const DTMF_COL_HZ = [1209, 1336, 1477, 1633] as const;
export const DTMF_KEYPAD: readonly (readonly string[])[] = [
  ['1', '2', '3', 'A'],
  ['4', '5', '6', 'B'],
  ['7', '8', '9', 'C'],
  ['*', '0', '#', 'D'],
];

/** Returns the [low group, high group] frequency pair for a DTMF key. */
export function dtmfFrequencies(key: string): [number, number] | null {
  const k = key.toUpperCase();
  for (let r = 0; r < DTMF_KEYPAD.length; r += 1) {
    const c = DTMF_KEYPAD[r].indexOf(k);
    if (c >= 0) return [DTMF_ROW_HZ[r], DTMF_COL_HZ[c]];
  }
  return null;
}

type AudioContextCtor = typeof AudioContext;

function resolveAudioContext(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

/** Plays dual-tone keypad audio through Web Audio. Silent when Web Audio is unavailable. */
export class DtmfToneGenerator {
  private ctx: AudioContext | null = null;

  constructor(private readonly level = 0.09) {}

  private context(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = resolveAudioContext();
    if (!Ctor) return null;
    this.ctx = new Ctor();
    return this.ctx;
  }

  play(key: string, durationMs = 110): Promise<void> {
    const pair = dtmfFrequencies(key);
    const ctx = this.context();
    if (!pair || !ctx) return Promise.resolve();
    if (ctx.state === 'suspended') void ctx.resume();

    const start = ctx.currentTime + 0.005;
    const stop = start + durationMs / 1000;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(this.level, start + 0.006);
    gain.gain.setValueAtTime(this.level, stop - 0.008);
    gain.gain.linearRampToValueAtTime(0, stop);
    gain.connect(ctx.destination);

    for (const hz of pair) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(hz, start);
      osc.connect(gain);
      osc.start(start);
      osc.stop(stop + 0.01);
    }
    return new Promise((resolve) => setTimeout(resolve, durationMs + 15));
  }

  dispose(): void {
    void this.ctx?.close();
    this.ctx = null;
  }
}

/* ------------------------------------------------------------------ */
/* Spoken-prefix tracking for barge-in                                 */
/* ------------------------------------------------------------------ */

/** Roughly 14.5 characters per second at rate 1.0 for en/es neural voices. */
export const DEFAULT_CHARS_PER_MS = 0.0145;

export interface InterruptSlice {
  utteranceUntilInterrupt: string;
  unspokenTail: string;
  durationUntilInterruptMs: number;
}

/**
 * Splits `text` at a spoken character count. A partially spoken word counts as
 * spoken, matching how ConversationRelay reports utteranceUntilInterrupt.
 */
export function sliceAtSpokenIndex(text: string, spokenChars: number): { spoken: string; unspoken: string } {
  let n = Math.max(0, Math.min(text.length, Math.floor(spokenChars)));
  if (n > 0 && n < text.length && !/\s/.test(text[n - 1])) {
    while (n < text.length && !/\s/.test(text[n])) n += 1;
  }
  return { spoken: text.slice(0, n).trimEnd(), unspoken: text.slice(n).trimStart() };
}

/** Length of the word that starts at `index` (used when charLength is missing from boundary events). */
export function wordLengthAt(text: string, index: number): number {
  let end = index;
  while (end < text.length && !/\s/.test(text[end])) end += 1;
  return end - index;
}

interface Segment {
  offset: number;
  length: number;
  startedAt: number;
  boundaryEnd: number | null;
}

/**
 * Tracks how much of an assistant turn has actually been voiced. Boundary
 * events are exact; when a voice emits none, a rate-based timer estimate is used.
 */
export class SpokenPrefixTracker {
  private text = '';
  private committed = 0;
  private current: Segment | null = null;
  private turnStartedAt: number | null = null;

  constructor(private readonly charsPerMs = DEFAULT_CHARS_PER_MS) {}

  reset(): void {
    this.text = '';
    this.committed = 0;
    this.current = null;
    this.turnStartedAt = null;
  }

  get fullText(): string {
    return this.text;
  }

  /** Appends text to the turn and returns its offset. */
  append(chunk: string): number {
    const offset = this.text.length;
    this.text += chunk;
    return offset;
  }

  beginSegment(offset: number, length: number, now: number): void {
    if (this.turnStartedAt === null) this.turnStartedAt = now;
    this.current = { offset, length, startedAt: now, boundaryEnd: null };
  }

  /** Records a SpeechSynthesis boundary event; charIndex is relative to the segment. */
  boundary(charIndex: number, charLength?: number): void {
    const seg = this.current;
    if (!seg) return;
    const segText = this.text.slice(seg.offset, seg.offset + seg.length);
    const len = charLength && charLength > 0 ? charLength : wordLengthAt(segText, charIndex);
    const end = Math.min(seg.length, charIndex + len);
    seg.boundaryEnd = Math.max(seg.boundaryEnd ?? 0, end);
  }

  endSegment(): void {
    if (this.current) this.committed = Math.max(this.committed, this.current.offset + this.current.length);
    this.current = null;
  }

  spokenChars(now: number): number {
    const seg = this.current;
    if (!seg) return this.committed;
    const progress =
      seg.boundaryEnd ?? Math.min(seg.length, Math.max(0, (now - seg.startedAt) * this.charsPerMs));
    return Math.max(this.committed, seg.offset + progress);
  }

  interrupt(now: number): InterruptSlice {
    const { spoken, unspoken } = sliceAtSpokenIndex(this.text, this.spokenChars(now));
    const duration = this.turnStartedAt === null ? 0 : Math.max(0, Math.round(now - this.turnStartedAt));
    return { utteranceUntilInterrupt: spoken, unspokenTail: unspoken, durationUntilInterruptMs: duration };
  }
}

/* ------------------------------------------------------------------ */
/* Speech synthesis with live EN-US / ES-US switching                  */
/* ------------------------------------------------------------------ */

const SENTENCE_END = /[.!?…;:](?=\s|$)|\n/g;

/** Splits buffered tokens into speakable sentences; returns [ready, remainder]. */
export function splitSpeakable(buffer: string): [string[], string] {
  const ready: string[] = [];
  let last = 0;
  SENTENCE_END.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SENTENCE_END.exec(buffer)) !== null) {
    const end = m.index + m[0].length;
    // Keep the trailing whitespace with the sentence so offsets stay contiguous.
    let stop = end;
    while (stop < buffer.length && /\s/.test(buffer[stop])) stop += 1;
    if (stop === buffer.length && stop === end) break; // sentence end at buffer edge may still grow ("3.5")
    ready.push(buffer.slice(last, stop));
    last = stop;
  }
  return [ready, buffer.slice(last)];
}

export interface SpeechEngineEvents {
  onSpeakingChange?: (speaking: boolean) => void;
}

interface QueuedSegment {
  offset: number;
  text: string;
  lang: LanguageCode;
}

export class SpeechEngine {
  readonly tracker: SpokenPrefixTracker;
  private lang: LanguageCode = 'en-US';
  private buffer = '';
  private queue: QueuedSegment[] = [];
  private active: QueuedSegment | null = null;
  private turnOpen = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private speaking = false;
  /** Default muted so browser simulator never plays robotic OS speech unexpectedly. */
  muted = true;

  constructor(
    private readonly events: SpeechEngineEvents = {},
    private readonly rate = 1.04,
    charsPerMs = DEFAULT_CHARS_PER_MS,
  ) {
    this.tracker = new SpokenPrefixTracker(charsPerMs * rate);
  }

  private get synth(): SpeechSynthesis | null {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
    return window.speechSynthesis;
  }

  get language(): LanguageCode {
    return this.lang;
  }

  setLanguage(lang: LanguageCode): void {
    this.lang = lang;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  private setSpeaking(value: boolean): void {
    if (this.speaking === value) return;
    this.speaking = value;
    this.events.onSpeakingChange?.(value);
  }

  /** Starts a fresh assistant turn, dropping anything still queued. */
  beginTurn(): void {
    this.halt();
    this.tracker.reset();
    this.buffer = '';
    this.turnOpen = true;
  }

  pushToken(token: string): void {
    if (!this.turnOpen) this.beginTurn();
    this.buffer += token;
    const [ready, rest] = splitSpeakable(this.buffer);
    this.buffer = rest;
    ready.forEach((s) => this.enqueue(s));
  }

  finishTurn(): void {
    if (this.buffer) this.enqueue(this.buffer);
    this.buffer = '';
    this.turnOpen = false;
    if (!this.active && this.queue.length === 0) this.setSpeaking(false);
  }

  spokenChars(): number {
    return this.tracker.spokenChars(now());
  }

  /** Stops playback and returns the exact spoken prefix of the current turn. */
  interrupt(): InterruptSlice {
    if (this.buffer) this.tracker.append(this.buffer);
    this.buffer = '';
    const slice = this.tracker.interrupt(now());
    this.halt();
    this.turnOpen = false;
    return slice;
  }

  stop(): void {
    this.halt();
    this.tracker.reset();
    this.buffer = '';
    this.turnOpen = false;
  }

  private halt(): void {
    this.generation += 1;
    this.queue = [];
    this.active = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.synth?.cancel();
    this.setSpeaking(false);
  }

  private enqueue(text: string): void {
    const offset = this.tracker.append(text);
    if (!text.trim()) return;
    this.queue.push({ offset, text, lang: this.lang });
    if (!this.active) this.next();
  }

  private next(): void {
    const seg = this.queue.shift() ?? null;
    this.active = seg;
    if (!seg) {
      if (!this.turnOpen) this.setSpeaking(false);
      return;
    }
    this.setSpeaking(true);
    const gen = this.generation;
    const finish = () => {
      if (gen !== this.generation) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.tracker.endSegment();
      this.next();
    };
    this.tracker.beginSegment(seg.offset, seg.text.length, now());

    const synth = this.synth;
    const estimateMs = seg.text.length / (DEFAULT_CHARS_PER_MS * this.rate);
    if (!synth || this.muted || typeof SpeechSynthesisUtterance === 'undefined') {
      this.timer = setTimeout(finish, estimateMs);
      return;
    }
    const u = new SpeechSynthesisUtterance(seg.text);
    u.lang = seg.lang;
    u.rate = this.rate;
    const voice = pickVoice(synth.getVoices(), seg.lang);
    if (voice) u.voice = voice;
    u.onstart = () => {
      if (gen === this.generation) this.tracker.beginSegment(seg.offset, seg.text.length, now());
    };
    u.onboundary = (e: SpeechSynthesisEvent) => {
      if (gen === this.generation && e.name !== 'sentence') this.tracker.boundary(e.charIndex, e.charLength);
    };
    u.onend = finish;
    u.onerror = finish;
    // Watchdog: some engines never fire onend for cancelled or silent voices.
    this.timer = setTimeout(finish, estimateMs * 2.5 + 1500);
    synth.speak(u);
  }
}

export function pickVoice(voices: SpeechSynthesisVoice[], lang: LanguageCode): SpeechSynthesisVoice | null {
  const exact = voices.filter((v) => v.lang.replace('_', '-').toLowerCase() === lang.toLowerCase());
  const family = voices.filter((v) => v.lang.toLowerCase().startsWith(lang.slice(0, 2).toLowerCase()));
  const pool = exact.length ? exact : family;
  return pool.find((v) => /natural|neural|premium|enhanced/i.test(v.name)) ?? pool[0] ?? null;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
