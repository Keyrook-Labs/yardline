import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import {
  ArrowDownLeft, ArrowUpRight, AudioLines, Check, ChevronDown, CircleAlert, CircleCheck,
  CircleX, Download, KeyRound, Languages, Lock, PhoneOutgoing, RefreshCw, Scissors,
  ShieldCheck, Terminal, Unlock, X,
} from 'lucide-react';
import type { HealthResponse, LatencyStats, LinkStatus, ProtocolEvent, TranscriptEntry } from '../types';
import { E164_PATTERN, isValidConsoleKey } from '../relayClient';
import { fmtClock, fmtMs, prettyJson } from '../format';
import { countRollbacks, languageSwitches } from '../lib/telemetry';
import { exportAuditLog } from '../lib/auditExport';
import { formatSealCheckMessage, verifyAuditSeal } from '../lib/auditSeal';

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
        <AudioLines className="metric-icon" size={16} aria-hidden="true" />
        <span className="metric-label">TTFT</span>
        <span className="mono metric-value">{fmtMs(latency?.lastTtftMs)}</span>
        <span className="mono metric-note">avg {fmtMs(latency?.averageTtftMs)}</span>
      </div>
      <div className="metric">
        <Scissors className="metric-icon" size={16} aria-hidden="true" />
        <span className="metric-label">Barge-in Rollbacks</span>
        <span className="mono metric-value">{countRollbacks(transcripts)}</span>
        <span className="mono metric-note">unheard tails</span>
      </div>
      <div className="metric">
        <Languages className="metric-icon" size={16} aria-hidden="true" />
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
  const [result, setResult] = useState<{ verified: boolean; message: string } | null>(null);
  const verifyRef = useRef<HTMLInputElement | null>(null);
  const run = async () => {
    setBusy(true);
    setResult(null);
    const { sealStatus, message } = await exportAuditLog(sessionId);
    setResult({ verified: sealStatus === 'verified', message });
    setBusy(false);
  };
  const onVerifyFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setResult(null);
    try {
      const seal = await verifyAuditSeal(await file.text());
      setResult({ verified: seal.status === 'verified', message: formatSealCheckMessage(file.name, seal) });
    } catch (err) {
      setResult({ verified: false, message: `Verification failed: ${String(err)}` });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="drawer-section audit">
      <div className="audit-actions">
        <div className="audit-btn-row">
          <button type="button" className="dbtn dbtn-ink" onClick={() => void run()} disabled={busy || !sessionId}>
            <Download size={14} /> Export Audit Log (.json)
          </button>
          <button
            type="button"
            id="verify-audit-seal"
            disabled={busy}
            className="dbtn"
            onClick={() => verifyRef.current?.click()}
            title="Verify any exported Yardline audit JSON offline with WebCrypto SHA-256"
          >
            <ShieldCheck size={14} /> Verify Seal
          </button>
          <input ref={verifyRef} type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={(e) => void onVerifyFile(e)} />
        </div>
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
      <p className={`audit-note${result ? (result.verified ? ' ok' : ' failed') : ''}`} role="status">
        {result?.verified && <Check size={13} strokeWidth={2.6} />}
        {busy ? 'Checking audit seal…' : result?.message ?? 'Call data redacted on the server'}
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
          placeholder={consoleKey ? '••••••••' : 'CONSOLE_API_KEY (optional)'}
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
      <div className={`mono dial-result${consoleKey && !invalid ? ' ok-text' : ''}`}>
        {invalid
          ? 'Allowed characters: letters, digits, - . _ ~'
          : consoleKey
            ? 'Saved for this tab'
            : 'Required on protected consoles'}
      </div>
    </section>
  );
}

function InspectorMeta({ health, latency, sessionId, hmacVerified, consoleStatus, relayStatus }:
  Pick<Props, 'health' | 'latency' | 'sessionId' | 'hmacVerified' | 'consoleStatus' | 'relayStatus'>) {
  const signed = health?.signatureEnforced === true;
  const fields = [
    ['Session', sessionId],
    ['Number', health?.phoneNumber || '—'],
    ['LLM', health?.llmProvider ?? '—'],
    ['Voice SDK', health?.voiceSdkConfigured ? 'Configured' : 'Off'],
    ['SMS', health?.smsEnabled ? 'Enabled' : 'Preview only'],
    ['Sockets', `console ${consoleStatus} · relay ${relayStatus}`],
    ['Build', health?.version ?? '—'],
    ['TTFT samples', latency?.samples ?? 0],
    ['Active calls', health?.activeCalls ?? '—'],
  ];
  return (
    <details className="inspector-meta">
      <summary>
        <span className="inspector-meta-label">Session details</span>
        <HmacBadge verified={hmacVerified} enforced={signed} />
        <span className="inspector-sockets" title={`Console ${consoleStatus} · Relay ${relayStatus}`}>
          <span className={`socket-dot ${consoleStatus}`} />
          <span className={`socket-dot ${relayStatus}`} />
          <span className="sr-only">Console {consoleStatus} · Relay {relayStatus}</span>
        </span>
        <ChevronDown className="detail-chevron" size={14} aria-hidden="true" />
      </summary>
      <div className={`security${signed ? ' on' : ''}`}>
        {signed ? <Lock size={13} aria-hidden="true" /> : <Unlock size={13} aria-hidden="true" />}
        {signed ? 'X-Twilio-Signature HMAC-SHA1 enforced' : 'Local simulator · unsigned frames'}
      </div>
      <dl className="kv">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function ReadinessCell({ tone, children }: { tone: 'ok' | 'warn' | 'bad'; children: ReactNode }) {
  const Icon = tone === 'ok' ? CircleCheck : tone === 'warn' ? CircleAlert : CircleX;
  return (
    <li className={`is-${tone}`}>
      <Icon size={14} aria-hidden="true" />
      <span>{children}</span>
    </li>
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
        <ChevronDown className="detail-chevron" size={12} aria-hidden="true" />
      </button>
      {open && <pre className="mono frame-json">{prettyJson({ type: ev.frame_type, ...ev.payload })}</pre>}
    </li>
  );
}

export function ProtocolInspector(props: Props & { initialHideTokens?: boolean }) {
  const { open, onClose, health, latency, events } = props;
  const [filter, setFilter] = useState<Filter>('all');
  const [hideTokens, setHideTokens] = useState(Boolean(props.initialHideTokens));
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
    const directed = filter === 'all' ? events : events.filter((e) => e.direction === filter);
    const list = hideTokens ? directed.filter((e) => e.frame_type !== 'text') : directed;
    return [...list].reverse();
  }, [events, filter, hideTokens]);

  const hiddenTokenCount = useMemo(
    () => (hideTokens ? events.filter((e) => (filter === 'all' || e.direction === filter) && e.frame_type === 'text').length : 0),
    [events, filter, hideTokens],
  );

  const counts = useMemo(
    () => ({
      inbound: events.filter((e) => e.direction === 'inbound').length,
      outbound: events.filter((e) => e.direction === 'outbound').length,
    }),
    [events],
  );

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
      <aside className={`drawer protocol-drawer${open ? ' open' : ''}`} inert={!open} aria-label="Protocol Inspector">
        <header className="drawer-head">
          <div>
            <div className="drawer-kicker">Twilio ConversationRelay</div>
            <h2>Protocol Inspector</h2>
          </div>
          <button type="button" className="icon-btn" ref={closeRef} onClick={onClose} aria-label="Close inspector (Esc)">
            <X size={16} />
          </button>
        </header>

        <Telemetry latency={latency} events={events} transcripts={props.transcripts} />

        <section className="drawer-section" id="preflight-card" aria-label="Twilio live preflight readiness">
          <div className="preflight-head">
            <h3 className="drawer-h">Twilio Preflight <span>(/api/preflight)</span></h3>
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
              <ReadinessCell tone={preflight.checks.twilioWebhookSignature.ready ? 'ok' : 'warn'}>
                HMAC · {preflight.checks.twilioWebhookSignature.enforced ? 'enforced' : 'off (sim)'}
              </ReadinessCell>
              <ReadinessCell tone={preflight.checks.conversationRelayWss.registered ? 'ok' : 'bad'}>
                WSS · {preflight.checks.conversationRelayWss.path} {preflight.checks.conversationRelayWss.httpsConfigured ? 'HTTPS' : 'local'}
              </ReadinessCell>
              <ReadinessCell tone={preflight.checks.sqliteWrite.ready ? 'ok' : 'bad'}>
                SQLite WAL · {preflight.checks.sqliteWrite.ready ? 'ok' : 'failed'}
              </ReadinessCell>
              <ReadinessCell tone={preflight.checks.llmProvider.ready ? 'ok' : 'warn'}>
                LLM · {preflight.checks.llmProvider.provider} ({preflight.checks.llmProvider.mode})
              </ReadinessCell>
              <ReadinessCell tone={preflight.checks.voiceSdkBrowserToken.ready ? 'ok' : 'warn'}>
                Voice SDK · {preflight.checks.voiceSdkBrowserToken.configured ? 'ready' : 'off'}
              </ReadinessCell>
              <ReadinessCell tone={preflight.checks.smsVendorAcceptWebhook.registered ? 'ok' : 'warn'}>
                Vendor SMS · {preflight.checks.smsVendorAcceptWebhook.registered ? 'route ok' : 'missing'}
              </ReadinessCell>
            </ul>
          )}
        </section>

        <section className="drawer-section drawer-frames" aria-labelledby="frames-title">
          <div className="frames-head">
            <h3 className="drawer-h" id="frames-title"><Terminal size={15} aria-hidden="true" /> Frames</h3>
            <div className="frames-head-controls">
              <label className="frame-filter-toggle" title="Hide outbound text token frames to inspect protocol events cleanly">
                <input type="checkbox" checked={hideTokens} onChange={(e) => setHideTokens(e.target.checked)} />
                <span>Hide tokens{hiddenTokenCount > 0 ? ` (${hiddenTokenCount})` : ''}</span>
              </label>
              <div className="seg-ctl" role="group" aria-label="Frame direction">
                {(['all', 'inbound', 'outbound'] as Filter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    aria-pressed={filter === f}
                    className={filter === f ? 'on' : ''}
                    onClick={() => setFilter(f)}
                  >
                    {f === 'all' ? `All ${events.length}` : f === 'inbound' ? `In ${counts.inbound}` : `Out ${counts.outbound}`}
                  </button>
                ))}
              </div>
            </div>
          </div>
          {shown.length === 0 ? (
            <p className="frames-empty">
              {hiddenTokenCount > 0 ? `${hiddenTokenCount} text token frames hidden` : events.length ? 'No frames in this direction' : 'Waiting for relay frames'}
            </p>
          ) : (
            <ol className="frames">
              {shown.map((ev) => (
                <Frame key={String(ev.id)} ev={ev} />
              ))}
            </ol>
          )}
        </section>

        <InspectorMeta
          health={health}
          latency={latency}
          sessionId={props.sessionId}
          hmacVerified={props.hmacVerified}
          consoleStatus={props.consoleStatus}
          relayStatus={props.relayStatus}
        />

        <AuditExport
          key={props.sessionId}
          sessionId={props.sessionId}
          onSimulateGlitch={props.onSimulateGlitch}
          onSimulateSilenceNudge={props.onSimulateSilenceNudge}
          onSimulatePartialCaption={props.onSimulatePartialCaption}
          simulatorOpen={props.relayStatus === 'open'}
        />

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
      </aside>
    </>
  );
}
