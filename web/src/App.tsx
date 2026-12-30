import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClipboardList, PanelRight, PhoneCall, PhoneIncoming, Play, RotateCcw, ScrollText, Square } from 'lucide-react';
import { useDispatch } from './useDispatch';
import { CorridorMap, viewSegment } from './components/CorridorMap';
import { DispatchDock } from './components/DispatchDock';
import { ProtocolInspector } from './components/ProtocolInspector';
import { ShiftBriefDrawer } from './components/ShiftBriefDrawer';
import { ShiftRibbon } from './components/ShiftRibbon';
import { WorkOrderSheet } from './components/WorkOrderSheet';
import { requestedDemo } from './lib/demo';
import type { HandoffStatus } from './types';
import { LISTENING } from './lib/live';
import { buildWorkOrder } from './lib/workOrder';
import { workflowSteps } from './lib/workflow';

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
            : 'Play the guided dispatch call for this shift'
      }
    >
      {running ? <Square size={12} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
      {running ? 'Stop demo' : 'Demo Call'}
    </button>
  );
}

export function WatchButton({ watching, onWatch, onStop }: { watching: boolean; onWatch: () => void; onStop: () => void }) {
  return (
    <button
      type="button"
      className={`tbtn tbtn-watch${watching ? ' on' : ''}`}
      aria-pressed={watching}
      onClick={watching ? onStop : onWatch}
      title={watching ? 'Back to the simulator console' : 'Follow live Twilio PSTN calls as they come in'}
    >
      {watching ? <span className="watch-dot" aria-hidden="true" /> : <PhoneIncoming size={14} />}
      Watch Live Calls
    </button>
  );
}

/** Says what the console is following while it watches: nothing yet, or one phone call. */
export function LiveBanner({
  caller,
  active,
  onCall,
  transfer = null,
  phoneNumber,
  onStop,
}: {
  caller: string | null;
  active: boolean;
  /** A call has arrived and is shown. */
  onCall: boolean;
  /** A handed-off caller has left the dispatcher but is still on the phone. */
  transfer?: HandoffStatus | null;
  phoneNumber: string | null;
  onStop: () => void;
}) {
  const moving = transfer === 'bridging' || transfer === 'answered';
  const state = active ? 'Live PSTN call' : moving ? 'Call transferring' : 'Call ended';
  return (
    <div className={`live-banner${onCall && (active || moving) ? ' on' : ''}`} role="status">
      <span className="watch-dot" aria-hidden="true" />
      <span className="live-banner-copy">
        {onCall ? (
          <>
            <strong>{state}</strong>
            {caller && <span className="mono">{caller}</span>}
            {!active && !moving && <span>Listening for the next one…</span>}
          </>
        ) : (
          <>
            <strong>{LISTENING}</strong>
            {phoneNumber && <span className="mono">{phoneNumber}</span>}
          </>
        )}
      </span>
      <button type="button" className="live-stop" onClick={onStop}>
        Stop watching
      </button>
    </div>
  );
}

export default function App() {
  const ctl = useDispatch();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  const { snapshot, health } = ctl;
  const ticket = snapshot?.activeTicket ?? null;
  const order = useMemo(
    () => (sheetOpen ? buildWorkOrder(snapshot, ctl.handoff, Date.now()) : null),
    [sheetOpen, snapshot, ctl.handoff],
  );
  const segment = viewSegment(snapshot, ctl.preview);
  const bargeIn = ctl.actions.bargeIn;
  const { startDemo, stopDemo } = ctl.actions;

  // `?demo=1` or `?demo=2` plays that replay once per page load. The deferral survives StrictMode's double mount.
  const autoStarted = useRef(false);
  useEffect(() => {
    const requested = requestedDemo(window.location.search);
    if (autoStarted.current || !requested) return;
    const id = setTimeout(() => {
      autoStarted.current = true;
      void startDemo(requested);
    }, 0);
    return () => clearTimeout(id);
  }, [startDemo]);

  // A new session or a reset clears the ticket, and the sheet goes with it.
  useEffect(() => {
    if (!ticket) setSheetOpen(false);
  }, [ticket]);

  const onKey = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawerOpen(false);
        setSheetOpen(false);
        setBriefOpen(false);
        return;
      }
      if (sheetOpen) return;
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      if (e.key === 'p' || e.key === 'P') {
        setBriefOpen(false);
        setDrawerOpen((o) => !o);
      }
      if (e.key === 'b' || e.key === 'B') bargeIn();
    },
    [bargeIn, sheetOpen],
  );

  useEffect(() => {
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onKey]);

  const twilioReady = health?.voiceSdkConfigured === true;
  const connecting = ctl.twilioStatus === 'connecting';

  return (
    <div className="app">
      <div className="stage" inert={order !== null}>
        <CorridorMap snapshot={snapshot} handoff={ctl.handoff} preview={ctl.preview} watching={ctl.watching} />
        <DispatchDock ctl={ctl} />

        {/* The extra Twilio button takes the room the session ID uses; the Protocol Inspector still shows it. */}
        <nav className={`topbar${twilioReady && !ctl.lineLive ? ' crowded' : ''}`} aria-label="Map controls">
          <span className="topbar-place">
            <svg className="topbar-shield" width="18" height="19" viewBox="0 0 24 25" aria-hidden="true">
              <path d="M2 2C6 3.5 9 3.5 12 1.5C15 3.5 18 3.5 22 2L23.5 8C24.5 16 19 22 12 25C5 22-0.5 16 0.5 8Z" fill="#fff" />
              <path d="M3.4 3.6C7 4.8 9.6 4.6 12 3.2C14.4 4.6 17 4.8 20.6 3.6L21.6 8.2H2.4Z" fill="#c8102e" />
              <path d="M2.3 9.4H21.7C22.1 16 17.8 20.6 12 23.4C6.2 20.6 1.9 16 2.3 9.4Z" fill="#003f87" />
            </svg>
            <span className="topbar-road">I-80 Nebraska · </span>
            <span className="mono">
              MP {segment.startMp}–{segment.endMp}
            </span>
          </span>
          <span className="topbar-sep" />
          <span className="mono topbar-session" title="Console session">
            {ctl.sessionId}
          </span>
          <span className="topbar-sep" />
          <WatchButton watching={ctl.watching} onWatch={ctl.actions.watchLive} onStop={ctl.actions.stopWatching} />
          <DemoButton
            running={ctl.demo.status === 'running'}
            unavailable={health?.signatureEnforced === true}
            onStart={() => void startDemo(ctl.shift)}
            onStop={stopDemo}
          />
          <button
            type="button"
            className="tbtn"
            onClick={() => setSheetOpen(true)}
            disabled={!ticket}
            title={ticket ? 'Open the printable dispatch work order' : 'The work order opens with the first dispatch'}
          >
            <ClipboardList size={14} /> Work order
          </button>
          <button
            type="button"
            className="tbtn tbtn-brief"
            onClick={() => {
              setDrawerOpen(false);
              setBriefOpen(true);
            }}
            title="Shift operations and ROI brief"
          >
            <ScrollText size={14} /> <span className="tbtn-label">Shift brief</span>
          </button>
          <button type="button" className="tbtn" onClick={() => setDrawerOpen(true)} title="Protocol Inspector (P)">
            <PanelRight size={14} /> Protocol
          </button>
          {twilioReady && !ctl.lineLive && !ctl.watching && (
            <button type="button" className="tbtn" onClick={ctl.actions.callTwilio} disabled={connecting} title="Call through Twilio Voice JS SDK">
              <PhoneCall size={14} /> Via Twilio
            </button>
          )}
          <button type="button" className="tbtn" onClick={() => void ctl.actions.reset()}>
            <RotateCcw size={14} /> Reset
          </button>
        </nav>

        {ctl.watching && (
          <LiveBanner
            caller={ctl.liveCaller}
            active={snapshot?.active === true}
            onCall={snapshot !== null}
            transfer={snapshot?.handoffStatus ?? null}
            phoneNumber={health?.phoneNumber ?? null}
            onStop={ctl.actions.stopWatching}
          />
        )}

        <ShiftRibbon
          shift={ctl.shift}
          onSelect={ctl.actions.selectShift}
          ticket={ticket}
          steps={workflowSteps({
            verified: snapshot?.state.verified === true,
            located: Boolean(ticket) || (snapshot?.state.verified === true && snapshot.state.locationReported),
            vendorLocked: ticket?.vendorStatus ? ticket.vendorStatus === 'accepted' : Boolean(ticket),
            whispered: Boolean(ctl.handoff),
          })}
        />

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
          onSimulateGlitch={ctl.actions.simulateGlitch}
          onSimulateSilenceNudge={ctl.actions.simulateSilenceNudge}
          onSimulatePartialCaption={ctl.actions.simulatePartialCaption}
        />

        <ShiftBriefDrawer open={briefOpen} onClose={() => setBriefOpen(false)} />
      </div>
      {order && <WorkOrderSheet order={order} onClose={() => setSheetOpen(false)} />}
    </div>
  );
}
