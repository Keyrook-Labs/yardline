import { useEffect, useState } from 'react';
import {
  ArrowLeft, Bell, BellOff, ChevronDown, KeyRound, Mic, Phone, PhoneOff, Scissors, ShieldCheck, Thermometer, Volume2, VolumeX,
} from 'lucide-react';
import type { DispatchController } from '../useDispatch';
import type { AudioPhase } from '../types';
import { dtmfFrequencies } from '../voice';
import { lockSecondsLeft } from '../format';
import { unitTitle } from '../mapScene';
import { SHIFTS } from '../lib/shifts';
import { formatReading } from '../lib/workOrder';

const PIN_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
const WAVE_BARS = 34;

export const PHASE_LABEL: Record<AudioPhase, string> = {
  idle: 'Line idle',
  ringing: 'Line ringing',
  listening: 'Listening to driver',
  thinking: 'Dispatcher thinking',
  speaking: 'Dispatcher speaking',
  interrupted: 'Barge-in, reply cut',
};

function Wave({ phase }: { phase: AudioPhase }) {
  return (
    <div className={`wave wave-${phase}`} aria-label={PHASE_LABEL[phase]}>
      {Array.from({ length: WAVE_BARS }, (_, i) => (
        <span
          key={i}
          style={{
            animationDelay: `${(i * 53) % 420}ms`,
            animationDuration: `${620 + ((i * 97) % 380)}ms`,
          }}
        />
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

function Wordmark() {
  return (
    <span className="wordmark">
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <rect width="22" height="22" rx="6" className="mark-bg" />
        <path d="M6 15.5L11 6.5L16 15.5" className="mark-line" />
        <path d="M8.6 12.2H13.4" className="mark-line thin" />
      </svg>
      Yardline
    </span>
  );
}

/** While watching a phone call the console only shows how many digits are in. */
function PinDrawer({ ctl }: { ctl: DispatchController }) {
  const [open, setOpen] = useState(false);
  const state = ctl.snapshot?.state;
  const lockLeft = usePinLock(state?.pinLockedUntil ?? null);
  const triesLeft = state?.pinAttemptsRemaining ?? 5;
  return (
    <div className={`pin${open ? ' open' : ''}`}>
      <div className="pin-row">
        <KeyRound size={14} className="pin-icon" />
        <div className="pin-copy">
          <span className="pin-title">Driver PIN</span>
          {lockLeft > 0 ? (
            <span className="pin-note warn" role="status">
              Locked for {lockLeft} s
            </span>
          ) : ctl.watching ? (
            <span className="pin-note">Not verified</span>
          ) : (
            <span className="pin-note">
              Demo PIN <span className="mono">{SHIFTS[ctl.shift].pin}</span>
              {triesLeft < 5 ? ` · ${triesLeft} ${triesLeft === 1 ? 'try' : 'tries'} left` : ''}
            </span>
          )}
        </div>
        <div className="pin-cells" role="img" aria-label={`PIN entry, ${ctl.pinCount} of 4 digits`}>
          {Array.from({ length: 4 }, (_, i) => (
            <span key={i} className={i < ctl.pinCount ? 'filled' : undefined} />
          ))}
        </div>
        {!ctl.watching && (
          <button
            type="button"
            className="pin-toggle"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-label="Toggle DTMF keypad"
          >
            <ChevronDown size={15} />
          </button>
        )}
      </div>
      {open && !ctl.watching && (
        <div className="keypad">
          {PIN_KEYS.map((k) => {
            const hz = dtmfFrequencies(k);
            return (
              <button key={k} type="button" className="key" onClick={() => void ctl.actions.pressDigit(k)} disabled={lockLeft > 0}>
                <span className="key-digit">{k}</span>
                <span className="key-hz mono">{hz ? `${hz[0]}·${hz[1]}` : ''}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function VerifiedBadge({ ctl }: { ctl: DispatchController }) {
  const unit = ctl.snapshot?.unit ?? null;
  const state = ctl.snapshot?.state;
  const reefer = state?.reeferTempF ?? unit?.reeferTempF;
  return (
    <div className="verified">
      <ShieldCheck size={16} className="verified-icon" />
      <div className="verified-copy">
        <span className="verified-name">
          {unit?.driverName ?? state?.driverName ?? 'Driver'} · {unitTitle(unit?.unitId ?? state?.unitId)}
        </span>
        <span className="verified-note">
          PIN verified{unit?.truckModel ? ` · ${unit.truckModel}` : ''}
        </span>
      </div>
      {unit?.slaPriority === 'CRITICAL' && <span className="verified-chip priority" title="SLA critical">Critical</span>}
      {reefer != null && (
        <span className="verified-chip mono" title="Reefer temperature">
          <Thermometer size={13} aria-hidden="true" /> {formatReading(reefer)}
        </span>
      )}
    </div>
  );
}

export function RadioHeader({ ctl }: { ctl: DispatchController }) {
  const { phase, language, lineLive, relayStatus, twilioStatus, actions, consoleStatus } = ctl;
  const verified = ctl.snapshot?.state.verified === true;
  const connecting = relayStatus === 'connecting' || twilioStatus === 'connecting';
  const spanish = language === 'es-US';
  const linkOn = consoleStatus === 'open';
  const carrier = ctl.watching
    ? 'Live PSTN feed'
    : twilioStatus === 'live' ? 'Twilio WebRTC' : relayStatus === 'open' ? 'Relay simulator' : 'No carrier';
  const watchedPhase = ctl.snapshot?.active ? 'Phone call in progress' : 'Listening for calls';

  return (
    <header className="radio">
      <div className="radio-top">
        <Wordmark />
        <span className={`link${linkOn ? ' on' : consoleStatus === 'connecting' ? ' wait' : ''}`} title="Console link /ws/console">
          <span className="link-dot" />
          {linkOn ? 'Connected' : consoleStatus === 'connecting' ? 'Connecting' : 'Offline'}
        </span>
        <span className="radio-spacer" />
        <span className="lang" aria-label={`Call language ${spanish ? 'Spanish' : 'English'}`}>
          <span className={spanish ? undefined : 'on'}>EN</span>
          <span className={spanish ? 'on' : undefined}>ES</span>
        </span>
        <button
          type="button"
          className={`radio-icon${ctl.lineSounds ? ' on' : ''}`}
          onClick={() => actions.setLineSounds(!ctl.lineSounds)}
          aria-label={ctl.lineSounds ? 'Mute line sounds' : 'Turn on line sounds'}
          aria-pressed={ctl.lineSounds}
          title={ctl.lineSounds ? 'Line sounds on: ring, keypad tones and chime, after your first click' : 'Line sounds off'}
        >
          {ctl.lineSounds ? <Bell size={15} /> : <BellOff size={15} />}
        </button>
        <button
          type="button"
          className={`radio-icon${ctl.muted ? '' : ' on'}`}
          onClick={() => actions.setMuted(!ctl.muted)}
          aria-label={ctl.muted ? 'Turn on browser voice preview' : 'Mute browser voice preview'}
          title={ctl.muted ? 'OS Voice: Off. Real Twilio calls stream their own audio.' : 'OS Voice: On'}
        >
          {ctl.muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
        </button>
      </div>

      {ctl.watching ? (
        <div className="radio-controls watching">
          <button type="button" className="rbtn" onClick={actions.stopWatching}>
            <ArrowLeft size={14} /> Back to the simulator
          </button>
        </div>
      ) : (
      <div className="radio-controls">
        {lineLive ? (
          <button type="button" className="rbtn rbtn-hang" onClick={actions.hangup}>
            <PhoneOff size={15} /> Hang up
          </button>
        ) : (
          <button
            type="button"
            className={`rbtn rbtn-answer${phase === 'ringing' ? ' ringing' : ''}`}
            // While the replay rings, it answers by itself; a click must not cancel it.
            onClick={phase === 'ringing' ? undefined : actions.answer}
            disabled={connecting}
          >
            <Phone size={15} /> {connecting ? 'Connecting…' : phase === 'ringing' ? 'Incoming call' : 'Answer line'}
          </button>
        )}
        <button
          type="button"
          className="rbtn"
          onClick={actions.bargeIn}
          disabled={!ctl.canBargeIn}
          title="Cut the dispatcher mid-sentence (B)"
        >
          <Scissors size={14} /> Barge-in
        </button>
        <button
          type="button"
          className={`rbtn${ctl.pttActive ? ' held' : ''}`}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            actions.pttStart();
          }}
          onPointerUp={actions.pttStop}
          onPointerCancel={actions.pttStop}
          disabled={!ctl.pttSupported}
          title={ctl.pttSupported ? 'Hold to speak as the driver' : 'Speech recognition is unavailable in this browser'}
        >
          <Mic size={14} /> {ctl.pttActive ? 'Release' : 'Hold to talk'}
        </button>
      </div>
      )}

      <div className="radio-meter">
        <Wave phase={phase} />
        <span className={`phase phase-${phase}`}>{ctl.watching ? watchedPhase : PHASE_LABEL[phase]}</span>
        <span className="carrier">{carrier}</span>
      </div>

      {verified ? <VerifiedBadge ctl={ctl} /> : <PinDrawer ctl={ctl} />}
    </header>
  );
}
