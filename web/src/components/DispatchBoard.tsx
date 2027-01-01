import type { ReactNode } from 'react';
import {
  AudioLines, Check, CheckCheck, ChevronDown, CircleAlert, Clock3, History, MapPin, MessageSquareText, PhoneForwarded,
  Radio, Send, ShieldAlert, Truck, Wrench, X,
} from 'lucide-react';
import type {
  DispatchTicket, HandoffPacket, HandoffStatus, SmsRecord, StateSnapshot, TicketRevision, ToolCall, Vendor, VendorOffer,
  VendorStatus,
} from '../types';
import { fmtClock, formatReading } from '../format';
import { coldChainImpact, type ColdChainImpact } from '../lib/impact';
import { slaClock } from '../lib/workflow';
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
    case 'secondUnit':
      return { label: 'Second unit', from: d.from && sentence(d.from), to: sentence(d.to) };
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

/** A booking is an offer until the vendor accepts that revision. */
export const ACCEPTANCE: Record<VendorStatus, { line: string; tone: string }> = {
  awaiting_acceptance: { line: 'Dispatched · Awaiting Vendor Acceptance', tone: 'risk' },
  accepted: { line: 'Vendor Accepted · ETA Confirmed', tone: 'ok' },
  declined: { line: 'Vendor Declined', tone: 'live' },
};

/** What became of an earlier revision's offer. */
export function offerHistory(offer: Pick<VendorOffer, 'status' | 'supersededByRev'>): string {
  if (offer.status === 'superseded') return `Superseded / Invalidated (Rev ${offer.supersededByRev} Re-Dispatched)`;
  return offer.status === 'declined' ? 'Declined' : 'Closed';
}

export type VendorReplyHandler = (decision: 'accept' | 'decline', etaMin?: number) => unknown;

/** The acceptance state of the current revision, earlier offers, and how the vendor answers. */
export function VendorLoop({
  ticket,
  offers,
  vendors,
  registeredPhone,
  phoneNumber,
  onReply,
}: {
  ticket: DispatchTicket;
  offers: VendorOffer[];
  vendors: Vendor[];
  registeredPhone: boolean;
  phoneNumber: string | null;
  /** Present when this console may answer for the vendor: a simulator call, or the operator. */
  onReply?: VendorReplyHandler;
}) {
  if (!ticket.vendorStatus) return null;
  const state = ACCEPTANCE[ticket.vendorStatus];
  const mine = offers.filter((o) => o.ticketId === ticket.ticketId);
  const current = mine.find((o) => o.rev === ticket.rev);
  const past = mine.filter((o) => o.rev !== ticket.rev).sort((a, b) => b.rev - a.rev);
  const previous = past[0];
  const name = (o: VendorOffer) => vendors.find((v) => v.id === o.vendorId)?.shortName ?? o.vendorName;
  const StatusIcon = ticket.vendorStatus === 'accepted' ? CheckCheck : ticket.vendorStatus === 'declined' ? X : Clock3;
  // A vendor's own estimate usually differs a little from the quote.
  const eta = current ? current.quotedEtaMin + 3 : 0;
  return (
    <div className="loop">
      <p className={`loop-state ${state.tone}`} role="status">
        <StatusIcon size={15} aria-hidden="true" />
        {state.line}
        {current?.repliedAt && (
          <span
            className="loop-when mono"
            title={current.repliedVia === 'console' ? 'Simulated reply from the console' : 'Reply received by text message'}
          >
            {fmtClock(current.repliedAt).slice(0, 5)} {current.repliedVia === 'console' ? 'sim' : 'SMS'}
          </span>
        )}
      </p>
      {ticket.vendorStatus === 'awaiting_acceptance' && current && (
        <>
          {onReply && (
            <div className="loop-actions">
              <button type="button" className="loop-btn accept" onClick={() => void onReply('accept', eta)}>
                <Check size={13} strokeWidth={2.8} /> Vendor texts “ACCEPT {eta}”
              </button>
              <button type="button" className="loop-btn" onClick={() => void onReply('decline')}>
                <X size={13} strokeWidth={2.8} /> “DECLINE”
              </button>
            </div>
          )}
          {(registeredPhone || current.replyCode) && (
            <p className="loop-hint">
              <MessageSquareText size={13} aria-hidden="true" />
              {registeredPhone ? (
                'Offer texted to the registered vendor phone.'
              ) : <span>Text <span className="mono">ACCEPT {current.replyCode}</span> to {phoneNumber ?? 'Yardline'}</span>}
            </p>
          )}
        </>
      )}
      {previous && (
        <details className="loop-history">
          <summary>
            <History size={13} aria-hidden="true" />
            <span>Previous offers</span><span className="mono">{past.length}</span>
            <span className="loop-history-status mono">
              Rev {previous.rev} {previous.status === 'superseded' ? 'voided' : offerHistory(previous).toLowerCase()}
            </span>
            <ChevronDown className="detail-chevron" size={13} aria-hidden="true" />
          </summary>
          {past.map((o) => (
            <p key={o.rev} className={`loop-past ${o.status}${o.vendorId === ticket.vendorId ? ' same' : ''}`}>
              <span className="mono">Rev {o.rev}</span> <span className="loop-past-name">{name(o)}</span> · {offerHistory(o)}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}

function EtaTrack({ ticket }: { ticket: DispatchTicket }) {
  const { openedAt, slaMinutes, vendorStatus } = ticket;
  if (slaMinutes === null || openedAt === null || vendorStatus === 'declined') return null;
  const { dueAt, arrivalAt } = slaClock(ticket, openedAt * 1000, slaMinutes);
  if (dueAt === null || arrivalAt === null) return null;
  const late = arrivalAt > dueAt;
  const scale = Math.max(dueAt, arrivalAt) - openedAt;
  if (scale <= 0) return null;
  const position = (seconds: number) => 3 + 114 * Math.max(0, (seconds - openedAt) / scale);
  const deadline = position(dueAt);
  const arrival = position(arrivalAt);
  const quoted = vendorStatus === 'awaiting_acceptance';
  const label = `${quoted ? 'Quoted' : 'Expected'} arrival ${late ? 'after' : 'within'} the ${slaMinutes}-minute SLA`;
  return (
    <div className={`eta-track${late ? ' late' : ''}${quoted ? ' quoted' : ''}`} title={label}>
      <svg viewBox="0 0 120 12" preserveAspectRatio="none" role="img" aria-label={label}>
        <path d="M3 6H117" className="eta-track-base" />
        <path d={`M3 6H${arrival}`} className="eta-track-fill" />
        <path d={`M${deadline} 1V11`} className="eta-track-deadline" />
        <path d={`M${arrival} 3V9`} className="eta-track-arrival" />
      </svg>
      <span className="mono">{slaMinutes} min SLA</span>
    </div>
  );
}

/** `diff`, when given, takes the place of the facts it already states. */
function WorkOrder({
  ticket,
  diff,
  impact,
  loop,
}: {
  ticket: DispatchTicket;
  diff?: ReactNode;
  impact: ColdChainImpact | null;
  loop?: ReactNode;
}) {
  const acceptance = ticket.vendorStatus ? ACCEPTANCE[ticket.vendorStatus] : null;
  const tone = DISPATCHED.test(ticket.status) ? 'ok' : 'live';
  const offered = acceptance !== null && ticket.vendorStatus !== 'accepted';
  const critical = ticket.priority.toUpperCase() === 'CRITICAL';
  return (
    <section className="card wo">
      <div className="wo-head">
        <span className="wo-title">Work order</span>
        <span className="mono wo-id">
          {ticket.ticketId} · Rev {ticket.rev}
        </span>
        {!acceptance && <span className={`status ${tone}`}>{sentence(ticket.status)}</span>}
      </div>
      <div className="wo-vendor">
        <span className="wo-vendor-icon"><Wrench size={17} aria-hidden="true" /></span>
        <div className="wo-vendor-copy">
          <span className="label">{offered ? 'Offered to' : 'Booked vendor'}</span>
          <span className="wo-vendor-name">{ticket.vendorName}</span>
        </div>
        <div className="wo-eta">
          <span className="wo-eta-num">{ticket.etaMin}</span>
          <span className="wo-eta-unit">
            {ticket.vendorStatus === 'accepted' ? 'min confirmed' : offered ? 'min quoted' : 'min ETA'}
          </span>
        </div>
        <EtaTrack ticket={ticket} />
      </div>
      {loop}
      {ticket.secondaryServices.length > 0 && (
        <p className="wo-second">
          <Truck size={15} aria-hidden="true" />
          <span>Second unit needed for the {ticket.secondaryServices.join(' and ')}. <strong>Not booked yet.</strong></span>
        </p>
      )}
      {impact && <ImpactStrip impact={impact} compact />}
      {diff ?? (
        <dl className="facts">
          <div>
            <dt><MapPin size={12} aria-hidden="true" /> Location</dt>
            <dd className="mono">I-80 · MP {ticket.milepost} {ticket.direction}</dd>
          </div>
          <div>
            <dt><Wrench size={12} aria-hidden="true" /> Fault</dt>
            <dd>
              {sentence(ticket.issueType)}
              {ticket.reeferTempF !== null && ` · ${formatReading(ticket.reeferTempF)}`}
            </dd>
          </div>
          <div>
            <dt><ShieldAlert size={12} aria-hidden="true" /> Priority</dt>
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

/** `sent` means Twilio took it; `delivered` means the carrier said it arrived. */
export const SMS_LABEL: Record<string, string> = {
  sending: 'Sending SMS',
  sent: 'SMS Sent',
  delivered: 'SMS Delivered',
  sms_failed: 'SMS Failed',
  simulated_sms: 'Simulated SMS',
};

function SmsPreview({ sms, total }: { sms: SmsRecord; total: number }) {
  const tone = sms.status === 'sms_failed' ? 'failed' : sms.status === 'sending' ? 'pending' : sms.status === 'simulated_sms' ? 'preview' : 'ok';
  const Icon = sms.status === 'delivered' ? CheckCheck : tone === 'failed' ? CircleAlert : tone === 'pending' ? Clock3 : tone === 'preview' ? MessageSquareText : Send;
  return (
    <details className="sms">
      <summary>
        <MessageSquareText size={15} aria-hidden="true" />
        <span>Text to driver</span>
        <span className="sms-count mono" aria-label={`${total} ${total === 1 ? 'text' : 'texts'}`}>{total}</span>
        <span className={`sms-status ${tone}`}>
          <Icon size={13} aria-hidden="true" />
          <span className={tone}>{SMS_LABEL[sms.status] ?? sentence(sms.status)}</span>
        </span>
        <ChevronDown className="detail-chevron" size={14} aria-hidden="true" />
      </summary>
      <div className="phone">
        <div className="bubble">{sms.body}</div>
        <div className="bubble-meta">
          <span className="mono">
            {sms.ticketId} · Rev {sms.rev} · {fmtClock(sms.createdAt)}
          </span>
        </div>
      </div>
    </details>
  );
}

/** Mirrors the briefing /twiml/handoff plays on the supervisor's leg before the bridge. */
export const BRIEFING_LEAD = 'Yardline handoff briefing.';

/** "Connected" and "Answered" appear only once Twilio reports the supervisor's phone picked up. */
export const TRANSFER_LABEL: Record<HandoffStatus, string> = {
  announcing: 'Speaking safety notice…',
  bridging: 'Bridging to Supervisor…',
  answered: 'Warm Transfer · Connected',
  completed: 'Supervisor Answered · Call completed',
  unavailable: 'Transfer Unavailable · Fallback Spoken',
  no_number: 'No supervisor number · Brief read to caller',
  simulated: 'Simulator · No supervisor dialed',
  follow_up: 'Supervisor follow-up needed',
};

export function transferLabel(status: HandoffStatus, severity: string): string {
  return status === 'announcing' && severity.toUpperCase() !== 'EMERGENCY' ? 'Telling the driver…' : TRANSFER_LABEL[status];
}

function Handoff({ packet, briefing, status }: { packet: HandoffPacket; briefing: boolean; status: HandoffStatus | null }) {
  const connected = status === 'answered' || status === 'completed';
  const failed = status === 'unavailable';
  const audience = status === 'no_number' ? 'Caller' : status === 'simulated' ? 'Simulator' : 'Supervisor only';
  return (
    <section className="handoff" role="alert">
      <div className="handoff-head">
        <span className="handoff-icon">
          <PhoneForwarded size={15} />
        </span>
        <div className="handoff-copy">
          <span className="handoff-title">Supervisor Whisper Brief</span>
          {packet.reason && <span className="handoff-sub">{packet.reason}</span>}
        </div>
        <span className="sev">{sentence(packet.severity)}</span>
      </div>
      <div className="handoff-foot">
        <ol className="handoff-steps">
          <li className={briefing ? 'now' : 'done'}>
            <span>Whisper brief</span>
          </li>
          <li className={briefing ? undefined : connected ? 'done' : failed ? 'failed' : 'now'}>
            <span>Warm transfer</span>
          </li>
        </ol>
      </div>
      {status && (
        <p className={`handoff-state${connected ? ' ok' : failed ? ' failed' : ''}`} role="status">
          {transferLabel(status, packet.severity)}
        </p>
      )}
      {packet.summary && (
        <details className="handoff-detail">
          <summary>
            <AudioLines size={13} aria-hidden="true" />
            Brief transcript
            <span className="handoff-audience">{audience}</span>
            <ChevronDown className="detail-chevron" size={13} aria-hidden="true" />
          </summary>
          <blockquote className="handoff-summary">{BRIEFING_LEAD} {packet.summary}</blockquote>
        </details>
      )}
    </section>
  );
}

function DispatchStandby({ title, number }: { title: string; number: string | null }) {
  return (
    <section className="empty-card">
      <div className="standby-signal" aria-hidden="true">
        <span><Radio size={17} /></span>
        <span className="standby-track" />
        <span><Truck size={24} /></span>
        <span className="standby-track" />
        <span><Wrench size={17} /></span>
      </div>
      <span className="empty-title">{title}</span>
      {number && <span className="mono empty-number">{number}</span>}
      <dl className="standby-brief" aria-label="Monitored corridor readiness">
        <div><dt>Corridor</dt><dd>I-80 MP 120–170 · Reefer −18 °C</dd></div>
        <div><dt>Vendors</dt><dd>Miller Wrecker · Prairie Rapid · Apex</dd></div>
        <div><dt>Voice relay</dt><dd>EN / ES barge-in · DTMF PIN 4812</dd></div>
      </dl>
    </section>
  );
}

export function DispatchBoard({
  snapshot,
  handoff,
  toolCalls,
  briefing = false,
  onReply,
  phoneNumber = null,
  watching = false,
}: {
  snapshot: StateSnapshot | null;
  handoff: HandoffPacket | null;
  toolCalls: ToolCall[];
  /** The caller is still hearing the transfer notice. */
  briefing?: boolean;
  /** Answers for the vendor, where this console may. */
  onReply?: VendorReplyHandler;
  phoneNumber?: string | null;
  watching?: boolean;
}) {
  const ticket = snapshot?.activeTicket ?? null;
  const sms = snapshot?.smsLog ?? [];
  const latestSms = sms.length ? sms[sms.length - 1] : null;
  const revisions = [...(snapshot?.revisions ?? [])].sort((a, b) => b.rev - a.rev);
  const latest = revisions.find((r) => r.rev > 1 && r.changes.length) ?? null;
  // What the driver was last told: the earlier vendor's confirmed time, where there is one.
  const confirmed = snapshot?.vendorOffers.find(
    (o) => o.ticketId === ticket?.ticketId && o.rev === (latest?.rev ?? 0) - 1 && o.etaMin !== null,
  );
  const booked = latest && latest.rev === ticket?.rev ? etaChange(toolCalls) : null;
  const eta = booked && confirmed?.etaMin ? { ...booked, from: confirmed.etaMin } : booked;
  const impact = coldChainImpact(snapshot);
  // Beside the supervisor brief space is tight, so the latest diff moves into the work order.
  const folded = Boolean(handoff && latest);
  const work = ticket ? (
    <WorkOrder
      ticket={ticket}
      impact={impact}
      diff={folded && latest ? <FoldedDiff revision={latest} eta={eta} impact={impact} /> : undefined}
      loop={
        <VendorLoop
          ticket={ticket}
          offers={snapshot?.vendorOffers ?? []}
          vendors={snapshot?.vendors ?? []}
          registeredPhone={snapshot?.vendorPhoneRegistered === true}
          phoneNumber={phoneNumber}
          onReply={onReply}
        />
      }
    />
  ) : (
    <DispatchStandby
      title={!watching ? 'No work order yet' : !snapshot ? 'No phone call yet' : snapshot.active ? 'Phone call on the line' : 'No dispatch on this call'}
      number={watching && !snapshot ? phoneNumber : null}
    />
  );
  return (
    <div className={`board${handoff ? ' pinned' : ''}${impact ? ' has-impact' : ''}`}>
      {handoff ? (
        <div className="board-lead">
          <Handoff packet={handoff} briefing={briefing} status={snapshot?.handoffStatus ?? null} />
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
