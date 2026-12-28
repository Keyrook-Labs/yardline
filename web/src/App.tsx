import { useCallback, useEffect, useState } from 'react';
import { PanelRightOpen, RotateCcw } from 'lucide-react';
import { useDispatch } from './useDispatch';
import { VoiceDeck } from './components/VoiceDeck';
import { CorridorMap } from './components/CorridorMap';
import { DispatchBoard } from './components/DispatchBoard';
import { CallTranscript } from './components/CallTranscript';
import { ProtocolDrawer } from './components/ProtocolDrawer';
import type { LinkStatus } from './types';

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName);
}

function Indicator({ label, on, title }: { label: string; on: boolean | LinkStatus; title?: string }) {
  const state = on === true || on === 'open' ? 'on' : on === 'connecting' ? 'wait' : 'off';
  return (
    <span className={`ind ind-${state}`} title={title}>
      <span className="ind-dot" />
      {label}
    </span>
  );
}

export default function App() {
  const ctl = useDispatch();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const { snapshot, health } = ctl;
  const bargeIn = ctl.actions.bargeIn;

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

  const unitMp = snapshot?.activeTicket?.milepost ?? snapshot?.state.milepost;
  const emergency = Boolean(snapshot?.activeTicket || snapshot?.state.issueType);

  return (
    <div className="app">
      <header className="masthead">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <span />
            <span />
          </span>
          <span className="brand-name">YARDLINE</span>
          <span className="brand-sub">Fleet &amp; Roadside Voice Dispatch</span>
        </div>
        <div className="mast-status">
          {emergency && <span className="tag tag-live mono">LIVE INCIDENT{unitMp !== undefined ? ` · MP ${unitMp}` : ''}</span>}
          <Indicator label="CONSOLE" on={ctl.consoleStatus} title="/ws/console live link" />
          <Indicator label="RELAY" on={ctl.relayStatus} title="/ws/relay ConversationRelay line" />
          <Indicator label="TWILIO" on={health?.twilioConfigured ?? false} />
          <Indicator label="SMS" on={health?.smsEnabled ?? false} />
          <span className="mono mast-llm">{health ? health.llmProvider.toUpperCase() : 'SERVER —'}</span>
        </div>
        <div className="mast-actions">
          <span className="mono mast-session" title="Stable console session">
            {ctl.sessionId}
          </span>
          <button type="button" className="btn btn-quiet" onClick={() => void ctl.actions.reset()}>
            <RotateCcw size={14} /> Reset
          </button>
          <button type="button" className="btn btn-quiet" onClick={() => setDrawerOpen(true)} title="Protocol drawer (P)">
            <PanelRightOpen size={14} /> Protocol
          </button>
        </div>
      </header>

      <main className="workspace">
        <VoiceDeck ctl={ctl} />
        <div className="stage">
          <section className="panel map-panel">
            <header className="panel-head">
              <span className="micro">I-80 CORRIDOR · NEBRASKA · MP 120–170</span>
              <span className="legend">
                <span className="lg lg-unit" /> Stranded unit
                <span className="lg lg-vendor" /> Service vendor
                <span className="lg lg-route" /> Dispatch route
              </span>
            </header>
            <CorridorMap snapshot={snapshot} handoff={ctl.handoff} />
          </section>
          <div className="lower">
            <DispatchBoard snapshot={snapshot} handoff={ctl.handoff} />
            <CallTranscript
              transcripts={snapshot?.transcripts ?? []}
              streaming={ctl.streaming}
              interruptions={snapshot?.state.interruptionCount ?? 0}
            />
          </div>
        </div>
      </main>

      {ctl.notice && (
        <div className="notice mono" role="status">
          {ctl.notice}
        </div>
      )}

      <ProtocolDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        sessionId={ctl.sessionId}
        health={health}
        latency={snapshot?.latency ?? null}
        events={ctl.protocolEvents}
        consoleStatus={ctl.consoleStatus}
        relayStatus={ctl.relayStatus}
        placeOutbound={ctl.actions.placeOutbound}
        consoleKey={ctl.consoleKey}
        setConsoleKey={ctl.actions.setConsoleKey}
      />
    </div>
  );
}
