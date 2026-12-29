import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Download, X } from 'lucide-react';
import { sentence } from './DispatchBoard';
import {
  STATUS_LABEL,
  VENDOR_STATUS_LABEL,
  fetchShiftSummary,
  formatUsd,
  languageRoute,
  marginText,
  milepostTrail,
  saveShiftBrief,
  unitName,
  type IncidentStatus,
  type ShiftIncident,
  type ShiftResult,
  type ShiftSummary,
} from '../lib/shiftBrief';

const STATUS_TONE: Record<IncidentStatus, string> = {
  within_sla: ' ok',
  at_risk: ' risk',
  escalated: ' risk',
  on_call: ' live',
  no_dispatch: ' idle',
};

function IncidentRow({ incident }: { incident: ShiftIncident }) {
  const d = incident.dispatch;
  const cargo = incident.cargo.split(' (')[0];
  return (
    <li className="ledger-row">
      <div className="ledger-head">
        <span className="ledger-unit">{unitName(incident.unitId)}</span>
        <span className="ledger-driver">
          {incident.driverName}
          {incident.caller ? ` · ${incident.caller}` : ''}
          {incident.live ? ' · on the line' : ''}
        </span>
        <span className={`status${STATUS_TONE[incident.status] ?? ''}`}>{STATUS_LABEL[incident.status]}</span>
        {incident.escalation && (
          <span className="sev" title={`Supervisor briefed: ${incident.escalation.reason}`}>
            {sentence(incident.escalation.severity)}
          </span>
        )}
      </div>
      {d ? (
        <>
          <div className="mono ledger-meta">
            {d.ticketId} · Rev {d.rev} · {d.corridor} {milepostTrail(d.mileposts, d.direction)}
          </div>
          <div className="ledger-line">
            {sentence(d.fault)} · {d.vendorName} · ETA {d.etaMin} min
            {d.vendorStatus ? ` · ${VENDOR_STATUS_LABEL[d.vendorStatus] ?? d.vendorStatus}` : ''}
          </div>
          <div className="ledger-line">
            {marginText(d.slaMarginMin, d.slaMinutes)} · {d.minutesSaved} min saved · {languageRoute(d.languages)}
          </div>
        </>
      ) : (
        <div className="ledger-line muted">No ticket on this shift.</div>
      )}
      <div className="ledger-load" title={incident.spoilRisk}>
        <span className="mono">{formatUsd(incident.loadValueUsd)}</span>
        <span>{cargo}</span>
        {d && (
          <span className={d.valueAtRiskUsd ? 'ledger-risk' : 'ledger-safe'}>
            {d.risk === 'detention' ? 'detention risk only' : d.valueAtRiskUsd ? 'spoil risk' : 'protected'}
          </span>
        )}
      </div>
    </li>
  );
}

/** The rollup itself: headline value, shift figures, one row per unit, then how it was all computed. */
export function ShiftBriefView({ summary }: { summary: ShiftSummary }) {
  const t = summary.totals;
  return (
    <>
      <section className="ledger-hero" aria-label="Load value protected">
        <span className="ledger-hero-label">Cargo / cold-chain load value protected</span>
        <span className="mono ledger-hero-value">{formatUsd(t.loadValueProtectedUsd)}</span>
        <span className="ledger-hero-note">
          {t.loadValueAtRiskUsd ? `${formatUsd(t.loadValueAtRiskUsd)} still at risk` : 'None at risk'} · detention avoided{' '}
          {formatUsd(t.detentionAvoidedUsd)} · modeled
        </span>
      </section>
      <dl className="ledger-figures">
        <div>
          <dt>SLA minutes saved</dt>
          <dd className="mono">{t.slaMinutesSaved}</dd>
          <dd className="ledger-note">vs manual dispatch</dd>
        </div>
        <div>
          <dt>Dispatches resolved</dt>
          <dd className="mono">{t.dispatches}</dd>
          <dd className="ledger-note">vendor assigned</dd>
        </div>
        <div>
          <dt>EN↔ES handoffs</dt>
          <dd className="mono">{t.bilingualHandoffs}</dd>
          <dd className="ledger-note">no interpreter hold</dd>
        </div>
      </dl>
      {t.unverifiedEscalations > 0 && (
        <p className="ledger-alert">
          Supervisor requests from callers without a verified PIN: {t.unverifiedEscalations}
        </p>
      )}
      <ul className="ledger" aria-label="Incidents">
        {summary.incidents.map((incident) => (
          <IncidentRow key={incident.unitId} incident={incident} />
        ))}
      </ul>
      <details className="ledger-method">
        <summary>How the figures are computed</summary>
        <ul>
          {summary.assumptions.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </details>
    </>
  );
}

/** Other calls land in the ledger without telling this console, so an open drawer asks again. */
const REFRESH_MS = 5000;

export function ShiftBriefDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [result, setResult] = useState<ShiftResult | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    const next = await fetchShiftSummary();
    // A slower, older reply must not repaint a newer one.
    if (request === latest.current) setResult(next);
    return next;
  }, []);

  useEffect(() => {
    if (!open) return;
    setSaved(null);
    closeRef.current?.focus();
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [open, load]);

  const exportBrief = async () => {
    // Read again on click, so the file holds what is booked now and matches the drawer.
    const next = await load();
    if (next.ok) setSaved(saveShiftBrief(next.summary));
  };

  return (
    <>
      <div className={`scrim${open ? ' open' : ''}`} onClick={onClose} aria-hidden="true" />
      <aside className={`drawer brief${open ? ' open' : ''}`} inert={!open} aria-label="Shift operations and ROI brief">
        <header className="drawer-head">
          <div>
            <div className="drawer-kicker">I-80 Nebraska · last {result?.ok ? result.summary.window.hours : 12} hours</div>
            <h2>Shift operations &amp; ROI brief</h2>
          </div>
          <button type="button" className="icon-btn" ref={closeRef} onClick={onClose} aria-label="Close shift brief (Esc)">
            <X size={16} />
          </button>
        </header>
        <div className="brief-body">
          {result?.ok ? (
            <ShiftBriefView summary={result.summary} />
          ) : (
            <p className="empty" role="status">
              {result ? result.message : 'Reading the shift ledger…'}
            </p>
          )}
        </div>
        <footer className="brief-foot">
          <button
            type="button"
            className="dbtn dbtn-ink audit-btn"
            onClick={() => void exportBrief()}
            disabled={!result?.ok}
          >
            <Download size={14} /> Export Shift Brief (.md)
          </button>
          <p className={`audit-note${saved ? ' ok' : ''}`} role="status">
            {saved && <Check size={13} strokeWidth={2.6} />}
            {saved ? `Saved ${saved} · numbers and keys redacted` : 'Morning handoff in Markdown, with numbers and keys redacted.'}
          </p>
        </footer>
      </aside>
    </>
  );
}
