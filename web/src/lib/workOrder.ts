/**
 * The printable dispatch work order and the Slack/SMS brief, both derived from one snapshot.
 * Every sentence is a fixed template over recorded facts; no model writes any of it.
 */
import { describeChange, sentence } from '../components/DispatchBoard';
import { fmtClock, formatReading } from '../format';
import { mpLabel, placeNear, unitTitle } from '../mapScene';
import type { DispatchTicket, HandoffPacket, StateSnapshot, TicketRevision, VendorStatus, VoiceTelemetry } from '../types';
import { coldChainImpact, type ColdChainImpact } from './impact';
import { REEFER_LIMIT_F, slaClock, type SlaClock } from './workflow';

export { formatReading };

export interface WorkOrderModel {
  incidentId: string;
  rev: number;
  openedAt: number | null;
  unit: string;
  driver: string;
  vehicle: string;
  cargo: string;
  corridor: string;
  milepost: number;
  direction: string;
  place: string | null;
  /** Every milepost the ticket has held, oldest first. */
  mileposts: number[];
  fault: string;
  /** Recorded reefer readings, oldest first. Empty when the ticket carries none. */
  readings: number[];
  /** Latest telematics reading, shown when the ticket carries none. */
  telematicsF: number | null;
  overLimit: boolean;
  priority: string;
  pin: { verified: boolean; method: 'keypad' | 'voice' | null; at: number | null };
  language: 'en-US' | 'es-US';
  vendor: { name: string; phone: string; milepost: number | null; etaMin: number; po: string | null };
  released: { name: string; po: string | null }[];
  /** The vendor's answer on this revision; null on a ticket booked before acceptance was tracked. */
  acceptance: { status: VendorStatus; at: number | null; via: string | null } | null;
  /** Faults that need a second unit, which is not booked. */
  secondaryServices: string[];
  vendorPhoneRegistered: boolean;
  sla: SlaClock;
  /** Set from Rev 2 on. */
  impact: ColdChainImpact | null;
  supervisor: { severity: string; reason: string } | null;
  log: { rev: number; time: string; text: string }[];
  summary: { en: string; es: string };
  voiceLatency: VoiceTelemetry['summary'] | null;
}

/** Drops consecutive repeats. */
function trail<T>(values: (T | null | undefined)[]): T[] {
  const out: T[] = [];
  for (const value of values) {
    if (value !== null && value !== undefined && out[out.length - 1] !== value) out.push(value);
  }
  return out;
}

const FAULTS: Record<string, { en: string; es: string }> = {
  reefer: { en: 'a reefer failure', es: 'una falla del refrigerador' },
  tire: { en: 'a tire failure', es: 'una falla de llanta' },
  tow: { en: 'a tow request', es: 'una solicitud de grúa' },
  mechanical: { en: 'a mechanical fault', es: 'una falla mecánica' },
  battery: { en: 'a battery failure', es: 'una falla de batería' },
};
const ALARM = { en: 'a reefer compressor alarm', es: 'una alarma del compresor del refrigerador' };

const REASONS_ES: Record<string, string> = {
  'Hazmat incident': 'incidente con materiales peligrosos',
  'Reported leak': 'fuga reportada',
  'Reported fire or smoke': 'fuego o humo',
  'Reported injury': 'persona herida',
  'Reported emergency': 'emergencia reportada',
  'Requested a human dispatcher': 'pidió un despachador',
};

const HEADING = { EB: { es: 'este' }, WB: { es: 'oeste' } } as const;

function faultPhrase(parts: string[], lang: 'en' | 'es', alarm: boolean): string {
  const names = parts.map((p) => (p === 'reefer' && alarm ? ALARM[lang] : (FAULTS[p]?.[lang] ?? p)));
  return names.join(lang === 'en' ? ' and ' : ' y ');
}

interface Story {
  driver: string;
  unitId: string;
  first: DispatchTicket;
  latest: DispatchTicket;
  readings: number[];
  released: WorkOrderModel['released'];
  supervisor: WorkOrderModel['supervisor'];
}

/** What the summary may claim about the vendor. */
function vendorSentence(latest: DispatchTicket, lang: 'en' | 'es'): string {
  const { vendorName: name, etaMin: eta, vendorStatus } = latest;
  const en = lang === 'en';
  if (vendorStatus === 'accepted') {
    return en ? `${name} accepted the job, ETA ${eta} min.` : `${name} aceptó el trabajo, llegada estimada en ${eta} min.`;
  }
  if (vendorStatus === 'declined') return en ? `${name} declined the job.` : `${name} rechazó el trabajo.`;
  if (vendorStatus === 'awaiting_acceptance') {
    return en
      ? `${name} is offered the job and has not accepted yet, quoted ETA ${eta} min.`
      : `Se ofreció el trabajo a ${name}, todavía sin confirmar; llegada estimada en ${eta} min.`;
  }
  return en ? `${name} is dispatched, ETA ${eta} min.` : `Se envió a ${name}, llegada estimada en ${eta} min.`;
}

function summarize(story: Story, lang: 'en' | 'es'): string {
  const { driver, unitId, first, latest, readings, released, supervisor } = story;
  const en = lang === 'en';
  const number = unitId.replace(/^UNIT-/i, '');
  const who = `${driver} (${en ? 'Unit' : 'Unidad'} ${number})`;
  const side = (direction: string) => HEADING[direction === 'WB' ? 'WB' : 'EB'].es;
  const where = (t: DispatchTicket) => {
    const town = placeNear(t.milepost);
    return en
      ? `I-80 MP ${t.milepost} ${t.direction}${town ? ` near ${town}` : ''}`
      : `la I-80, milla ${t.milepost} ${side(t.direction)}${town ? `, cerca de ${town}` : ''}`;
  };
  const before = first.issueType.split('_and_');
  const after = latest.issueType.split('_and_');
  const alarm = readings.length > 0;
  const lines = [
    en
      ? `${who} reported ${faultPhrase(before, 'en', alarm)} at ${where(first)}.`
      : `${who} reportó ${faultPhrase(before, 'es', alarm)} en ${where(first)}.`,
  ];
  if (first.issueType !== latest.issueType) {
    const added = after.filter((part) => !before.includes(part));
    const kept = before.every((part) => after.includes(part));
    if (kept) lines.push(en ? `Then added ${faultPhrase(added, 'en', alarm)}.` : `Luego añadió ${faultPhrase(added, 'es', alarm)}.`);
    else lines.push(en ? `The fault changed to ${faultPhrase(after, 'en', alarm)}.` : `La falla cambió a ${faultPhrase(after, 'es', alarm)}.`);
  }
  if (first.milepost !== latest.milepost) {
    lines.push(
      en ? `Location corrected to MP ${latest.milepost} ${latest.direction}.` : `Ubicación corregida a la milla ${latest.milepost} ${side(latest.direction)}.`,
    );
  }
  if (readings.length) {
    const last = readings[readings.length - 1];
    const over = last >= REEFER_LIMIT_F;
    if (readings.length > 1) {
      lines.push(
        en
          ? `Cargo temperature went from ${formatReading(readings[0])} to ${formatReading(last)}${over ? `, over the ${REEFER_LIMIT_F}°F limit` : ''}.`
          : `La temperatura de la carga pasó de ${formatReading(readings[0])} a ${formatReading(last)}${over ? `, sobre el límite de ${REEFER_LIMIT_F}°F` : ''}.`,
      );
    } else {
      lines.push(en ? `Reefer reading ${formatReading(last)}.` : `Lectura del refrigerador: ${formatReading(last)}.`);
    }
  }
  lines.push(vendorSentence(latest, lang));
  if (latest.secondaryServices.length) {
    const needed = faultPhrase(latest.secondaryServices, lang, false);
    lines.push(en ? `A second unit is still needed for ${needed}.` : `Falta otra unidad para ${needed}.`);
  }
  if (released.length) {
    const names = released.map((r) => r.name).join(en ? ' and ' : ' y ');
    lines.push(en ? `${names} released.` : `Se canceló el servicio de ${names}.`);
  }
  if (supervisor) {
    const reasons = supervisor.reason.split('; ');
    lines.push(
      en
        ? `Supervisor briefed: ${reasons.join('; ').toLowerCase()}.`
        : `Supervisor informado: ${reasons.map((r) => REASONS_ES[r] ?? r).join('; ')}.`,
    );
  }
  return lines.join(' ');
}

function revisionLog(revisions: TicketRevision[]): WorkOrderModel['log'] {
  return revisions.map((r) => {
    const time = fmtClock(r.snapshot?.dispatchedAt ?? r.createdAt);
    if (r.rev === 1 || !r.changes.length) {
      const s = r.snapshot;
      const text = s ? `Opened at MP ${s.milepost} ${s.direction} · ${sentence(s.issueType)} · ${s.vendorName}` : 'Opened';
      return { rev: r.rev, time, text };
    }
    const text = r.changes
      .map(describeChange)
      .map((c) => `${c.label ? `${c.label} ` : ''}${c.from !== null ? `${c.from} → ` : ''}${c.to}`)
      .join(' · ');
    return { rev: r.rev, time, text };
  });
}

/** Returns null until a ticket exists. */
export function buildWorkOrder(
  snapshot: StateSnapshot | null,
  handoff: HandoffPacket | null,
  nowMs: number,
): WorkOrderModel | null {
  const ticket = snapshot?.activeTicket;
  if (!snapshot || !ticket) return null;
  const revisions = [...snapshot.revisions].filter((r) => r.ticketId === ticket.ticketId).sort((a, b) => a.rev - b.rev);
  const history = revisions.map((r) => r.snapshot).filter((s): s is DispatchTicket => s !== null);
  if (!history.length) history.push(ticket);
  const unit = snapshot.unit;
  const driver = unit?.driverName ?? snapshot.state.driverName ?? 'Driver';
  const readings = trail(history.map((t) => t.reeferTempF));
  const released = history
    .slice(0, -1)
    .filter((t, i) => t.vendorId !== history[i + 1].vendorId)
    .filter((t) => t.vendorId !== ticket.vendorId)
    .map((t) => ({ name: t.vendorName, po: t.poNumber }));
  const supervisor = handoff ? { severity: sentence(handoff.severity), reason: handoff.reason } : null;
  const booked = snapshot.vendors.find((v) => v.id === ticket.vendorId);
  const offer = snapshot.vendorOffers.find((o) => o.ticketId === ticket.ticketId && o.rev === ticket.rev);
  const story: Story = {
    driver, unitId: ticket.unitId, first: history[0], latest: ticket, readings, released, supervisor,
  };
  const last = readings[readings.length - 1];
  return {
    incidentId: ticket.ticketId,
    rev: ticket.rev,
    openedAt: ticket.openedAt,
    unit: unitTitle(ticket.unitId),
    driver,
    vehicle: unit?.truckModel ?? '',
    cargo: unit?.cargo ?? '',
    corridor: 'I-80',
    milepost: ticket.milepost,
    direction: ticket.direction,
    place: placeNear(ticket.milepost),
    mileposts: trail(history.map((t) => t.milepost)),
    fault: sentence(ticket.issueType),
    readings,
    telematicsF: unit?.reeferTempF ?? null,
    overLimit: last !== undefined && last >= REEFER_LIMIT_F,
    priority: sentence(ticket.priority),
    pin: { verified: snapshot.state.verified, method: snapshot.state.pinMethod, at: snapshot.state.verifiedAt },
    language: snapshot.state.language,
    vendor: {
      name: ticket.vendorName,
      phone: booked?.phone ?? '',
      milepost: booked?.milepost ?? null,
      etaMin: ticket.etaMin,
      po: ticket.poNumber,
    },
    released,
    acceptance: ticket.vendorStatus
      ? { status: ticket.vendorStatus, at: ticket.acceptedAt, via: offer?.repliedVia ?? null }
      : null,
    secondaryServices: ticket.secondaryServices,
    vendorPhoneRegistered: snapshot.vendorPhoneRegistered,
    sla: slaClock(ticket, nowMs, ticket.slaMinutes ?? 60),
    impact: coldChainImpact(snapshot),
    supervisor,
    log: revisionLog(revisions),
    summary: { en: summarize(story, 'en'), es: summarize(story, 'es') },
    voiceLatency: snapshot.voiceTelemetry?.summary ?? null,
  };
}

/** Clock time without seconds, for deadlines and arrivals. */
export function shortTime(epochSeconds: number | null): string {
  return epochSeconds === null ? '--:--' : fmtClock(epochSeconds).slice(0, 5);
}

/** "Jan 2, 14:05": a paper form needs the day as well as the time. */
export function shortDateTime(epochSeconds: number | null): string {
  if (epochSeconds === null) return '--';
  const day = new Date(epochSeconds * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${day}, ${shortTime(epochSeconds)}`;
}

export function slaStatusText(sla: SlaClock): string {
  if (sla.status === 'waiting' || sla.marginMin === null) return 'Clock starts when the ticket opens';
  if (sla.status === 'breached') return `Over the ${sla.minutes}-minute SLA`;
  if (sla.status === 'on-track') return `Within SLA · ${sla.marginMin} min margin`;
  return `At risk · arrival ${Math.max(1, -sla.marginMin)} min past deadline`;
}

/** "Accepted by the vendor at 14:05", or what is still open. */
export function acceptanceText(acceptance: NonNullable<WorkOrderModel['acceptance']>): string {
  if (acceptance.status === 'accepted') return `Accepted by the vendor at ${shortTime(acceptance.at)}`;
  return acceptance.status === 'declined' ? 'Declined by the vendor' : 'Awaiting vendor acceptance';
}

export function locationLine(order: Pick<WorkOrderModel, 'corridor' | 'milepost' | 'direction' | 'place'>): string {
  return `${order.corridor} ${mpLabel(order.milepost, order.direction)}${order.place ? ` near ${order.place}` : ''}`;
}

/** Plain text for a Slack channel or an SMS to the next dispatcher. */
export function dispatchBrief(order: WorkOrderModel): string {
  const temp = order.readings.length
    ? ` · cargo ${formatReading(order.readings[order.readings.length - 1])}${
        order.readings.length > 1 ? ` (was ${formatReading(order.readings[0])})` : ''
      }`
    : '';
  const moved = order.mileposts.length > 1 ? ` (moved ${order.mileposts.map((mp) => `MP ${mp}`).join(' → ')})` : '';
  const pin = order.pin.verified ? `PIN verified${order.pin.method ? ` (${order.pin.method})` : ''}` : 'PIN not verified';
  const lines = [
    `YARDLINE ${order.incidentId} Rev ${order.rev} · ${order.unit} · ${order.driver}`,
    `${locationLine(order)}${moved}`,
    `${order.fault}${temp} · ${order.priority} priority`,
    `Vendor: ${order.vendor.name}${order.vendor.phone ? ` (${order.vendor.phone})` : ''} · ETA ${order.vendor.etaMin} min${
      order.vendor.po ? ` · ${order.vendor.po}` : ''
    }`,
    ...(order.acceptance ? [acceptanceText(order.acceptance)] : []),
    ...(order.secondaryServices.length ? [`Second unit needed (not booked): ${order.secondaryServices.join(', ')}`] : []),
    ...order.released.map((r) => `Released: ${r.name}${r.po ? ` (${r.po})` : ''}`),
    `SLA ${order.sla.minutes} min: due ${shortTime(order.sla.dueAt)} · ${slaStatusText(order.sla)}`,
    `${pin} · call language ${order.language === 'es-US' ? 'Spanish' : 'English'}`,
    ...(order.supervisor ? [`Supervisor briefed (${order.supervisor.severity}): ${order.supervisor.reason}`] : []),
  ];
  return lines.join('\n');
}
