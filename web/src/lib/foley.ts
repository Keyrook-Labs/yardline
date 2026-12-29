/**
 * Telephony foley synthesized with Web Audio: ring, DTMF keys and a commit chime.
 * It stays silent until a real user gesture, honors its mute flag, and is inert under tests.
 * It never touches the OS speech engine.
 */
import { dtmfFrequencies } from '../voice';

/** North American ringing tone. */
export const RING_HZ = [440, 480] as const;
export const RING_CADENCE_MS = { on: 2000, off: 4000 } as const;
/** E5 then B5: a clean open fifth. */
export const CHIME_HZ = [659.25, 987.77] as const;
export const DTMF_MS = 110;
export const LEVEL = { ring: 0.05, dtmf: 0.07, chime: 0.06 } as const;

type AudioContextCtor = typeof AudioContext;

function browserContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  return Ctor ? new Ctor() : null;
}

export interface FoleyOptions {
  createContext?: () => AudioContext | null;
  /** False keeps the instrument inert. Defaults to false under the test runner. */
  enabled?: boolean;
}

export class Foley {
  muted = false;
  private ctx: AudioContext | null = null;
  private readonly createContext: () => AudioContext | null;
  private readonly enabled: boolean;

  constructor({ createContext = browserContext, enabled = import.meta.env.MODE !== 'test' }: FoleyOptions = {}) {
    this.createContext = createContext;
    this.enabled = enabled;
  }

  /** True once a user gesture has opened the audio context. */
  get unlocked(): boolean {
    return this.ctx !== null;
  }

  /** Call only from a user-gesture handler: browsers block audio started any other way. */
  unlock(): void {
    if (!this.enabled) return;
    try {
      this.ctx ??= this.createContext();
      if (this.ctx?.state === 'suspended') void this.ctx.resume();
    } catch {
      this.ctx = null;
    }
  }

  private get live(): AudioContext | null {
    return this.muted ? null : this.ctx;
  }

  /** Plays one enveloped tone and returns a function that cuts it off. */
  private tone(ctx: AudioContext, hz: readonly number[], at: number, seconds: number, level: number, decay = false) {
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(level, at + 0.008);
    if (decay) {
      gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
    } else {
      gain.gain.setValueAtTime(level, at + seconds - 0.012);
      gain.gain.linearRampToValueAtTime(0, at + seconds);
    }
    gain.connect(ctx.destination);
    const oscillators = hz.map((f) => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f, at);
      osc.connect(gain);
      osc.start(at);
      osc.stop(at + seconds + 0.02);
      return osc;
    });
    return () => {
      gain.disconnect();
      oscillators.forEach((osc) => osc.stop());
    };
  }

  /** One ring of the US cadence; the returned function stops it when the call is answered. */
  ring(): () => void {
    const ctx = this.live;
    if (!ctx) return () => undefined;
    return this.tone(ctx, RING_HZ, ctx.currentTime + 0.01, RING_CADENCE_MS.on / 1000, LEVEL.ring);
  }

  /** ITU-T Q.23 key tone. */
  dtmf(key: string): void {
    const ctx = this.live;
    const pair = dtmfFrequencies(key);
    if (ctx && pair) this.tone(ctx, pair, ctx.currentTime + 0.005, DTMF_MS / 1000, LEVEL.dtmf);
  }

  /** Two soft notes marking a committed ticket revision or supervisor brief. */
  chime(): void {
    const ctx = this.live;
    if (!ctx) return;
    CHIME_HZ.forEach((hz, i) => this.tone(ctx, [hz], ctx.currentTime + 0.01 + i * 0.11, 0.5, LEVEL.chime, true));
  }

  dispose(): void {
    void this.ctx?.close();
    this.ctx = null;
  }
}

type GestureTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/** Unlocks audio on the first trusted pointer or key press. Returns a remover. */
export function installGestureUnlock(foley: Pick<Foley, 'unlock'>, target: GestureTarget): () => void {
  const events = ['pointerdown', 'keydown', 'touchend'];
  const onGesture = (e: Event) => {
    // Escape is not a user activation: audio opened on it is refused with a console warning.
    if (e.isTrusted && (e as KeyboardEvent).key !== 'Escape') foley.unlock();
  };
  events.forEach((type) => target.addEventListener(type, onGesture, true));
  return () => events.forEach((type) => target.removeEventListener(type, onGesture, true));
}
