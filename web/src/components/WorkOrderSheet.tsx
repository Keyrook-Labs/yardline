import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Printer, X } from 'lucide-react';
import { fmtClock } from '../format';
import { percentilePair, VOICE_METRICS } from '../lib/telemetry';
import {
  acceptanceText,
  dispatchBrief,
  formatReading,
  shortDateTime,
  shortTime,
  slaStatusText,
  type WorkOrderModel,
} from '../lib/workOrder';
import { mpLabel } from '../mapScene';
import { ImpactStrip } from './ImpactStrip';

/** Writes to the clipboard, with a fallback for pages served over plain HTTP. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }
}

function Box({ label, children, span }: { label: string; children: React.ReactNode; span?: 2 }) {
  return (
    <div className={`box${span ? ' box-wide' : ''}`}>
      <span className="box-label">{label}</span>
      <span className="box-value">{children}</span>
    </div>
  );
}

/** What has really happened with the vendor, in the sheet's fine print. */
function contactNote({ acceptance, vendorPhoneRegistered }: WorkOrderModel): string {
  if (acceptance?.via === 'console') return 'The vendor reply was simulated in the console.';
  if (acceptance?.via === 'sms') return 'The vendor answered by text message.';
  return vendorPhoneRegistered ? 'The offer went to the demo vendor phone.' : 'No vendor has been contacted.';
}

/** The paper form itself. Also what `@media print` puts on one A4 page. */
export function WorkOrderPaper({ order }: { order: WorkOrderModel }) {
  const reefer = order.readings.length
    ? order.readings.map(formatReading).join(' → ')
    : order.telematicsF !== null
      ? `${formatReading(order.telematicsF)} (telematics)`
      : 'No reefer';
  return (
    <article className={`paper${order.impact ? ' has-impact' : ''}`}>
      <header className="paper-head">
        <div>
          <span className="paper-brand">Yardline fleet dispatch</span>
          <h2 id="sheet-title">Fleet Breakdown Dispatch Work Order</h2>
        </div>
        <div className="paper-id">
          <span className="box-label">Incident ID</span>
          <span className="mono paper-number">{order.incidentId}</span>
          <span className="mono paper-rev">
            Rev {order.rev} · opened {shortDateTime(order.openedAt)}
          </span>
        </div>
      </header>

      <div className="boxes">
        <Box label="Driver">{order.driver}</Box>
        <Box label="Unit">
          {order.unit}
          {order.vehicle && <span className="box-note">{order.vehicle}</span>}
        </Box>
        <div className="stamp-cell">
          {order.pin.verified && (
            <div className="stamp">
              <span className="stamp-word">PIN verified</span>
              <span className="mono">
                {order.pin.method === 'keypad' ? 'Keypad' : 'Voice'}
                {order.pin.at !== null && ` · ${fmtClock(order.pin.at)}`}
              </span>
            </div>
          )}
        </div>
        <Box label="Location" span={2}>
          {order.corridor} {mpLabel(order.milepost, order.direction)}
          {order.place && <span className="box-note">near {order.place}</span>}
        </Box>
        <Box label={order.mileposts.length > 1 ? 'Milepost revision' : 'Milepost'}>
          <span className="mono">{order.mileposts.map((mp) => `MP ${mp}`).join(' → ')}</span>
        </Box>
        <Box label="Fault">{order.fault}</Box>
        <Box label="Reefer">
          <span className={order.overLimit ? 'over' : undefined}>{reefer}</span>
        </Box>
        <Box label="Priority">{order.priority}</Box>
      </div>
      {order.cargo && (
        <p className="paper-cargo">
          <span className="box-label">Cargo</span> {order.cargo}
        </p>
      )}

      <section className="paper-vendor" aria-label="Vendor and purchase order">
        <div className="paper-vendor-main">
          <span className="box-label">Assigned vendor</span>
          <span className="paper-vendor-name">{order.vendor.name}</span>
          <span className="mono paper-vendor-meta">
            {[order.vendor.phone, order.vendor.milepost !== null && `yard at MP ${order.vendor.milepost}`]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
        <div className="paper-figure">
          <span className="box-label">ETA</span>
          <span className="paper-figure-value">{order.vendor.etaMin} min</span>
        </div>
        <div className="paper-figure">
          <span className="box-label">PO authorization</span>
          <span className="mono paper-po">{order.vendor.po ?? '—'}</span>
        </div>
        {(order.acceptance || order.secondaryServices.length > 0) && (
          <p className="paper-released">
            {order.acceptance && <strong>{acceptanceText(order.acceptance)}. </strong>}
            {order.secondaryServices.length > 0 &&
              `Second unit needed for the ${order.secondaryServices.join(' and ')}, not booked.`}
          </p>
        )}
        {order.released.length > 0 && (
          <p className="paper-released">
            Released: {order.released.map((r) => `${r.name}${r.po ? ` (${r.po})` : ''}`).join(', ')}
          </p>
        )}
      </section>

      <section className="paper-sla" aria-label="SLA status">
        <div>
          <span className="box-label">{order.sla.minutes}-minute SLA</span>
          <span className="mono">due {shortTime(order.sla.dueAt)}</span>
        </div>
        <div>
          <span className="box-label">Vendor arrival</span>
          <span className="mono">est. {shortTime(order.sla.arrivalAt)}</span>
        </div>
        <span className={`paper-sla-status sla-${order.sla.status}`}>{slaStatusText(order.sla)}</span>
      </section>

      {order.impact && <ImpactStrip impact={order.impact} />}

      <section className="paper-log" aria-label="Revision log">
        <h3>Revision log</h3>
        <table>
          <tbody>
            {order.log.map((entry) => (
              <tr key={entry.rev}>
                <th scope="row" className="mono">
                  Rev {entry.rev}
                </th>
                <td className="mono">{entry.time}</td>
                <td>{entry.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="paper-summary" aria-label="Bilingual call summary">
        <div lang="en">
          <h3>Call summary</h3>
          <p>{order.summary.en}</p>
        </div>
        <div lang="es">
          <h3>Resumen de la llamada</h3>
          <p>{order.summary.es}</p>
        </div>
      </section>

      <section className="paper-notes">
        <h3>Field notes</h3>
        <div className="paper-ruled" />
      </section>

      <footer className="paper-footer">
        <div className="paper-sign">
          <div>
            <span className="paper-line" />
            <span className="box-label">Dispatcher</span>
          </div>
          <div>
            <span className="paper-line">{order.supervisor ? `Briefed · ${order.supervisor.severity}` : ''}</span>
            <span className="box-label">Supervisor</span>
          </div>
          <div>
            <span className="paper-line">$</span>
            <span className="box-label">Not to exceed</span>
          </div>
        </div>
        <p className="paper-voice-latency" aria-label="Voice latency percentiles">
          <strong>Voice p50 / p95 (ms)</strong>
          {VOICE_METRICS.map(({ key, label }) => (
            <span key={key}>{label} {percentilePair(order.voiceLatency?.[key])}</span>
          ))}
        </p>
        <p className="paper-fine">Demo fleet data. {contactNote(order)}</p>
      </footer>
    </article>
  );
}

export function WorkOrderSheet({ order, onClose }: { order: WorkOrderModel; onClose: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const printRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    printRef.current?.focus();
    return () => opener?.focus();
  }, []);

  useEffect(() => {
    if (copied === null) return;
    const id = setTimeout(() => setCopied(null), 2600);
    return () => clearTimeout(id);
  }, [copied]);

  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      <div className="sheet-scrim" onClick={onClose} aria-hidden="true" />
      <WorkOrderPaper order={order} />
      <div className="sheet-actions">
        <button type="button" className="sheet-btn primary" ref={printRef} onClick={() => window.print()}>
          <Printer size={15} /> Print work order
        </button>
        <button type="button" className="sheet-btn" onClick={() => void copyText(dispatchBrief(order)).then(setCopied)}>
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied === null ? 'Copy brief' : copied ? 'Brief copied' : 'Copy failed'}
        </button>
        <button type="button" className="sheet-btn" onClick={onClose}>
          <X size={15} /> Close
        </button>
        <p className="sheet-hint">Paste the brief into Slack or a text to hand off this dispatch.</p>
      </div>
    </div>
  );
}
