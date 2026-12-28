import { MessageSquareText, PhoneForwarded } from 'lucide-react';
import type { DispatchTicket, HandoffPacket, SmsRecord, StateSnapshot, TicketRevision } from '../types';
import { fmtClock, humanize, isOkStatus } from '../format';

/** Splits "field: old -> new" style change strings into diff parts. */
export function parseChange(change: string): { field: string | null; from: string | null; to: string } {
  const colon = change.indexOf(':');
  const field = colon > 0 && colon < 28 ? change.slice(0, colon).trim() : null;
  const rest = field ? change.slice(colon + 1).trim() : change.trim();
  const m = rest.split(/\s*(?:->|→|=>)\s*/);
  if (m.length === 2) return { field, from: m[0], to: m[1] };
  return { field, from: null, to: rest };
}

const DISPATCHED = /dispatch|confirm|en.?route|assigned|booked/i;

function TicketCard({ ticket }: { ticket: DispatchTicket }) {
  const dispatched = DISPATCHED.test(ticket.status);
  const critical = ticket.priority.toUpperCase() === 'CRITICAL';
  return (
    <section className="ticket">
      <div className="ticket-head">
        <span className="mono ticket-id">{ticket.ticketId}</span>
        <span className="mono ticket-rev">REV {ticket.rev}</span>
        <span className={`tag mono ${dispatched ? 'tag-ok' : 'tag-live'}`}>{ticket.status.toUpperCase()}</span>
      </div>
      <dl className="ticket-grid">
        <div>
          <dt>Unit</dt>
          <dd className="mono">{ticket.unitId}</dd>
        </div>
        <div>
          <dt>Location</dt>
          <dd className="mono">
            I-80 MP {ticket.milepost} {ticket.direction}
          </dd>
        </div>
        <div>
          <dt>Issue</dt>
          <dd>{humanize(ticket.issueType)}</dd>
        </div>
        <div>
          <dt>Vendor</dt>
          <dd title={ticket.vendorName}>{ticket.vendorName}</dd>
        </div>
        <div>
          <dt>ETA</dt>
          <dd className="mono">{ticket.etaMin} min</dd>
        </div>
        <div>
          <dt>Priority</dt>
          <dd className={`mono${critical ? ' cold' : ''}`}>{ticket.priority.toUpperCase()}</dd>
        </div>
      </dl>
    </section>
  );
}

function RevisionList({ revisions }: { revisions: TicketRevision[] }) {
  const ordered = [...revisions].sort((a, b) => b.rev - a.rev);
  return (
    <section className="revisions">
      <header className="panel-head">
        <span className="micro">REVISION DIFF</span>
        <span className="mono dim">{revisions.length ? `${revisions.length} REV` : '—'}</span>
      </header>
      {ordered.length === 0 ? (
        <p className="empty">Mid-call amendments are itemized here.</p>
      ) : (
        <ol className="rev-list">
          {ordered.map((r, idx) => (
            <li key={String(r.id)} className={idx === 0 ? 'rev latest' : 'rev'}>
              <div className="rev-head mono">
                <span className="rev-num">REV {r.rev}</span>
                <span className="dim">{fmtClock(r.createdAt)}</span>
              </div>
              <ul className="rev-changes">
                {r.changes.map((c, i) => {
                  const d = parseChange(c);
                  return (
                    <li key={i}>
                      {d.field && <span className="rev-field">{humanize(d.field)}</span>}
                      {d.from !== null && <span className="mono rev-from">{d.from}</span>}
                      {d.from !== null && <span className="rev-arrow">→</span>}
                      <span className={d.from !== null ? 'mono rev-to' : 'rev-text'}>{d.to}</span>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function SmsCard({ sms, total }: { sms: SmsRecord | null; total: number }) {
  return (
    <section className="sms">
      <header className="panel-head">
        <span className="micro">
          <MessageSquareText size={12} /> SMS CARD
        </span>
        <span className="mono dim">{total ? `${total} SENT` : '—'}</span>
      </header>
      {sms ? (
        <div className="sms-card">
          <div className="sms-meta mono">
            <span>YARDLINE DISPATCH</span>
            <span className={isOkStatus(sms.status) || /queued|accepted/i.test(sms.status) ? 'ok-text' : 'dim'}>
              {sms.status.toUpperCase()}
            </span>
          </div>
          <p className="sms-body">{sms.body}</p>
          <div className="sms-foot mono">
            {sms.ticketId} · REV {sms.rev} · {fmtClock(sms.createdAt)}
          </div>
        </div>
      ) : (
        <p className="empty">The driver’s confirmation text appears once a vendor is booked.</p>
      )}
    </section>
  );
}

function HandoffCard({ packet }: { packet: HandoffPacket }) {
  const rows: [string, string | null][] = [
    ['Ticket', packet.ticketId ? `${packet.ticketId}${packet.rev !== null ? ` · REV ${packet.rev}` : ''}` : null],
    ['Unit', packet.unitId],
    ['Driver', packet.driverName],
    ['Location', packet.milepost !== null ? `${packet.corridor ?? 'I-80'} MP ${packet.milepost} ${packet.direction ?? ''}` : null],
    ['Issue', packet.issueType ? humanize(packet.issueType) : null],
    ['Vendor', packet.vendorName ? `${packet.vendorName}${packet.etaMin !== null ? ` · ${packet.etaMin} min` : ''}` : null],
    ['Tools run', String(packet.toolCount)],
  ];
  return (
    <section className="handoff" role="alert">
      <header className="handoff-head">
        <PhoneForwarded size={14} />
        <span>WARM HANDOFF PACKET</span>
        <span className="mono handoff-frame">type: end · handoffData</span>
      </header>
      <div className="handoff-sev mono">
        {packet.severity.toUpperCase()} · {humanize(packet.reason)}
      </div>
      <dl className="handoff-grid">
        {rows
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className={k === 'Ticket' || k === 'Unit' || k === 'Location' ? 'mono' : undefined} title={v ?? undefined}>
                {v}
              </dd>
            </div>
          ))}
      </dl>
      {packet.summary && <p className="handoff-summary">{packet.summary}</p>}
    </section>
  );
}

export function DispatchBoard({ snapshot, handoff }: { snapshot: StateSnapshot | null; handoff: HandoffPacket | null }) {
  const ticket = snapshot?.activeTicket ?? null;
  const sms = snapshot?.smsLog ?? [];
  const latestSms = sms.length ? sms[sms.length - 1] : null;
  return (
    <div className="panel board">
      <header className="panel-head">
        <span className="micro">ACTIVE WORK ORDER</span>
        <span className="mono dim">{snapshot ? `CALL ${snapshot.state.callCount}` : 'OFFLINE'}</span>
      </header>
      <div className="board-body">
        {handoff && <HandoffCard packet={handoff} />}
        {ticket ? (
          <TicketCard ticket={ticket} />
        ) : (
          <section className="ticket ticket-empty">
            <span className="mono ticket-id dim">DSP-————</span>
            <p className="empty">No work order yet. The dispatcher opens one after the driver is verified and reports a fault.</p>
          </section>
        )}
        <div className="board-split">
          <RevisionList revisions={snapshot?.revisions ?? []} />
          <SmsCard sms={latestSms} total={sms.length} />
        </div>
      </div>
    </div>
  );
}
