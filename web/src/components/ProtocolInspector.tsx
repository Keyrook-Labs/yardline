import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowDownLeft, ArrowUpRight, Check, Download, KeyRound, Lock, PhoneOutgoing, RefreshCw, ShieldCheck, Unlock, X } from 'lucide-react';
import type { HealthResponse, LatencyStats, LinkStatus, ProtocolEvent, TranscriptEntry } from '../types';
import { E164_PATTERN, isValidConsoleKey } from '../relayClient';
import { fmtClock, fmtMs, prettyJson } from '../format';
import { countRollbacks, languageSwitches } from '../lib/telemetry';
import { exportAuditLog, type AuditExportResult } from '../lib/auditExport';

export interface YardlinePreflight {
  version: string;
  liveReady: boolean;
  checks: {
    twilioWebhookSignature: { enforced: boolean; ready: boolean };
    conversationRelayWss: { path: string; registered: boolean; httpsConfigured: boolean; ready: boolean };
    voiceSdkBrowserToken: { path: string; configured: boolean; ready: boolean };
    smsVendorAcceptWebhook: { path: string; registered: boolean; ready: boolean };
    llmProvider: { provider: string; mode: string; ready: boolean };
    sqliteWrite: { ready: boolean };
  };
}

type Filter = 'all' | 'inbound' | 'outbound';

interface Props {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  health: HealthResponse | null;
  latency: LatencyStats | null;
  events: ProtocolEvent[];
  transcripts: TranscriptEntry[];
  /** The current call's relay upgrade carried a valid X-Twilio-Signature. */
  hmacVerified: boolean;
  consoleStatus: LinkStatus;
  relayStatus: LinkStatus;
  placeOutbound: (to: string, key?: string) => Promise<{ ok: boolean; message: string }>;
  consoleKey: string;
  setConsoleKey: (key: string) => void;
  onSimulateGlitch?: () => Promise<boolean> | void;
  onSimulateSilenceNudge?: () => boolean;
  onSimulatePartialCaption?: () => boolean;
  initialPreflight?: YardlinePreflight | null;
}

/** Only claims verification for a call whose upgrade was actually checked. */
function HmacBadge({ verified, enforced }: { verified: boolean; enforced: boolean }) {
  return (
    <span className={`hmac${verified ? ' ok' : ''}`} title="X-Twilio-Signature check on the /ws/relay upgrade">
      {verified ? <ShieldCheck size={12} /> : enforced ? <Lock size={12} /> : <Unlock size={12} />}
      {verified ? 'HMAC Verified' : enforced ? 'HMAC required' : 'HMAC off · simulator'}
    </span>
  );
}

/** Live ConversationRelay counters for the current call. */
function Telemetry({ latency, events, transcripts }: Pick<Props, 'latency' | 'events' | 'transcripts'>) {
  const switches = languageSwitches(events);
  return (
    <section className="telemetry" aria-label="Live ConversationRelay telemetry">
      <div className="metric">
        <span className="metric-label">TTFT</span>
        <span className="mono metric-value">{fmtMs(latency?.lastTtftMs)}</span>
        <span className="mono metric-note">avg {fmtMs(latency?.averageTtftMs)}</span>
      </div>
      <div className="metric">
        <span className="metric-label">Barge-in Rollbacks</span>
        <span className="mono metric-value">{countRollbacks(transcripts)}</span>
        <span className="mono metric-note">unheard tails</span>
      </div>
      <div className="metric">
        <span className="metric-label">Language Switches</span>
        <span className="mono metric-value">{switches.count}</span>
        <span className="mono metric-note">{switches.route}</span>
      </div>
    </section>
  );
}

/** Keyed by session in the drawer, so a confirmation never outlives the call it names. */
function AuditExport({ sessionId, onSimulateGlitch, onSimulateSilenceNudge, onSimulatePartialCaption, simulatorOpen }:
  Pick<Props, 'sessionId' | 'onSimulateGlitch' | 'onSimulateSilenceNudge' | 'onSimulatePartialCaption'> & { simulatorOpen: boolean }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AuditExportResult | null>(null);
  const run = async () => {
    setBusy(true);
    setResult(await exportAuditLog(sessionId));
    setBusy(false);
  };
  return (
    <section className="drawer-section audit">
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
        <button type="button" className="dbtn dbtn-ink audit-btn" onClick={() => void run()} disabled={busy || !sessionId}>
          <Download size={14} /> Export Audit Log (.json)
        </button>
        {onSimulateGlitch && (
          <button
            type="button"
            id="sim-line-glitch"
            className="dbtn"
            onClick={() => void onSimulateGlitch()}
            disabled={!simulatorOpen}
            title="Send a ConversationRelay error frame to test graceful voice recovery"
          >
            Test Line Glitch
          </button>
        )}
        {onSimulateSilenceNudge && (
          <button
            type="button"
            id="sim-silence-nudge"
            className="dbtn"
            onClick={() => onSimulateSilenceNudge()}
            disabled={!simulatorOpen}
            title="Simulate a driver silence timeout on the current call"
          >
            Test Silence Nudge
          </button>
        )}
        {onSimulatePartialCaption && (
          <button
            type="button"
            id="sim-partial-caption"
            className="dbtn"
            onClick={() => onSimulatePartialCaption()}
            disabled={!simulatorOpen}
            title="Send a ConversationRelay interim speech frame (last: false) with synthetic PIN & phone digits to verify redaction"
          >
            Test Live Caption
          </button>
        )}
      </div>
      <p className={`audit-note${result ? (result.ok ? ' ok' : ' failed') : ''}`} role="status">
        {result?.ok && <Check size={13} strokeWidth={2.6} />}
        {result ? result.message : 'Frames, tools, revisions, SMS and whisper brief, redacted on the server.'}
      </p>
    </section>
  );
}

function ConsoleKeyForm({ consoleKey, setConsoleKey }: Pick<Props, 'consoleKey' | 'setConsoleKey'>) {
  const [draft, setDraft] = useState('');
  const value = draft.trim();
  const invalid = value !== '' && !isValidConsoleKey(value);
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!value || invalid) return;
    setConsoleKey(value);
    setDraft('');
  };
  return (
    <section className="drawer-section">
      <h3 className="drawer-h">Operator console key</h3>
      <form className="dial key-form" onSubmit={save}>
        <input
          className="mono"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={consoleKey ? '•••••••• stored for this tab' : 'CONSOLE_API_KEY (optional)'}
          aria-label="Operator console key"
          aria-invalid={invalid}
          type="password"
          autoComplete="off"
        />
        <button type="submit" className="dbtn dbtn-ink" disabled={!value || invalid}>
          <KeyRound size={14} /> Save
        </button>
        <button type="button" className="dbtn" onClick={() => setConsoleKey('')} disabled={!consoleKey}>
          Clear
        </button>
      </form>
      <div className={`mono dial-result${consoleKey ? ' ok-text' : ''}`}>
        {invalid
          ? 'Use letters, digits and - . _ ~ only; the key travels as a WebSocket subprotocol.'
          : consoleKey
            ? 'Key set. Sent as X-Console-Api-Key on REST and auth.<key> on /ws/console, this tab only.'
            : 'No key. Needed only when the server sets CONSOLE_API_KEY.'}
      </div>
    </section>
  );
}

function Frame({ ev }: { ev: ProtocolEvent }) {
  const [open, setOpen] = useState(false);
  const inbound = ev.direction === 'inbound';
  return (
    <li className={`frame${open ? ' open' : ''}`}>
      <button type="button" className="frame-line" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className={`frame-dir ${inbound ? 'in' : 'out'}`} aria-label={ev.direction}>
          {inbound ? <ArrowDownLeft size={12} /> : <ArrowUpRight size={12} />}
        </span>
        <span className="mono frame-type">{ev.frame_type}</span>
        <span className="mono dim frame-who">{inbound ? 'Twilio → app' : 'App → Twilio'}</span>
        <span className="mono dim frame-time">{fmtClock(ev.created_at)}</span>
      </button>
      {open && <pre className="mono frame-json">{prettyJson({ type: ev.frame_type, ...ev.payload })}</pre>}
    </li>
  );
}

export function ProtocolInspector(props: Props) {
  const { open, onClose, health, latency, events } = props;
  const [filter, setFilter] = useState<Filter>('all');
  const [to, setTo] = useState('');
  const [key, setKey] = useState('');
  const [dialResult, setDialResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [dialing, setDialing] = useState(false);
  const [preflight, setPreflight] = useState<YardlinePreflight | null>(props.initialPreflight ?? null);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  const loadPreflight = useCallback(async () => {
    setPreflightBusy(true);
    try {
      const r = await fetch('/api/preflight', { cache: 'no-store' });
      if (r.ok) setPreflight((await r.json()) as YardlinePreflight);
    } catch {
      /* offline or unit-test render */
    } finally {
      setPreflightBusy(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      closeRef.current?.focus();
      if (!props.initialPreflight) void loadPreflight();
    }
  }, [open, props.initialPreflight, loadPreflight]);

  const shown = useMemo(() => {
    const list = filter === 'all' ? events : events.filter((e) => e.direction === filter);
    return [...list].reverse();
  }, [events, filter]);

  const counts = useMemo(
    () => ({
      inbound: events.filter((e) => e.direction === 'inbound').length,
      outbound: events.filter((e) => e.direction === 'outbound').length,
    }),
    [events],
  );

  const signed = health?.signatureEnforced === true;
  const validTo = E164_PATTERN.test(to.trim());

  const dial = async (e: FormEvent) => {
    e.preventDefault();
    if (!validTo || dialing) return;
    setDialing(true);
    setDialResult(await props.placeOutbound(to.trim(), key.trim() || undefined));
    setDialing(false);
  };

  return (
    <>
      <div className={`scrim${open ? ' open' : ''}`} onClick={onClose} aria-hidden="true" />
      <aside className={`drawer${open ? ' open' : ''}`} inert={!open} aria-label="Protocol Inspector">
        <header className="drawer-head">
          <div>
            <div className="drawer-kicker">Twilio ConversationRelay</div>
            <div className="drawer-title-row">
              <h2>Protocol Inspector</h2>
              <HmacBadge verified={props.hmacVerified} enforced={signed} />
            </div>
          </div>
          <button type="button" className="icon-btn" ref={closeRef} onClick={onClose} aria-label="Close inspector (Esc)">
            <X size={16} />
          </button>
        </header>

        <Telemetry latency={latency} events={events} transcripts={props.transcripts} />

        <AuditExport
          key={props.sessionId}
          sessionId={props.sessionId}
          onSimulateGlitch={props.onSimulateGlitch}
          onSimulateSilenceNudge={props.onSimulateSilenceNudge}
          onSimulatePartialCaption={props.onSimulatePartialCaption}
          simulatorOpen={props.relayStatus === 'open'}
        />

        <section className="drawer-section" id="preflight-card" aria-label="Twilio live preflight readiness">
          <div className="preflight-head">
            <h3 className="drawer-h" style={{ margin: 0 }}>Twilio Preflight (/api/preflight)</h3>
            <div className="preflight-head-right">
              {preflight && (
                <span className={`preflight-pill${preflight.liveReady ? ' is-ready' : ' is-demo'}`}>
                  {preflight.liveReady ? 'LIVE READY' : 'DEMO MODE'}
                </span>
              )}
              <button type="button" id="preflight-refresh" className="dbtn" onClick={() => void loadPreflight()} disabled={preflightBusy}>
                <RefreshCw size={12} /> {preflightBusy ? 'Checking…' : 'Re-check'}
              </button>
            </div>
          </div>
          {preflight && (
            <ul className="preflight-grid mono">
              <li className={preflight.checks.twilioWebhookSignature.ready ? 'is-ok' : 'is-warn'}>
                HMAC · {preflight.checks.twilioWebhookSignature.enforced ? 'enforced' : 'off (sim)'}
              </li>
              <li className={preflight.checks.conversationRelayWss.registered ? 'is-ok' : 'is-bad'}>
                WSS · {preflight.checks.conversationRelayWss.path} {preflight.checks.conversationRelayWss.httpsConfigured ? 'HTTPS' : 'local'}
              </li>
              <li className={preflight.checks.sqliteWrite.ready ? 'is-ok' : 'is-bad'}>
                SQLite WAL · {preflight.checks.sqliteWrite.ready ? 'ok' : 'failed'}
              </li>
              <li className={preflight.checks.llmProvider.ready ? 'is-ok' : 'is-warn'}>
                LLM · {preflight.checks.llmProvider.provider} ({preflight.checks.llmProvider.mode})
              </li>
              <li className={preflight.checks.voiceSdkBrowserToken.ready ? 'is-ok' : 'is-warn'}>
                Voice SDK · {preflight.checks.voiceSdkBrowserToken.configured ? 'ready' : 'off'}
              </li>
              <li className={preflight.checks.smsVendorAcceptWebhook.registered ? 'is-ok' : 'is-warn'}>
                Vendor SMS · {preflight.checks.smsVendorAcceptWebhook.registered ? 'route ok' : 'missing'}
              </li>
            </ul>
          )}
        </section>

        <section className="drawer-section">
          <div className={`security${signed ? ' on' : ''}`}>
            {signed ? <Lock size={14} /> : <Unlock size={14} />}
            <div>
              <div className="security-title">{signed ? 'X-Twilio-Signature HMAC-SHA1 enforced' : 'Local simulator · unsigned frames'}</div>
              <div className="mono dim">
                {signed
                  ? 'Webhook and relay upgrade requests are validated against the account auth token.'
                  : 'Signature checks are off. /ws/sim takes simulator calls under SIM- IDs only.'}
              </div>
            </div>
          </div>
          <dl className="kv">
            <div>
              <dt>Session</dt>
              <dd>{props.sessionId}</dd>
            </div>
            <div>
              <dt>Number</dt>
              <dd>{health?.phoneNumber || '—'}</dd>
            </div>
            <div>
              <dt>LLM</dt>
              <dd>{health?.llmProvider ?? '—'}</dd>
            </div>
            <div>
              <dt>Voice SDK</dt>
              <dd>{health?.voiceSdkConfigured ? 'Configured' : 'Off'}</dd>
            </div>
            <div>
              <dt>SMS</dt>
              <dd>{health?.smsEnabled ? 'Enabled' : 'Preview only'}</dd>
            </div>
            <div>
              <dt>Sockets</dt>
              <dd>
                console {props.consoleStatus} · relay {props.relayStatus}
              </dd>
            </div>
            <div>
              <dt>Build</dt>
              <dd>{health?.version ?? '—'}</dd>
            </div>
            <div>
              <dt>TTFT samples</dt>
              <dd>{latency?.samples ?? 0}</dd>
            </div>
            <div>
              <dt>Active calls</dt>
              <dd>{health?.activeCalls ?? '—'}</dd>
            </div>
          </dl>
        </section>

        <ConsoleKeyForm consoleKey={props.consoleKey} setConsoleKey={props.setConsoleKey} />

        {health?.outboundEnabled && (
          <section className="drawer-section">
            <h3 className="drawer-h">Outbound call</h3>
            <form className="dial" onSubmit={dial}>
              <input
                className="mono"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                placeholder="+15555550123"
                aria-label="Destination number in E.164"
                inputMode="tel"
                autoComplete="off"
              />
              <input
                className="mono"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="X-Outbound-Key (optional)"
                aria-label="Outbound key"
                type="password"
                autoComplete="off"
              />
              <button type="submit" className="dbtn dbtn-ink" disabled={!validTo || dialing}>
                <PhoneOutgoing size={14} /> {dialing ? 'Dialing…' : 'Place call'}
              </button>
            </form>
            {dialResult && <div className={`mono dial-result${dialResult.ok ? ' ok-text' : ''}`}>{dialResult.message}</div>}
          </section>
        )}

        <section className="drawer-frames">
          <div className="frames-head">
            <h3 className="drawer-h">Frames</h3>
            <div className="seg-ctl" role="tablist">
              {(['all', 'inbound', 'outbound'] as Filter[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  role="tab"
                  aria-selected={filter === f}
                  className={filter === f ? 'on' : ''}
                  onClick={() => setFilter(f)}
                >
                  {f === 'all' ? `All ${events.length}` : f === 'inbound' ? `In ${counts.inbound}` : `Out ${counts.outbound}`}
                </button>
              ))}
            </div>
          </div>
          {shown.length === 0 ? (
            <p className="empty">setup, prompt, dtmf, interrupt, text, language and end frames are logged here.</p>
          ) : (
            <ol className="frames">
              {shown.map((ev) => (
                <Frame key={String(ev.id)} ev={ev} />
              ))}
            </ol>
          )}
        </section>
      </aside>
    </>
  );
}
