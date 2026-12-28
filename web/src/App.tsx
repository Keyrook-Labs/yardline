import { useCallback, useEffect, useRef, useState } from 'react';
import { PanelRight, PhoneCall, Play, RotateCcw, Square } from 'lucide-react';
import { useDispatch } from './useDispatch';
import { CorridorMap } from './components/CorridorMap';
import { DispatchDock } from './components/DispatchDock';
import { ProtocolInspector } from './components/ProtocolInspector';
import { isDemoRequested } from './lib/demo';

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName);
}

export function DemoButton({
  running,
  unavailable,
  onStart,
  onStop,
}: {
  running: boolean;
  unavailable: boolean;
  onStart: () => void;
  onStop: () => void;
}) {
  return (
    <button
      type="button"
      className={`tbtn tbtn-demo${running ? ' running' : ''}`}
      onClick={running ? onStop : onStart}
      disabled={unavailable && !running}
      title={
        unavailable
          ? 'The replay needs the local simulator. This server only takes signed Twilio calls.'
          : running
            ? 'Stop the guided replay and hang up'
            : 'Play a guided 30-second dispatch call'
      }
    >
      {running ? <Square size={12} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
      {running ? 'Stop demo' : 'Demo Call'}
    </button>
  );
}

export default function App() {
  const ctl = useDispatch();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { snapshot, health } = ctl;
  const bargeIn = ctl.actions.bargeIn;
  const { startDemo, stopDemo } = ctl.actions;

  // `?demo=1` plays the replay once per page load. The deferral survives StrictMode's double mount.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (autoStarted.current || !isDemoRequested(window.location.search)) return;
    const id = setTimeout(() => {
      autoStarted.current = true;
      void startDemo();
    }, 0);
    return () => clearTimeout(id);
  }, [startDemo]);

  const onKey = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawerOpen(false);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      if (e.key === 'p' || e.key === 'P') setDrawerOpen((o) => !o);
      if (e.key === 'b' || e.key === 'B') bargeIn();
    },
    [bargeIn],
  );

  useEffect(() => {
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onKey]);

  const twilioReady = health?.voiceSdkConfigured === true;
  const connecting = ctl.twilioStatus === 'connecting';

  return (
    <div className="app">
      <CorridorMap snapshot={snapshot} handoff={ctl.handoff} />
      <DispatchDock ctl={ctl} />

      <nav className="topbar" aria-label="Map controls">
        <span className="topbar-place">
          <svg className="topbar-shield" width="18" height="19" viewBox="0 0 24 25" aria-hidden="true">
            <path d="M2 2C6 3.5 9 3.5 12 1.5C15 3.5 18 3.5 22 2L23.5 8C24.5 16 19 22 12 25C5 22-0.5 16 0.5 8Z" fill="#fff" />
            <path d="M3.4 3.6C7 4.8 9.6 4.6 12 3.2C14.4 4.6 17 4.8 20.6 3.6L21.6 8.2H2.4Z" fill="#c8102e" />
            <path d="M2.3 9.4H21.7C22.1 16 17.8 20.6 12 23.4C6.2 20.6 1.9 16 2.3 9.4Z" fill="#003f87" />
          </svg>I-80 Nebraska · <span className="mono">MP 120–170</span>
        </span>
        <span className="topbar-sep" />
        <span className="mono topbar-session" title="Console session">
          {ctl.sessionId}
        </span>
        <span className="topbar-sep" />
        <DemoButton
          running={ctl.demo.status === 'running'}
          unavailable={health?.signatureEnforced === true}
          onStart={() => void startDemo()}
          onStop={stopDemo}
        />
        <button type="button" className="tbtn" onClick={() => setDrawerOpen(true)} title="Protocol Inspector (P)">
          <PanelRight size={14} /> Protocol
        </button>
        {twilioReady && !ctl.lineLive && (
          <button type="button" className="tbtn" onClick={ctl.actions.callTwilio} disabled={connecting} title="Call through Twilio Voice JS SDK">
            <PhoneCall size={14} /> Via Twilio
          </button>
        )}
        <button type="button" className="tbtn" onClick={() => void ctl.actions.reset()}>
          <RotateCcw size={14} /> Reset
        </button>
      </nav>

      {ctl.notice && (
        <div className="toast" role="status">
          {ctl.notice}
        </div>
      )}

      <ProtocolInspector
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        sessionId={ctl.sessionId}
        health={health}
        latency={snapshot?.latency ?? null}
        events={ctl.protocolEvents}
        transcripts={snapshot?.transcripts ?? []}
        hmacVerified={snapshot?.hmacVerified === true}
        consoleStatus={ctl.consoleStatus}
        relayStatus={ctl.relayStatus}
        placeOutbound={ctl.actions.placeOutbound}
        consoleKey={ctl.consoleKey}
        setConsoleKey={ctl.actions.setConsoleKey}
      />
    </div>
  );
}
