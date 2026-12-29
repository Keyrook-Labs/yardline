import { afterEach, describe, expect, it, vi } from 'vitest';
import { dtmfFrequencies } from '../voice';
import { CHIME_HZ, DTMF_MS, Foley, LEVEL, RING_CADENCE_MS, RING_HZ, installGestureUnlock } from './foley';
import source from './foley.ts?raw';

afterEach(() => vi.unstubAllGlobals());

/** Records the frequencies a cue schedules. */
function fakeAudio() {
  const tones: number[] = [];
  const stops: number[] = [];
  const param = () => ({
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  });
  const ctx = {
    state: 'suspended',
    currentTime: 0,
    destination: {},
    resume: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    createGain: () => ({ gain: param(), connect: vi.fn(), disconnect: vi.fn() }),
    createOscillator: () => {
      const osc = {
        type: 'sine',
        frequency: { setValueAtTime: (hz: number) => tones.push(hz) },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn((at?: number) => stops.push(at ?? -1)),
      };
      return osc;
    },
  };
  const createContext = vi.fn(() => ctx as unknown as AudioContext);
  return { tones, stops, ctx, createContext };
}

const playAll = (foley: Foley) => {
  foley.ring();
  foley.dtmf('4');
  foley.chime();
};

describe('telephony foley', () => {
  it('uses the standard ring, keypad and chime frequencies', () => {
    expect([...RING_HZ]).toEqual([440, 480]);
    expect(RING_CADENCE_MS).toEqual({ on: 2000, off: 4000 });
    expect([...CHIME_HZ]).toEqual([659.25, 987.77]);
    expect(DTMF_MS).toBeGreaterThanOrEqual(40); // ITU-T Q.24 minimum tone
    expect(Math.max(...Object.values(LEVEL))).toBeLessThanOrEqual(0.1);
  });

  it('schedules each cue at those frequencies', () => {
    const audio = fakeAudio();
    const foley = new Foley({ createContext: audio.createContext, enabled: true });
    foley.unlock();
    foley.ring();
    expect(audio.tones.splice(0)).toEqual([440, 480]);
    foley.dtmf('4');
    expect(audio.tones.splice(0)).toEqual(dtmfFrequencies('4'));
    foley.dtmf('x');
    expect(audio.tones).toEqual([]);
    foley.chime();
    expect(audio.tones.splice(0)).toEqual([...CHIME_HZ]);
  });

  it('cuts the ring when the call is answered', () => {
    const audio = fakeAudio();
    const foley = new Foley({ createContext: audio.createContext, enabled: true });
    foley.unlock();
    const hush = foley.ring();
    audio.stops.length = 0;
    hush();
    expect(audio.stops).toEqual([-1, -1]);
  });

  it('stays silent until a user gesture opens the audio context', () => {
    const audio = fakeAudio();
    const foley = new Foley({ createContext: audio.createContext, enabled: true });
    playAll(foley);
    expect(audio.createContext).not.toHaveBeenCalled();
    expect(audio.tones).toEqual([]);
    expect(foley.unlocked).toBe(false);
    foley.unlock();
    foley.unlock();
    expect(audio.createContext).toHaveBeenCalledTimes(1);
    expect(audio.ctx.resume).toHaveBeenCalled();
    expect(foley.unlocked).toBe(true);
  });

  it('unlocks only on trusted pointer and key events', () => {
    const listeners = new Map<string, (e: Event) => void>();
    const target = {
      addEventListener: (type: string, fn: unknown) => void listeners.set(type, fn as (e: Event) => void),
      removeEventListener: (type: string) => void listeners.delete(type),
    };
    const unlock = vi.fn();
    const remove = installGestureUnlock({ unlock }, target);
    expect([...listeners.keys()]).toEqual(['pointerdown', 'keydown', 'touchend']);
    listeners.get('pointerdown')!({ isTrusted: false } as Event);
    listeners.get('keydown')!({ isTrusted: true, key: 'Escape' } as KeyboardEvent);
    expect(unlock).not.toHaveBeenCalled();
    listeners.get('keydown')!({ isTrusted: true } as Event);
    expect(unlock).toHaveBeenCalledTimes(1);
    remove();
    expect(listeners.size).toBe(0);
  });

  it('honors the mute flag', () => {
    const audio = fakeAudio();
    const foley = new Foley({ createContext: audio.createContext, enabled: true });
    foley.unlock();
    foley.muted = true;
    playAll(foley);
    expect(audio.tones).toEqual([]);
    foley.muted = false;
    playAll(foley);
    expect(audio.tones.length).toBeGreaterThan(0);
  });

  it('never opens audio under the test runner', () => {
    const audio = fakeAudio();
    const foley = new Foley({ createContext: audio.createContext });
    foley.unlock();
    playAll(foley);
    expect(audio.createContext).not.toHaveBeenCalled();
  });

  it('never touches the OS speech engine', () => {
    const speak = vi.fn();
    vi.stubGlobal('window', { speechSynthesis: { speak } });
    const audio = fakeAudio();
    const foley = new Foley({ createContext: audio.createContext, enabled: true });
    foley.unlock();
    playAll(foley);
    expect(speak).not.toHaveBeenCalled();
    expect(source).not.toMatch(/speechSynthesis|SpeechSynthesis/);
  });
});
