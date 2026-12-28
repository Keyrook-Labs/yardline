import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ConsoleLiveClient,
  RelayClient,
  TwilioVoiceLine,
  api,
  getConsoleKey,
  getStableSessionId,
  setConsoleKey as storeConsoleKey,
  type TwilioLineStatus,
} from './relayClient';
import type {
  AudioPhase,
  ConsoleMessage,
  HandoffPacket,
  HealthResponse,
  LanguageCode,
  LinkStatus,
  ProtocolEvent,
  RelayInboundFrame,
  RollbackNotice,
  StateSnapshot,
  ToolCall,
} from './types';
import { DtmfToneGenerator, SpeechEngine } from './voice';

/* ------------------------------------------------------------------ */
/* Scenario cues: the natural arc of the demo call                     */
/* ------------------------------------------------------------------ */

export interface ScenarioCue {
  step: number;
  label: string;
  text: string;
  lang: LanguageCode;
  digits?: string;
}

export const SCENARIO_CUES: readonly ScenarioCue[] = [
  {
    step: 1,
    label: 'Dial PIN 4812, report steer-tire blowout at MP 142',
    digits: '4812',
    text: "This is Marco on unit 418. Steer tire just blew out, I'm on the shoulder eastbound at mile marker 142.",
    lang: 'en-US',
  },
  {
    step: 2,
    label: 'Correction: rolled to MP 146, reefer tripped, take the faster vendor',
    text: "Actually I limped up to mile 146, and the reefer just tripped. Switch me to whoever's fastest.",
    lang: 'en-US',
  },
  {
    step: 3,
    label: 'Smoke from the reefer compressor, possible hazmat: get a supervisor',
    text: "I've got smoke coming off the reefer compressor, could be hazmat. Get me a supervisor now.",
    lang: 'en-US',
  },
];

export const SPANISH_CORRECTION_CUE: ScenarioCue = {
  step: 2,
  label: 'Hola, cambia a milla 146',
  text: 'Hola, cambia a milla 146. El reefer se disparó, manda al más rápido.',
  lang: 'es-US',
};

/* ------------------------------------------------------------------ */
/* Speech recognition (push-to-talk)                                   */
/* ------------------------------------------------------------------ */

interface RecognitionAlternative {
  transcript: string;
}
interface RecognitionResult {
  isFinal: boolean;
  0: RecognitionAlternative;
}
interface RecognitionEvent {
  resultIndex: number;
  results: ArrayLike<RecognitionResult>;
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: RecognitionEvent) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/* ------------------------------------------------------------------ */
/* Hook                                                                */
/* ------------------------------------------------------------------ */

export interface StreamingTurn {
  text: string;
  spokenChars: number;
  done: boolean;
  interrupted: boolean;
  spokenText?: string;
  unspokenTail?: string;
  lang: LanguageCode;
  ttftMs: number | null;
}

function mergeById<T extends { id: string | number }>(base: T[], extra: T[], limit: number): T[] {
  const seen = new Set(base.map((x) => String(x.id)));
  const merged = base.concat(extra.filter((x) => !seen.has(String(x.id))));
  return merged.length > limit ? merged.slice(merged.length - limit) : merged;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function useDispatch() {
  const sessionId = useMemo(() => getStableSessionId(), []);

  const [snapshot, setSnapshot] = useState<StateSnapshot | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [consoleStatus, setConsoleStatus] = useState<LinkStatus>('idle');
  const [relayStatus, setRelayStatus] = useState<LinkStatus>('idle');
  const [twilioStatus, setTwilioStatus] = useState<TwilioLineStatus>('unavailable');
  const [language, setLanguage] = useState<LanguageCode>('en-US');
  const [streaming, setStreaming] = useState<StreamingTurn | null>(null);
  const [extraTools, setExtraTools] = useState<ToolCall[]>([]);
  const [extraFrames, setExtraFrames] = useState<ProtocolEvent[]>([]);
  const [endHandoff, setEndHandoff] = useState<HandoffPacket | null>(null);
  const [lastRollback, setLastRollback] = useState<RollbackNotice | null>(null);
  const [pinDigits, setPinDigits] = useState('');
  const [speaking, setSpeaking] = useState(false);
  const [awaiting, setAwaiting] = useState(false);
  const [interruptFlash, setInterruptFlash] = useState(false);
  const [pttActive, setPttActive] = useState(false);
  const [interim, setInterim] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [muted, setMutedState] = useState(true);
  const [cueIndex, setCueIndex] = useState(0);
  const [consoleKey, setConsoleKeyState] = useState(() => getConsoleKey());

  const relayRef = useRef<RelayClient | null>(null);
  const openRef = useRef<Promise<RelayClient | null> | null>(null);
  const languageRef = useRef<LanguageCode>('en-US');
  const streamingRef = useRef<StreamingTurn | null>(null);
  const suppressRef = useRef(false);
  const promptSentAtRef = useRef<number | null>(null);
  const recognitionRef = useRef<Recognition | null>(null);
  const finalTextRef = useRef('');
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const tones = useMemo(() => new DtmfToneGenerator(), []);
  const engine = useMemo(() => new SpeechEngine({ onSpeakingChange: setSpeaking }), []);
  const bargeInRef = useRef<() => void>(() => undefined);
  const flash = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4200);
  }, []);

  const twilioRef = useRef<TwilioVoiceLine | null>(null);
  if (!twilioRef.current) {
    twilioRef.current = new TwilioVoiceLine((status, detail) => {
      setTwilioStatus(status);
      if (status === 'error' && detail) flash(`Twilio: ${detail}`);
    });
  }

  const updateStreaming = useCallback((next: StreamingTurn | null) => {
    streamingRef.current = next;
    setStreaming(next);
  }, []);

  const applyLanguage = useCallback(
    (lang: LanguageCode) => {
      languageRef.current = lang;
      engine.setLanguage(lang);
      setLanguage(lang);
    },
    [engine],
  );

  const applySnapshot = useCallback(
    (snap: StateSnapshot) => {
      setSnapshot(snap);
      const toolIds = new Set(snap.toolCalls.map((t) => String(t.id)));
      setExtraTools((prev) => prev.filter((t) => !toolIds.has(String(t.id))));
      const frameIds = new Set(snap.protocolEvents.map((e) => String(e.id)));
      setExtraFrames((prev) => prev.filter((e) => !frameIds.has(String(e.id))));
      if (snap.state.language) applyLanguage(snap.state.language);
      if (snap.state.verified) setPinDigits('');
      if (streamingRef.current?.done) updateStreaming(null);
    },
    [applyLanguage, updateStreaming],
  );

  const refresh = useCallback(async () => {
    try {
      applySnapshot(await api.state(sessionId));
    } catch {
      /* console socket will deliver the next snapshot */
    }
  }, [applySnapshot, sessionId]);

  /* ---------------- console socket + bootstrap ---------------- */

  const onConsoleMessage = useCallback(
    (msg: ConsoleMessage) => {
      switch (msg.type) {
        case 'state':
          applySnapshot(msg.snapshot);
          break;
        case 'tool':
          setExtraTools((prev) =>
            prev.some((t) => String(t.id) === String(msg.toolCall.id)) ? prev : [...prev, msg.toolCall],
          );
          break;
        case 'protocol':
          setExtraFrames((prev) =>
            prev.some((e) => String(e.id) === String(msg.event.id)) ? prev : [...prev.slice(-299), msg.event],
          );
          break;
        case 'rollback':
          setLastRollback(msg.rollback);
          break;
      }
    },
    [applySnapshot],
  );

  useEffect(() => {
    let cancelled = false;
    api
      .health()
      .then((h) => {
        if (cancelled) return;
        setHealth(h);
        if (h.voiceSdkConfigured) setTwilioStatus('ready');
      })
      .catch(() => !cancelled && flash('Dispatch server unreachable on /api/health'));
    api
      .state(sessionId)
      .then((s) => !cancelled && applySnapshot(s))
      .catch(() => undefined);
    const live = new ConsoleLiveClient(sessionId, { onMessage: onConsoleMessage, onStatus: setConsoleStatus });
    live.start();
    const healthTimer = setInterval(() => {
      api.health().then(setHealth).catch(() => undefined);
    }, 15000);
    return () => {
      cancelled = true;
      live.stop();
      clearInterval(healthTimer);
    };
    // consoleKey restarts the socket and refetches state with the new credential.
  }, [sessionId, consoleKey, applySnapshot, onConsoleMessage, flash]);

  useEffect(
    () => () => {
      relayRef.current?.close();
      engine.stop();
      twilioRef.current?.destroy();
      recognitionRef.current?.abort();
      tones.dispose();
    },
    [engine, tones],
  );

  /* ---------------- spoken-progress ticker (fallback timer) ---------------- */

  useEffect(() => {
    if (!speaking) return;
    const id = setInterval(() => {
      const s = streamingRef.current;
      if (s && !s.interrupted) updateStreaming({ ...s, spokenChars: engine.spokenChars() });
    }, 90);
    return () => clearInterval(id);
  }, [speaking, engine, updateStreaming]);

  /* ---------------- relay frames ---------------- */

  const onRelayFrame = useCallback(
    (frame: RelayInboundFrame) => {
      if (frame.type === 'language') {
        applyLanguage(frame.ttsLanguage);
        return;
      }
      if (frame.type === 'end') {
        setEndHandoff(frame.handoffData);
        setAwaiting(false);
        void refresh();
        return;
      }
      if (suppressRef.current) return;
      setAwaiting(false);
      const current = streamingRef.current;
      let turn: StreamingTurn;
      if (!current || current.done) {
        engine.beginTurn();
        const sentAt = promptSentAtRef.current;
        turn = {
          text: '',
          spokenChars: 0,
          done: false,
          interrupted: false,
          lang: languageRef.current,
          ttftMs: sentAt === null ? null : Math.round(performance.now() - sentAt),
        };
        promptSentAtRef.current = null;
      } else {
        turn = { ...current };
      }
      if (frame.token) {
        engine.pushToken(frame.token);
        turn.text += frame.token;
      }
      if (frame.last) {
        engine.finishTurn();
        turn.done = true;
        setTimeout(() => void refresh(), 450);
      }
      turn.spokenChars = engine.spokenChars();
      updateStreaming(turn);
    },
    [applyLanguage, engine, refresh, updateStreaming],
  );

  const ensureLine = useCallback((): Promise<RelayClient | null> => {
    if (relayRef.current?.isOpen) return Promise.resolve(relayRef.current);
    if (openRef.current) return openRef.current;
    const p = new Promise<RelayClient | null>((resolve) => {
      const client = new RelayClient(sessionId, {
        onFrame: onRelayFrame,
        onStatus: (status) => {
          setRelayStatus(status);
          if (status === 'open') resolve(client);
          if (status === 'closed') {
            if (relayRef.current === client) relayRef.current = null;
            openRef.current = null;
            setAwaiting(false);
            resolve(null);
          }
        },
      });
      relayRef.current = client;
      client.connect();
    });
    openRef.current = p;
    void p.then((c) => {
      openRef.current = null;
      if (!c) flash('Relay line could not connect to /ws/relay');
    });
    return p;
  }, [flash, onRelayFrame, sessionId]);

  const answer = useCallback(() => {
    setEndHandoff(null);
    void ensureLine();
  }, [ensureLine]);

  const hangup = useCallback(() => {
    engine.stop();
    updateStreaming(null);
    recognitionRef.current?.abort();
    setPttActive(false);
    relayRef.current?.close();
    relayRef.current = null;
    twilioRef.current?.hangup();
    setAwaiting(false);
  }, [engine, updateStreaming]);

  const callTwilio = useCallback(() => {
    void twilioRef.current?.connect(sessionId);
  }, [sessionId]);

  /* ---------------- caller actions ---------------- */

  const sendText = useCallback(
    async (text: string, lang?: LanguageCode) => {
      const body = text.trim();
      if (!body) return false;
      if (engine.isSpeaking) bargeInRef.current();
      const line = await ensureLine();
      if (!line) return false;
      const useLang = lang ?? languageRef.current;
      suppressRef.current = false;
      promptSentAtRef.current = performance.now();
      const ok = line.prompt(body, useLang);
      if (ok) setAwaiting(true);
      return ok;
    },
    [engine, ensureLine],
  );

  const pressDigit = useCallback(
    async (digit: string) => {
      void tones.play(digit);
      setPinDigits((p) => (p.length >= 4 ? digit : p + digit));
      if (pinTimer.current) clearTimeout(pinTimer.current);
      pinTimer.current = setTimeout(() => setPinDigits(''), 4000);
      if (twilioRef.current?.isLive) {
        twilioRef.current.sendDigits(digit);
        return;
      }
      const line = await ensureLine();
      if (!line) return;
      suppressRef.current = false;
      promptSentAtRef.current = performance.now();
      line.dtmf(digit);
    },
    [ensureLine, tones],
  );

  const bargeIn = useCallback(() => {
    const s = streamingRef.current;
    const live = engine.isSpeaking || (s !== null && !s.done);
    if (!live || !s) return;
    const slice = engine.interrupt();
    suppressRef.current = true;
    relayRef.current?.interrupt(slice.utteranceUntilInterrupt, slice.durationUntilInterruptMs);
    updateStreaming({
      ...s,
      done: true,
      interrupted: true,
      spokenText: slice.utteranceUntilInterrupt,
      unspokenTail: slice.unspokenTail,
      spokenChars: slice.utteranceUntilInterrupt.length,
    });
    setInterruptFlash(true);
    setTimeout(() => setInterruptFlash(false), 1400);
    setTimeout(() => void refresh(), 500);
  }, [engine, refresh, updateStreaming]);

  bargeInRef.current = bargeIn;

  const runCue = useCallback(
    async (cue: ScenarioCue) => {
      if (cue.digits) {
        for (const d of cue.digits) {
          await pressDigit(d);
          await sleep(220);
        }
        await sleep(500);
      }
      await sendText(cue.text, cue.lang);
      setCueIndex(cue.step % SCENARIO_CUES.length);
    },
    [pressDigit, sendText],
  );

  /* ---------------- push-to-talk ---------------- */

  const pttSupported = recognitionCtor() !== null;

  const pttStart = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      flash('Speech recognition is not available in this browser. Type in the driver line.');
      return;
    }
    if (engine.isSpeaking) bargeIn();
    recognitionRef.current?.abort();
    const rec = new Ctor();
    rec.lang = languageRef.current;
    rec.continuous = true;
    rec.interimResults = true;
    finalTextRef.current = '';
    rec.onresult = (e) => {
      let interimText = '';
      for (let i = e.resultIndex; i < e.results.length; i += 1) {
        const r = e.results[i];
        if (r.isFinal) finalTextRef.current += `${r[0].transcript} `;
        else interimText += r[0].transcript;
      }
      setInterim(`${finalTextRef.current}${interimText}`.trim());
    };
    rec.onerror = (e) => {
      if (e.error !== 'aborted' && e.error !== 'no-speech') flash(`Mic: ${e.error}`);
    };
    rec.onend = () => {
      setPttActive(false);
      const text = (finalTextRef.current || '').trim();
      setInterim('');
      if (recognitionRef.current === rec) recognitionRef.current = null;
      if (text) void sendText(text);
    };
    recognitionRef.current = rec;
    void ensureLine();
    try {
      rec.start();
      setPttActive(true);
    } catch {
      flash('Microphone could not start');
    }
  }, [bargeIn, engine, ensureLine, flash, sendText]);

  const pttStop = useCallback(() => {
    recognitionRef.current?.stop();
  }, []);

  /* ---------------- session ---------------- */

  const reset = useCallback(async () => {
    hangup();
    setExtraTools([]);
    setExtraFrames([]);
    setEndHandoff(null);
    setLastRollback(null);
    setPinDigits('');
    setCueIndex(0);
    applyLanguage('en-US');
    try {
      applySnapshot(await api.reset(sessionId));
      flash('Session reset. Corridor cleared.');
    } catch (err) {
      flash(`Reset failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  }, [applyLanguage, applySnapshot, flash, hangup, sessionId]);

  const placeOutbound = useCallback(async (to: string, key?: string) => {
    try {
      const res = await api.outbound(to, key);
      const sid = typeof res.callSid === 'string' ? res.callSid : typeof res.sid === 'string' ? res.sid : null;
      return { ok: true, message: sid ? `Dialing ${to} · ${sid}` : `Dialing ${to}` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Outbound call failed' };
    }
  }, []);

  const setConsoleKey = useCallback(
    (key: string) => {
      const stored = storeConsoleKey(key);
      setConsoleKeyState(stored);
      flash(stored ? 'Console key set for this tab.' : 'Console key cleared.');
    },
    [flash],
  );

  const setMuted = useCallback(
    (value: boolean) => {
      engine.muted = value;
      setMutedState(value);
    },
    [engine],
  );

  /* ---------------- derived ---------------- */

  const toolCalls = useMemo(() => mergeById(snapshot?.toolCalls ?? [], extraTools, 200), [snapshot, extraTools]);
  const protocolEvents = useMemo(
    () => mergeById(snapshot?.protocolEvents ?? [], extraFrames, 400),
    [snapshot, extraFrames],
  );
  const handoff = snapshot?.handoffPacket ?? endHandoff;
  const phase: AudioPhase = pttActive
    ? 'listening'
    : interruptFlash
      ? 'interrupted'
      : speaking
        ? 'speaking'
        : awaiting
          ? 'thinking'
          : 'idle';
  const lineLive = relayStatus === 'open' || twilioStatus === 'live';
  const canBargeIn = speaking || (streaming !== null && !streaming.done);

  return {
    sessionId,
    snapshot,
    health,
    consoleStatus,
    relayStatus,
    twilioStatus,
    language,
    streaming,
    toolCalls,
    protocolEvents,
    handoff,
    lastRollback,
    pinDigits: snapshot?.state.pinBuffer || pinDigits,
    phase,
    lineLive,
    canBargeIn,
    pttSupported,
    pttActive,
    interim,
    notice,
    muted,
    cueIndex,
    consoleKey,
    actions: {
      answer,
      hangup,
      callTwilio,
      sendText,
      pressDigit,
      bargeIn,
      pttStart,
      pttStop,
      runCue,
      reset,
      placeOutbound,
      setConsoleKey,
      setMuted,
    },
  };
}

export type DispatchController = ReturnType<typeof useDispatch>;
