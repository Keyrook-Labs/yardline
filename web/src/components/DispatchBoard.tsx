import type { ReactNode } from 'react';
import { MessageSquareText, PhoneForwarded } from 'lucide-react';
import type { DispatchTicket, HandoffPacket, SmsRecord, StateSnapshot, TicketRevision, ToolCall } from '../types';
import { fmtClock, isOkStatus } from '../format';
import { coldChainImpact, type ColdChainImpact } from '../lib/impact';
import { ImpactStrip } from './ImpactStrip';

/** Splits "field: old -> new" style change strings into diff parts. */
export function parseChange(change: string): { field: string | null; from: string | null; to: string } {
  const colon = change.indexOf(':');
  const field = colon > 0 && colon < 28 ? change.slice(0, colon).trim() : null;
  const rest = field ? change.slice(colon + 1).trim() : change.trim();
  const m = rest.split(/\s*(?:->|→|=>)\s*/);
  if (m.length === 2) return { field, from: m[0], to: m[1] };
  return { field, from: null, to: rest };
}

/** "reefer_and_tire" -> "Reefer + tire"; "CRITICAL" -> "Critical". */
export function sentence(value: string | null | undefined): string {
  if (!value) return '—';
  const text = value.split('_and_').map((p) => p.replace(/[_-]+/g, ' ').toLowerCase()).join(' + ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface ChangeChip {
  label: string | null;
  from: string | null;
  to: string;
}

/** Turns a server change string into a compact diff chip. */
export function describeChange(change: string): ChangeChip {
  const d = parseChange(change);
  switch (d.field) {
    case 'milepost':
      return { label: null, from: d.from && `MP ${d.from}`, to: `MP ${d.to}` };
    case 'vendor':
    case 'vendorId':
      return { label: 'Vendor', from: d.from, to: d.to };
    case 'issueType':
      return { label: 'Fault', from: d.from && sentence(d.from), to: sentence(d.to) };
    case 'priority':
      return { label: 'Priority', from: d.from && sentence(d.from), to: sentence(d.to) };
    case 'direction':
      return { label: 'Direction', from: d.from, to: d.to };
    case 'reeferTemp':
      return { label: 'Reefer', from: d.from, to: d.to };
    default:
      return { label: d.field ? sentence(d.field) : null, from: d.from, to: d.to };
  }
}

/** ETA before and after the latest booking, read from the audited dispatch tool results. */
export function etaChange(calls: Pick<ToolCall, 'name' | 'result'>[]): { from: number; to: number } | null {
  const etas = calls
    .filter((c) => c.name === 'create_or_update_dispatch' && typeof c.result?.etaMin === 'number')
    .map((c) => c.result.etaMin as number);
  if (etas.length < 2) return null;
  const to = etas[etas.length - 1];
  const from = etas[etas.length - 2];
  return from === to ? null : { from, to };
}

const DISPATCHED = /dispatch|confirm|en.?route|assigned|booked/i;

/** `diff`, when given, takes the place of the facts it already states. */
function WorkOrder({ ticket, diff, impact }: { ticket: DispatchTicket; diff?: ReactNode; impact: ColdChainImpact | null }) {
  const dispatched = DISPATCHED.test(ticket.status);
  const critical = ticket.priority.toUpperCase() === 'CRITICAL';
  return (
    <section className="card wo">
      <div className="wo-head">
        <span className="wo-title">Work order</span>
        <span className="mono wo-id">
          {ticket.ticketId} · Rev {ticket.rev}
        </span>
        <span className={`status${dispatched ? ' ok' : ' live'}`}>{sentence(ticket.status)}</span>
      </div>
      <div className="wo-vendor">
        <div className="wo-vendor-copy">
          <span className="label">Booked vendor</span>
          <span className="wo-vendor-name">{ticket.vendorName}</span>
        </div>
        <div className="wo-eta">
          <span className="wo-eta-num">{ticket.etaMin}</span>
          <span className="wo-eta-unit">min ETA</span>
        </div>
      </div>
      {impact && <ImpactStrip impact={impact} />}
      {diff ?? (
      <dl className="facts">
        <div>
          <dt>Location</dt>
          <dd className="mono">
            I-80 · MP {ticket.milepost} {ticket.direction}
          </dd>
        </div>
        <div>
          <dt>Fault</dt>
          <dd>
            {sentence(ticket.issueType)}
            {ticket.reeferTempF !== null && ` · ${ticket.reeferTempF > 0 ? '+' : ''}${ticket.reeferTempF}°F`}
          </dd>
        </div>
        <div>
          <dt>Priority</dt>
          <dd className={critical ? 'critical' : undefined}>{sentence(ticket.priority)}</dd>
        </div>
      </dl>
      )}
    </section>
  );
}

function Chips({ revision, eta }: { revision: TicketRevision; eta: { from: number; to: number } | null }) {
  const chips = revision.changes.map(describeChange);
  if (eta) chips.push({ label: 'ETA', from: `${eta.from}`, to: `${eta.to} min` });
  return (
    <div className="chips" aria-label={`What changed in Rev ${revision.rev}`}>
      {chips.map((c, i) => (
        <span key={i} className="chip">
          {c.label && <span className="chip-label">{c.label}</span>}
          {c.from !== null && <span className="chip-from">{c.from}</span>}
          {c.from !== null && <span className="chip-arrow">→</span>}
          <span className="chip-to">{c.to}</span>
        </span>
      ))}
    </div>
  );
}

/** Inside the work order the diff leaves out what the impact strip right above it already states. */
function FoldedDiff({
  revision,
  eta,
  impact,
}: {
  revision: TicketRevision;
  eta: { from: number; to: number } | null;
  impact: ColdChainImpact | null;
}) {
  if (!impact) return <Chips revision={revision} eta={eta} />;
  // Over the limit the strip quotes the temperatures; under it, the ETAs.
  return impact.overLimit ? (
    <Chips revision={{ ...revision, changes: revision.changes.filter((c) => !c.startsWith('reeferTemp:')) }} eta={eta} />
  ) : (
    <Chips revision={revision} eta={null} />
  );
}

function Changes({ revision, eta }: { revision: TicketRevision; eta: { from: number; to: number } | null }) {
  if (!revision.changes.length) return null;
  return (
    <section className="changes">
      <h3>
        What changed in Rev {revision.rev}
        <span className="mono muted">{fmtClock(revision.createdAt)}</span>
      </h3>
      <Chips revision={revision} eta={eta} />
    </section>
  );
}

function SmsPreview({ sms, total }: { sms: SmsRecord; total: number }) {
  const ok = isOkStatus(sms.status) || /queued|accepted|simulated/i.test(sms.status);
  return (
    <section className="sms">
      <h3>
        <MessageSquareText size={14} /> Text to driver
        <span className="muted">{total > 1 ? `${total} sent` : 'Sent'}</span>
      </h3>
      <div className="phone">
        <div className="bubble">{sms.body}</div>
        <div className="bubble-meta">
          <span className={ok ? 'ok' : undefined}>{sentence(sms.status)}</span>
          <span className="mono">
            {sms.ticketId} · Rev {sms.rev} · {fmtClock(sms.createdAt)}
          </span>
        </div>
      </div>
    </section>
  );
}

/** Mirrors the briefing /twiml/handoff plays on the supervisor's leg before the bridge. */
export const BRIEFING_LEAD = 'Yardline handoff briefing.';

function Handoff({ packet, briefing }: { packet: HandoffPacket; briefing: boolean }) {
  return (
    <section className="handoff" role="alert">
      <div className="handoff-head">
        <span className="handoff-icon">
          <PhoneForwarded size={15} />
        </span>
        <div className="handoff-copy">
          <span className="handoff-title">Supervisor Whisper Brief</span>
          <span className="handoff-sub">Heard by the supervisor only</span>
        </div>
        <span className="sev">{sentence(packet.severity)}</span>
      </div>
      {packet.summary && (
        <blockquote className="handoff-summary">
          {BRIEFING_LEAD} {packet.summary}
        </blockquote>
      )}
      <div className="handoff-foot">
        <ol className="handoff-steps">
          <li className={briefing ? 'now' : 'done'}>
            <span>Whisper brief</span>
          </li>
          <li className={briefing ? undefined : 'now'}>
            <span>Warm transfer</span>
          </li>
        </ol>
        <span className="mono handoff-frame">end · handoffData</span>
      </div>
    </section>
  );
}

export function DispatchBoard({
  snapshot,
  handoff,
  toolCalls,
  briefing = false,
}: {
  snapshot: StateSnapshot | null;
  handoff: HandoffPacket | null;
  toolCalls: ToolCall[];
  /** The caller is still hearing the transfer notice. */
  briefing?: boolean;
}) {
  const ticket = snapshot?.activeTicket ?? null;
  const sms = snapshot?.smsLog ?? [];
  const latestSms = sms.length ? sms[sms.length - 1] : null;
  const revisions = [...(snapshot?.revisions ?? [])].sort((a, b) => b.rev - a.rev);
  const latest = revisions.find((r) => r.rev > 1 && r.changes.length) ?? null;
  const eta = latest && latest.rev === ticket?.rev ? etaChange(toolCalls) : null;
  const impact = coldChainImpact(snapshot);
  // Beside the supervisor brief space is tight, so the latest diff moves into the work order.
  const folded = Boolean(handoff && latest);
  const work = ticket ? (
    <WorkOrder
      ticket={ticket}
      impact={impact}
      diff={folded && latest ? <FoldedDiff revision={latest} eta={eta} impact={impact} /> : undefined}
    />
  ) : (
    <section className="empty-card">
      <span className="empty-title">No work order yet</span>
      <p>Yardline opens one as soon as the driver is verified and reports a fault. Run the cues below to play the demo call.</p>
    </section>
  );
  return (
    <div className={`board${handoff ? ' pinned' : ''}${impact ? ' has-impact' : ''}`}>
      {handoff ? (
        // The brief and the work order fill the first screen; the SMS card starts below the fold.
        <div className="board-lead">
          <Handoff packet={handoff} briefing={briefing} />
          {work}
        </div>
      ) : (
        work
      )}
      {ticket && latest && !folded && <Changes revision={latest} eta={eta} />}
      {latestSms && <SmsPreview sms={latestSms} total={sms.length} />}
    </div>
  );
}
