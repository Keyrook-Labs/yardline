import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Check,
  Grid3x3,
  Mic,
  Phone,
  PhoneCall,
  PhoneOff,
  Scissors,
  Send,
  ShieldCheck,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { DispatchController } from '../useDispatch';
import { SCENARIO_CUES, SPANISH_CORRECTION_CUE } from '../useDispatch';
import type { AudioPhase, ToolCall } from '../types';
import { dtmfFrequencies } from '../voice';
import { fmtClock, isOkStatus, lockSecondsLeft, prettyJson, summarizeArgs } from '../format';

const PIN_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
const LEVEL_SEGMENTS = 18;

const PHASE_LABEL: Record<AudioPhase, string> = {
  idle: 'LINE IDLE',
  listening: 'LISTENING · DRIVER',
  thinking: 'DISPATCHER THINKING',
  speaking: 'DISPATCHER SPEAKING',
  interrupted: 'BARGE-IN · CUT',
};

function LevelBar({ phase }: { phase: AudioPhase }) {
  return (
    <div className={`level level-${phase}`} aria-label={PHASE_LABEL[phase]}>
      {Array.from({ length: LEVEL_SEGMENTS }, (_, i) => (
        <span key={i} className="seg" style={{ animationDelay: `${(i % 6) * 70 + Math.floor(i / 6) * 35}ms` }} />
      ))}
    </div>
  );
}

/** Seconds left on the server PIN lockout, re-rendered once a second while locked. */
function usePinLock(lockedUntil: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (lockedUntil === null) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [lockedUntil]);
  return lockSecondsLeft(lockedUntil, now);
}

function ToolRow({ call }: { call: ToolCall }) {
  const [open, setOpen] = useState(false);
  const ok = isOkStatus(call.status);
  const escalation = call.name === 'escalate_warm_handoff';
  return (
    <li className={`tool-row${open ? ' open' : ''}`}>
      <button type="button" className="tool-line" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="mono tool-time">{fmtClock(call.createdAt)}</span>
        <span className={`tool-status${escalation ? ' alert' : ok ? ' ok' : ''}`} aria-label={call.status}>
          {ok || escalation ? <Check size={11} strokeWidth={3} /> : <span className="mono">!</span>}
        </span>
        <span className="mono tool-name">{call.name}</span>
        <span className="mono tool-ms">{Math.round(call.latencyMs)} ms</span>
      </button>
      <div className="mono tool-args">{summarizeArgs(call.args)}</div>
      {open && (
        <div className="tool-json">
          <div className="tool-json-col">
            <span className="micro">ARGS</span>
            <pre className="mono">{prettyJson(call.args)}</pre>
          </div>
          <div className="tool-json-col">
            <span className="micro">RESULT · {call.status.toUpperCase()}</span>
            <pre className="mono">{prettyJson(call.result)}</pre>
          </div>
        </div>
      )}
    </li>
  );
}

export function VoiceDeck({ ctl }: { ctl: DispatchController }) {
  const { snapshot, phase, language, lineLive, relayStatus, health, twilioStatus, actions } = ctl;
  const [draft, setDraft] = useState('');
  const [padOpen, setPadOpen] = useState(false);
  const feedRef = useRef<HTMLOListElement>(null);
  const state = snapshot?.state;
  const unit = snapshot?.unit ?? null;
  const verified = state?.verified === true;
  const spanish = language === 'es-US';
  const lockLeft = usePinLock(state?.pinLockedUntil ?? null);
  const triesLeft = state?.pinAttemptsRemaining ?? 5;

  useEffect(() => {
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [ctl.toolCalls.length]);

  useEffect(() => {
    if (verified) setPadOpen(false);
  }, [verified]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    void actions.sendText(text).then((ok) => ok && setDraft(''));
  };

  const cue = SCENARIO_CUES[ctl.cueIndex] ?? SCENARIO_CUES[0];
  const twilioReady = health?.voiceSdkConfigured === true;
  const connecting = relayStatus === 'connecting' || twilioStatus === 'connecting';

  return (
    <aside className="deck">
      {/* Call transport */}
      <section className="panel transport">
        <div className="transport-row">
          {lineLive ? (
            <button type="button" className="btn btn-ink" onClick={actions.hangup}>
              <PhoneOff size={15} /> End Call
            </button>
          ) : (
            <button type="button" className="btn btn-ink" onClick={actions.answer} disabled={connecting}>
              <Phone size={15} /> {connecting ? 'Connecting…' : 'Answer Line'}
            </button>
          )}
          {twilioReady && !lineLive && (
            <button
              type="button"
              className="btn btn-compact"
              onClick={actions.callTwilio}
              disabled={connecting}
              title="Call via Twilio (WebRTC, Voice JS SDK)"
              aria-label="Call via Twilio"
            >
              <PhoneCall size={15} /> Twilio
            </button>
          )}
          <button
            type="button"
            className={`btn btn-ptt${ctl.pttActive ? ' held' : ''}`}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              actions.pttStart();
            }}
            onPointerUp={actions.pttStop}
            onPointerCancel={actions.pttStop}
            disabled={!ctl.pttSupported}
            title={ctl.pttSupported ? 'Hold to speak as the driver' : 'SpeechRecognition unavailable in this browser'}
          >
            <Mic size={15} /> {ctl.pttActive ? 'Release' : 'Hold to Talk'}
          </button>
          <button
            type="button"
            className="btn btn-barge"
            onClick={actions.bargeIn}
            disabled={!ctl.canBargeIn}
            title="Cut the dispatcher mid-sentence (B)"
          >
            <Scissors size={15} /> Barge-In
          </button>
        </div>

        <div className="meter-row">
          <LevelBar phase={phase} />
          <span className={`lang-badge${spanish ? ' es' : ''}`}>{spanish ? 'ES-US' : 'EN-US'}</span>
          <button
            type="button"
            className="icon-btn"
            onClick={() => actions.setMuted(!ctl.muted)}
            aria-label={ctl.muted ? 'Enable browser voice preview' : 'Mute browser voice preview'}
            title={ctl.muted ? 'Browser OS voice off (real Twilio calls stream Neural2 audio)' : 'Browser OS voice on'}
          >
            {ctl.muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
          </button>
        </div>
        <div className="meter-caption">
          <span className={`phase phase-${phase}`}>{PHASE_LABEL[phase]}</span>
          <span className="mono dim">
            {twilioStatus === 'live' ? 'TWILIO WEBRTC' : relayStatus === 'open' ? 'RELAY SIM · /ws/relay' : 'NO CARRIER'}
          </span>
        </div>
      </section>

      {/* Driver plate */}
      <section className={`panel plate${verified ? ' verified' : ''}`}>
        {verified ? (
          <>
            <div className="plate-head">
              <span className="tag tag-ok">
                <ShieldCheck size={12} /> VERIFIED
              </span>
              <span className="mono plate-unit">{unit?.unitId ?? state?.unitId}</span>
              <span className="tag tag-quiet">PII REDACTED</span>
            </div>
            <div className="plate-name">{unit?.driverName ?? state?.driverName ?? 'Driver'}</div>
            <div className="plate-meta">
              {unit?.truckModel ?? '—'}
              {unit?.cargo ? ` · ${unit.cargo}` : ''}
            </div>
            <div className="plate-telemetry">
              {unit?.reeferTempF !== null && unit?.reeferTempF !== undefined && (
                <span className="tag tag-cold mono">
                  REEFER {unit.reeferTempF > 0 ? '+' : ''}
                  {unit.reeferTempF}°F
                </span>
              )}
              {unit?.slaPriority && (
                <span className={`tag mono ${unit.slaPriority === 'CRITICAL' ? 'tag-cold' : 'tag-quiet'}`}>
                  SLA {unit.slaPriority}
                </span>
              )}
              <span className="mono dim">
                {unit?.corridor ?? 'I-80'} · MP {state?.milepost ?? unit?.milepost} {state?.direction ?? unit?.direction}
              </span>
            </div>
          </>
        ) : (
          <>
            <div className="plate-head">
              <span className="plate-warn">UNVERIFIED CALLER</span>
              {lockLeft > 0 ? (
                <span className="mono pin-lock" role="status">
                  PIN LOCKED · {lockLeft} S
                </span>
              ) : (
                <span className="mono dim">
                  DIAL PIN 4812{triesLeft < 5 ? ` · ${triesLeft} ${triesLeft === 1 ? 'TRY' : 'TRIES'} LEFT` : ''}
                </span>
              )}
              <button
                type="button"
                className={`icon-btn${padOpen ? ' on' : ''}`}
                onClick={() => setPadOpen((o) => !o)}
                aria-expanded={padOpen}
                aria-label="Toggle DTMF keypad"
              >
                <Grid3x3 size={14} />
              </button>
            </div>
            <div className="pin-cells" aria-label="PIN entry">
              {Array.from({ length: 4 }, (_, i) => (
                <span key={i} className={`pin-cell mono${ctl.pinDigits[i] ? ' filled' : ''}`}>
                  {ctl.pinDigits[i] ? '•' : ''}
                </span>
              ))}
              <span className="mono dim pin-note">DTMF · ITU-T Q.23</span>
            </div>
            {padOpen && (
              <div className="pinpad">
                {PIN_KEYS.map((k) => {
                  const f = dtmfFrequencies(k);
                  return (
                    <button key={k} type="button" className="pin-key" onClick={() => void actions.pressDigit(k)}>
                      <span className="mono pin-digit">{k}</span>
                      <span className="mono pin-hz">{f ? `${f[0]}·${f[1]}` : ''}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>

      {/* Driver line */}
      <section className="panel line">
        <form className="line-form" onSubmit={submit}>
          <label className="micro" htmlFor="driver-line">
            DRIVER LINE
          </label>
          <div className="line-input">
            <input
              id="driver-line"
              value={ctl.pttActive ? ctl.interim : draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={ctl.pttActive ? 'Listening…' : spanish ? 'Habla el conductor…' : 'Speak as the driver…'}
              readOnly={ctl.pttActive}
              autoComplete="off"
            />
            <button type="submit" className="icon-btn" aria-label="Send to dispatcher" disabled={!draft.trim()}>
              <Send size={14} />
            </button>
          </div>
        </form>
        <div className="cue">
          <span className="mono dim">CUE {cue.step}/3</span>
          <button type="button" className="cue-link" onClick={() => void actions.runCue(cue)}>
            {cue.label}
          </button>
          {cue.step === 2 && (
            <>
              <span className="dim">or</span>
              <button type="button" className="cue-link es" onClick={() => void actions.runCue(SPANISH_CORRECTION_CUE)}>
                “{SPANISH_CORRECTION_CUE.label}”
              </button>
            </>
          )}
        </div>
      </section>

      {/* Tool audit */}
      <section className="panel tools">
        <header className="panel-head">
          <span className="micro">TOOL CALL AUDIT</span>
          <span className="mono dim">{ctl.toolCalls.length} CALLS</span>
        </header>
        {ctl.toolCalls.length === 0 ? (
          <p className="empty">Tool calls appear here as the dispatcher verifies, looks up telemetry and books vendors.</p>
        ) : (
          <ol className="tool-feed" ref={feedRef}>
            {ctl.toolCalls.map((t) => (
              <ToolRow key={String(t.id)} call={t} />
            ))}
          </ol>
        )}
      </section>
    </aside>
  );
}
