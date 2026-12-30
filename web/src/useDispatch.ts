import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ConsoleLiveClient,
  RelayClient,
  TwilioVoiceLine,
  api,
  createCallSessionId,
  createSessionId,
  getConsoleKey,
  getStableSessionId,
  isSimSessionId,
  setConsoleKey as storeConsoleKey,
  type TwilioLineStatus,
} from './relayClient';
import type {
  AudioPhase,
  ConsoleMessage,
  DockTab,
  HandoffPacket,
  HealthResponse,
  LanguageCode,
  LinkStatus,
  ProtocolEvent,
  RelayInboundFrame,
  RollbackNotice,
  ShiftInfo,
  StateSnapshot,
  ToolCall,
  Vendor,
} from './types';
import { SpeechEngine } from './voice';
import { Foley, installGestureUnlock } from './lib/foley';
import { DEMOS, REEFER_DEMO_SCRIPT, createDemoSessionId, requestedDemo, runDemo, type DemoHost } from './lib/demo';
import { DEFAULT_SHIFT, SHIFTS, shiftOnLine, shiftStorageKey, type ShiftId } from './lib/shifts';
import { commitKeys } from './lib/telemetry';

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

/** The Unit 205 cues speak the replay's own lines, so a manual run matches the scripted one. */
export const REEFER_CUES: readonly ScenarioCue[] = [
  {
    step: 1,
    label: 'Dial PIN 7390, report the reefer alarm at MP 184',
    digits: REEFER_DEMO_SCRIPT.digits,
    ...REEFER_DEMO_SCRIPT.report,
  },
  { step: 2, label: 'Barge-in: cargo at 42°F, send a ThermoKing technician', ...REEFER_DEMO_SCRIPT.correction },
  { step: 3, label: 'Perishable load at risk: get a supervisor', ...REEFER_DEMO_SCRIPT.escalation },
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

export interface DemoState {
  status: 'idle' | 'running' | 'done';
  /** 1-4 while running or done, 0 when idle. */
  step: number;
  shift: ShiftId;
}

function mergeById<T extends { id: string | number }>(base: T[], extra: T[], limit: number): T[] {
  const seen = new Set(base.map((x) => String(x.id)));
  const merged = base.concat(extra.filter((x) => !seen.has(String(x.id))));
  return merged.length > limit ? merged.slice(merged.length - limit) : merged;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function initialShift(): ShiftId {
  return (typeof window !== 'undefined' && requestedDemo(window.location.search)) || DEFAULT_SHIFT;
}

export function useDispatch() {
  const [shift, setShift] = useState<ShiftId>(initialShift);
  const shiftRef = useRef(shift);
  const [roster, setRoster] = useState<ShiftInfo[]>([]);
  const [sessionId, setSessionId] = useState(() => getStableSessionId(undefined, shiftStorageKey(shiftRef.current)));
  // Read at call time, so callbacks stay correct across a session switch.
  const sessionRef = useRef(sessionId);

  const [snapshot, setSnapshot] = useState<StateSnapshot | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [consoleStatus, setConsoleStatus] = useState<LinkStatus>('idle');
  const [relayStatus, setRelayStatus] = useState<LinkStatus>('idle');
  const [twilioStatus, setTwilioStatus] = useState<TwilioLineStatus>('unavailable');
  const [language, setLanguage] = useState<LanguageCode>(() => SHIFTS[shiftRef.current].language);
  const [streaming, setStreaming] = useState<StreamingTurn | null>(null);
  const [extraTools, setExtraTools] = useState<ToolCall[]>([]);
  const [extraFrames, setExtraFrames] = useState<ProtocolEvent[]>([]);
  const [endHandoff, setEndHandoff] = useState<HandoffPacket | null>(null);
  const [lastRollback, setLastRollback] = useState<RollbackNotice | null>(null);
  /** Keys pressed here toward a PIN. Only the count is kept, never the digits. */
  const [pinPressed, setPinPressed] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [awaiting, setAwaiting] = useState(false);
  const [interruptFlash, setInterruptFlash] = useState(false);
  const [pttActive, setPttActive] = useState(false);
  const [interim, setInterim] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [muted, setMutedState] = useState(true);
  const [cueIndex, setCueIndex] = useState(0);
  const [consoleKey, setConsoleKeyState] = useState(() => getConsoleKey());
  const [tab, setTab] = useState<DockTab>('dispatch');
  const [demo, setDemo] = useState<DemoState>(() => ({ status: 'idle', step: 0, shift: shiftRef.current }));
  const [ringing, setRinging] = useState(false);
  /** "Watch Live Calls": the console follows the newest phone call instead of its own session. */
  const [watching, setWatching] = useState(false);
  const [liveCaller, setLiveCaller] = useState<string | null>(null);
  const [lineSounds, setLineSoundsState] = useState(true);

  const relayRef = useRef<RelayClient | null>(null);
  const openRef = useRef<Promise<RelayClient | null> | null>(null);
  const languageRef = useRef<LanguageCode>(SHIFTS[shiftRef.current].language);
  const streamingRef = useRef<StreamingTurn | null>(null);
  const suppressRef = useRef(false);
  const promptSentAtRef = useRef<number | null>(null);
  const recognitionRef = useRef<Recognition | null>(null);
  const finalTextRef = useRef('');
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snapshotRef = useRef<StateSnapshot | null>(null);
  const commitsRef = useRef<{ session: string; keys: Set<string> } | null>(null);
  const repliesRef = useRef(0);
  const replyTextRef = useRef('');
  const demoRef = useRef<AbortController | null>(null);
  const watchingRef = useRef(false);
  /** The session to come back to after watching. */
  const returnSessionRef = useRef(sessionId);

  const foley = useMemo(() => new Foley(), []);
  const engine = useMemo(() => new SpeechEngine({ onSpeakingChange: setSpeaking }), []);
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
      const session = sessionRef.current;
      // A late reply for the session we just left must not repaint the new one.
      if (snap.sessionId && snap.sessionId !== session) return;

      const previous = snapshotRef.current;
      const ownLine = relayRef.current !== null || twilioRef.current?.isLive === true;
      if (previous && !previous.active && snap.active && !ownLine) foley.ring();
      snapshotRef.current = snap;

      const commits = commitKeys(snap);
      const seen = commitsRef.current;
      commitsRef.current = { session, keys: new Set(commits) };
      if (seen?.session === session && commits.some((key) => !seen.keys.has(key))) foley.chime();

      setSnapshot(snap);
      const toolIds = new Set(snap.toolCalls.map((t) => String(t.id)));
      setExtraTools((prev) => prev.filter((t) => !toolIds.has(String(t.id))));
      const frameIds = new Set(snap.protocolEvents.map((e) => String(e.id)));
      setExtraFrames((prev) => prev.filter((e) => !frameIds.has(String(e.id))));
      // An untouched session reports the default language, which must not override the shift's.
      if (snap.active || snap.transcripts.length) applyLanguage(snap.state.language);
      if (snap.state.verified) setPinPressed(0);

      // The live bubble stays until the reply is voiced, or until the server has rolled it back.
      const turn = streamingRef.current;
      if (!turn?.done || engine.isSpeaking) return;
      const reply = [...snap.transcripts].reverse().find((t) => t.role === 'assistant');
      if (!turn.interrupted || reply?.interrupted_tail) updateStreaming(null);
    },
    [applyLanguage, engine, foley, updateStreaming],
  );

  const refresh = useCallback(async () => {
    // "Watch Live Calls" has no session until a phone call arrives.
    if (!sessionRef.current) return;
    try {
      applySnapshot(await api.state(sessionRef.current));
    } catch {
      /* console socket will deliver the next snapshot */
    }
  }, [applySnapshot]);

  /* ---------------- console socket + bootstrap ---------------- */

  /** Points the console at `id` without touching the line. */
  const showSession = useCallback((id: string) => {
    sessionRef.current = id;
    snapshotRef.current = null;
    setSnapshot(null);
    setExtraTools([]);
    setExtraFrames([]);
    setEndHandoff(null);
    setLastRollback(null);
    setSessionId(id);
  }, []);

  const onConsoleMessage = useCallback(
    (msg: ConsoleMessage) => {
      switch (msg.type) {
        case 'state':
          applySnapshot(msg.snapshot);
          break;
        case 'live': {
          if (!watchingRef.current) break;
          setLiveCaller(msg.caller);
          const next = msg.snapshot;
          if (!next) {
            showSession('');
            break;
          }
          if (next.sessionId !== sessionRef.current) {
            showSession(next.sessionId);
            if (next.active) foley.ring();
          }
          applySnapshot(next);
          break;
        }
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
    [applySnapshot, foley, showSession],
  );

  // While watching, the live feed stays open across calls instead of reconnecting per session.
  const feed = watching ? null : sessionId;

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
    if (feed !== null) {
      api
        .state(feed)
        .then((s) => !cancelled && applySnapshot(s))
        .catch(() => undefined);
    }
    api
      .shifts()
      .then((list) => !cancelled && setRoster(list))
      .catch(() => undefined);
    const handlers = { onMessage: onConsoleMessage, onStatus: setConsoleStatus };
    const live = feed === null ? ConsoleLiveClient.live(handlers) : new ConsoleLiveClient(feed, handlers);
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
  }, [feed, consoleKey, applySnapshot, onConsoleMessage, flash]);

  useEffect(
    () => () => {
      relayRef.current?.close();
      engine.stop();
      twilioRef.current?.destroy();
      recognitionRef.current?.abort();
      demoRef.current?.abort();
      foley.dispose();
    },
    [engine, foley],
  );

  useEffect(() => installGestureUnlock(foley, window), [foley]);

  /* ---------------- spoken-progress ticker (fallback timer) ---------------- */

  useEffect(() => {
    if (!speaking) return;
    const id = setInterval(() => {
      const s = streamingRef.current;
      if (s && !s.interrupted) updateStreaming({ ...s, spokenChars: engine.spokenChars() });
    }, 90);
    return () => clearInterval(id);
  }, [speaking, engine, updateStreaming]);

  useEffect(() => {
    if (speaking) return;
    const turn = streamingRef.current;
    if (turn?.done && !turn.interrupted) updateStreaming(null);
  }, [speaking, updateStreaming]);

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
      if (frame.idleReprompt) suppressRef.current = false;
      if (suppressRef.current) return;
      setAwaiting(false);
      const current = streamingRef.current;
      let turn: StreamingTurn;
      if (!current || current.done) {
        engine.beginTurn();
        repliesRef.current += 1;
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
      replyTextRef.current = turn.text;
      updateStreaming(turn);
    },
    [applyLanguage, engine, refresh, updateStreaming],
  );

  const clearView = useCallback(() => {
    setExtraTools([]);
    setExtraFrames([]);
    setEndHandoff(null);
    setLastRollback(null);
    setPinPressed(0);
    setCueIndex(0);
    applyLanguage(SHIFTS[shiftRef.current].language);
  }, [applyLanguage]);

  /** Back from watching to the console's own session. A simulator action does this on its own. */
  const leaveWatch = useCallback(() => {
    if (!watchingRef.current) return;
    watchingRef.current = false;
    setWatching(false);
    setLiveCaller(null);
    clearView();
    showSession(returnSessionRef.current);
  }, [clearView, showSession]);

  const ensureLine = useCallback((): Promise<RelayClient | null> => {
    if (relayRef.current?.isOpen) return Promise.resolve(relayRef.current);
    if (openRef.current) return openRef.current;
    if (twilioRef.current?.isLive) {
      flash('Hang up the live call before using the simulator.');
      return Promise.resolve(null);
    }
    // A console watching a real call's session never lends it to the simulator.
    if (!isSimSessionId(sessionRef.current)) {
      showSession(createSessionId());
      flash('Simulator calls run in their own SIM- session.');
    }
    const p = new Promise<RelayClient | null>((resolve) => {
      const spoken = SHIFTS[shiftRef.current].language;
      const client = new RelayClient(sessionRef.current, {
        onFrame: onRelayFrame,
        onStatus: (status) => {
          if (status === 'open') resolve(client);
          if (status === 'closed') resolve(null);
          // A replaced line reports its close late. It must not touch the current one.
          if (relayRef.current !== client) return;
          setRelayStatus(status);
          if (status === 'closed') {
            relayRef.current = null;
            openRef.current = null;
            setAwaiting(false);
          }
        },
      }, spoken === 'en-US' ? undefined : spoken);
      relayRef.current = client;
      client.connect();
    });
    openRef.current = p;
    void p.then((c) => {
      if (openRef.current === p) openRef.current = null;
      if (!c) flash('Relay line could not connect to /ws/sim');
    });
    return p;
  }, [flash, onRelayFrame, showSession]);

  /** Any manual action on the line takes over from a running demo, and clears a finished one. */
  const takeover = useCallback(() => {
    leaveWatch();
    demoRef.current?.abort();
    setDemo((d) => (d.status === 'done' ? { ...d, status: 'idle', step: 0 } : d));
  }, [leaveWatch]);

  const answer = useCallback(() => {
    takeover();
    setEndHandoff(null);
    void ensureLine();
  }, [ensureLine, takeover]);

  const dropLine = useCallback(() => {
    engine.stop();
    updateStreaming(null);
    recognitionRef.current?.abort();
    setPttActive(false);
    relayRef.current?.close();
    relayRef.current = null;
    twilioRef.current?.hangup();
    setAwaiting(false);
  }, [engine, updateStreaming]);

  const hangup = useCallback(() => {
    takeover();
    dropLine();
  }, [dropLine, takeover]);

  /* ---------------- caller actions ---------------- */

  const sendPrompt = useCallback(
    async (body: string, lang?: LanguageCode) => {
      const line = await ensureLine();
      if (!line) return false;
      const useLang = lang ?? languageRef.current;
      suppressRef.current = false;
      promptSentAtRef.current = performance.now();
      const ok = line.prompt(body, useLang);
      if (ok) setAwaiting(true);
      return ok;
    },
    [ensureLine],
  );

  const sendDigit = useCallback(
    async (digit: string) => {
      foley.dtmf(digit);
      setPinPressed((n) => (n >= 4 ? 1 : n + 1));
      if (pinTimer.current) clearTimeout(pinTimer.current);
      pinTimer.current = setTimeout(() => setPinPressed(0), 4000);
      if (twilioRef.current?.isLive) {
        twilioRef.current.sendDigits(digit);
        return true;
      }
      const line = await ensureLine();
      if (!line) return false;
      suppressRef.current = false;
      promptSentAtRef.current = performance.now();
      return line.dtmf(digit);
    },
    [ensureLine, foley],
  );

  /** Cuts the reply being voiced, at an exact character when given. */
  const cut = useCallback(
    (atChars?: number) => {
      const s = streamingRef.current;
      const live = engine.isSpeaking || (s !== null && !s.done);
      if (!live || !s) return;
      const slice = engine.interrupt(atChars);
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
    },
    [engine, refresh, updateStreaming],
  );

  const bargeIn = useCallback(() => {
    // Pressing B on a quiet line must not end the demo.
    if (!engine.isSpeaking && streamingRef.current?.done !== false) return;
    takeover();
    cut();
  }, [cut, engine, takeover]);

  const simulateGlitch = useCallback(async () => {
    takeover();
    const line = await ensureLine();
    if (!line) return false;
    if (engine.isSpeaking) cut();
    return line.sendError('Simulated STT line dropout', 64101);
  }, [cut, engine, ensureLine, takeover]);

  const simulateSilenceNudge = useCallback(() => {
    takeover();
    return relayRef.current?.simulateSilenceTimeout() ?? false;
  }, [takeover]);

  const simulatePartialCaption = useCallback(() => {
    takeover();
    const lang: LanguageCode = snapshot?.state.language === 'es-US' ? 'es-US' : 'en-US';
    const sample = lang === 'es-US'
      ? 'Mi PIN es 4812 y teléfono 402-555-0199 — alarma del reefer en la milla 146'
      : 'Driver PIN 4812 callback 402-555-0199 — reefer alarm at milepost 146';
    return relayRef.current?.sendPartialPrompt(sample, lang) ?? false;
  }, [snapshot?.state.language, takeover]);

  const sendText = useCallback(
    async (text: string, lang?: LanguageCode) => {
      const body = text.trim();
      if (!body) return false;
      takeover();
      if (engine.isSpeaking) cut();
      return sendPrompt(body, lang);
    },
    [cut, engine, sendPrompt, takeover],
  );

  const pressDigit = useCallback(
    async (digit: string) => {
      takeover();
      await sendDigit(digit);
    },
    [sendDigit, takeover],
  );

  const runCue = useCallback(
    async (cue: ScenarioCue) => {
      if (cue.digits) {
        for (const d of cue.digits) {
          await pressDigit(d);
          await sleep(220);
        }
        await sleep(500);
        // The report answers the PIN prompt. It must not count as cutting that reply off.
        await sendPrompt(cue.text, cue.lang);
      } else {
        await sendText(cue.text, cue.lang);
      }
      setCueIndex(cue.step % SCENARIO_CUES.length);
    },
    [pressDigit, sendPrompt, sendText],
  );

  /* ---------------- push-to-talk ---------------- */

  const pttSupported = recognitionCtor() !== null;

  const pttStart = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      flash('Speech recognition is not available in this browser. Type in the driver line.');
      return;
    }
    takeover();
    if (engine.isSpeaking) cut();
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
  }, [cut, engine, ensureLine, flash, sendText, takeover]);

  const pttStop = useCallback(() => {
    recognitionRef.current?.stop();
  }, []);

  /* ---------------- session ---------------- */

  /** Leaves the current call behind and shows `id` as a clean console. */
  const openSession = useCallback(
    (id: string) => {
      dropLine();
      clearView();
      showSession(id);
    },
    [clearView, dropLine, showSession],
  );

  const callTwilio = useCallback(() => {
    takeover();
    // A real call is never watched under a SIM- ID, which the simulator could otherwise name.
    if (isSimSessionId(sessionRef.current)) openSession(createCallSessionId());
    void twilioRef.current?.connect(sessionRef.current);
  }, [openSession, takeover]);

  const reset = useCallback(async () => {
    const failed = (err: unknown) => {
      const message = err instanceof Error ? err.message : 'unknown error';
      // The server refuses to drop a live phone call or its records without the operator key.
      flash(message.startsWith('403 Protected') ? message.slice(4) : `Reset failed: ${message}`);
    };
    if (watchingRef.current) {
      if (!sessionRef.current) return flash('No live call to reset.');
      await api.reset(sessionRef.current).then(() => flash('Live call reset.'), failed);
      return;
    }
    hangup();
    clearView();
    setDemo((d) => ({ ...d, status: 'idle', step: 0 }));
    try {
      applySnapshot(await api.reset(sessionRef.current));
      flash('Session reset. Corridor cleared.');
    } catch (err) {
      failed(err);
    }
  }, [applySnapshot, clearView, flash, hangup]);

  const watchLive = useCallback(() => {
    if (watchingRef.current) return;
    if (twilioRef.current?.isLive) {
      flash('Hang up the live call before watching others.');
      return;
    }
    demoRef.current?.abort();
    demoRef.current = null;
    setDemo((d) => ({ ...d, status: 'idle', step: 0 }));
    dropLine();
    returnSessionRef.current = sessionRef.current;
    watchingRef.current = true;
    setWatching(true);
    clearView();
    showSession('');
  }, [clearView, dropLine, flash, showSession]);

  /** The simulator's stand-in for the vendor's text message. */
  const vendorReply = useCallback(
    async (decision: 'accept' | 'decline', etaMin?: number) => {
      try {
        const { outcome, snapshot: next } = await api.vendorReply(sessionRef.current, decision, etaMin);
        applySnapshot(next);
        if (outcome === 'superseded') flash('That revision was replaced, so the reply was not accepted.');
        return true;
      } catch (err) {
        flash(err instanceof Error ? err.message : 'The vendor reply failed');
        return false;
      }
    },
    [applySnapshot, flash],
  );

  const startDemo = useCallback(async (target: ShiftId = shiftRef.current) => {
    if (twilioRef.current?.isLive) {
      flash('Hang up the live call before starting the demo.');
      return;
    }
    leaveWatch();
    demoRef.current?.abort();
    const run = new AbortController();
    demoRef.current = run;
    shiftRef.current = target;
    setShift(target);
    setDemo({ status: 'running', step: 1, shift: target });
    const server = await api.health().catch(() => null);
    if (run.signal.aborted || demoRef.current !== run) return;
    if (!server || server.signatureEnforced) {
      demoRef.current = null;
      setDemo({ status: 'idle', step: 0, shift: target });
      flash(server ? 'The demo replay needs the local simulator. This server only takes signed Twilio calls.' : 'Dispatch server unreachable.');
      return;
    }

    // A fresh, unsaved session: the operator's own session and ticket are left alone.
    openSession(createDemoSessionId());

    const host: DemoHost = {
      ring: () => {
        setRinging(true);
        const hush = foley.ring();
        return () => {
          hush();
          setRinging(false);
        };
      },
      answer: async () => (await ensureLine()) !== null,
      dial: sendDigit,
      say: sendPrompt,
      replies: () => repliesRef.current,
      replyText: () => replyTextRef.current,
      spokenChars: () => engine.spokenChars(),
      speaking: () => engine.isSpeaking || streamingRef.current?.done === false,
      bargeIn: cut,
      verified: () => snapshotRef.current?.state.verified === true,
      ticketRev: () => snapshotRef.current?.activeTicket?.rev ?? 0,
      handedOff: () => Boolean(snapshotRef.current?.handoffPacket),
      vendorReply: () => vendorReply('accept'),
      show: setTab,
      step: (step) => setDemo({ status: 'running', step, shift: target }),
    };
    const outcome = await runDemo(host, { signal: run.signal, script: DEMOS[target].script });
    if (demoRef.current !== run) return;
    demoRef.current = null;
    setDemo(outcome === 'done' ? { status: 'done', step: 4, shift: target } : { status: 'idle', step: 0, shift: target });
    if (outcome === 'failed') flash('The demo replay could not finish. Press Demo Call to run it again.');
  }, [cut, engine, ensureLine, flash, foley, leaveWatch, openSession, sendDigit, sendPrompt, vendorReply]);

  /** The Stop button: ends the script and hangs up the demo call. */
  const stopDemo = useCallback(() => {
    if (!demoRef.current) return;
    demoRef.current.abort();
    demoRef.current = null;
    setDemo((d) => ({ ...d, status: 'idle', step: 0 }));
    dropLine();
  }, [dropLine]);

  // A real phone call from the other unit moves the switcher and the map with it.
  const activeShift = shiftOnLine(shift, snapshot?.state);

  const selectShift = useCallback(
    (next: ShiftId) => {
      if (next === activeShift) return;
      if (twilioRef.current?.isLive) {
        flash('Hang up the live call before switching shifts.');
        return;
      }
      leaveWatch();
      demoRef.current?.abort();
      demoRef.current = null;
      shiftRef.current = next;
      setShift(next);
      setDemo({ status: 'idle', step: 0, shift: next });
      const stable = getStableSessionId(undefined, shiftStorageKey(next));
      // Already on that session means another unit called in on it: start clean.
      openSession(stable === sessionRef.current ? createSessionId() : stable);
    },
    [activeShift, flash, leaveWatch, openSession],
  );

  const setLineSounds = useCallback(
    (on: boolean) => {
      foley.muted = !on;
      setLineSoundsState(on);
    },
    [foley],
  );

  const placeOutbound = useCallback(async (to: string, key?: string) => {
    try {
      const res = await api.outbound(to, key);
      return { ok: true, message: res.callSid ? `Dialing ${to} · call placed` : `Dialing ${to} · simulated` };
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
      : ringing
        ? 'ringing'
        : speaking
        ? 'speaking'
        : awaiting
          ? 'thinking'
          : 'idle';
  const lineLive = relayStatus === 'open' || twilioStatus === 'live';
  const preview = useMemo((): { milepost: number; vendors: Vendor[] } | null => {
    const info = roster.find((r) => r.unit.unitId === activeShift);
    if (info) return { milepost: info.unit.milepost, vendors: info.vendors };
    return activeShift === DEFAULT_SHIFT ? null : { milepost: SHIFTS[activeShift].milepost, vendors: [] };
  }, [activeShift, roster]);
  const canBargeIn = speaking || (streaming !== null && !streaming.done);

  return {
    sessionId,
    shift: activeShift,
    preview,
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
    pinCount: snapshot?.state.pinDigitsEntered || pinPressed,
    watching,
    liveCaller,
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
    tab,
    demo,
    lineSounds,
    actions: {
      selectShift,
      setTab,
      startDemo,
      stopDemo,
      setLineSounds,
      answer,
      hangup,
      callTwilio,
      sendText,
      pressDigit,
      bargeIn,
      simulateGlitch,
      simulateSilenceNudge,
      simulatePartialCaption,
      pttStart,
      pttStop,
      runCue,
      reset,
      placeOutbound,
      setConsoleKey,
      setMuted,
      watchLive,
      stopWatching: leaveWatch,
      vendorReply,
    },
  };
}

export type DispatchController = ReturnType<typeof useDispatch>;
