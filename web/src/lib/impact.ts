/**
 * Cold-chain and SLA impact of a revised dispatch: plain arithmetic over the recorded revisions of a
 * synthetic fleet model. No model writes or estimates any of it.
 */
import { formatReading } from '../format';
import type { DispatchTicket, StateSnapshot } from '../types';
import { REEFER_LIMIT_F, slaClock } from './workflow';

export const IMPACT_MODEL_TAG = 'Synthetic fleet SLA model';
/** The vendor service that certifies a reefer technician. Mirrors server/fleet.py. */
const REEFER_CERTIFICATION = 'thermoking';

/** `protected`: over-limit cargo gets a certified technician inside the SLA. */
export type ImpactOutcome = 'protected' | 'within-sla' | 'at-risk';

export interface ColdChainImpact {
  fromRev: number;
  toRev: number;
  etaFromMin: number;
  etaToMin: number;
  /** Negative when the new vendor arrives later than the first one would have. */
  savedMin: number;
  slaMinutes: number;
  /** Whole minutes between promised arrival and the SLA deadline; negative when late. */
  marginFromMin: number;
  marginMin: number;
  vendorName: string;
  certified: boolean;
  /** Cargo readings on the first and latest revision; null when the ticket carries none. */
  tempFromF: number | null;
  tempToF: number | null;
  overLimit: boolean;
  outcome: ImpactOutcome;
  /** The vendor has not accepted this revision, so nothing is prevented yet. */
  pending?: boolean;
}

function margin(ticket: DispatchTicket, slaMinutes: number): number | null {
  // The margin does not depend on the current time.
  return slaClock({ ...ticket, slaMinutes }, 0, slaMinutes).marginMin;
}

/** Null until a second revision exists, since there is nothing to compare before that. */
export function coldChainImpact(snapshot: StateSnapshot | null): ColdChainImpact | null {
  const ticket = snapshot?.activeTicket;
  if (!snapshot || !ticket || ticket.rev < 2 || ticket.slaMinutes === null) return null;
  const quoted = snapshot.revisions.find((r) => r.ticketId === ticket.ticketId && r.rev === 1)?.snapshot;
  if (!quoted) return null;
  // A first vendor that answered with its own time is compared on that time, not on the quote.
  const answer = snapshot.vendorOffers?.find((o) => o.ticketId === ticket.ticketId && o.rev === 1 && o.etaMin !== null);
  const first = answer?.etaMin ? { ...quoted, etaMin: answer.etaMin, acceptedAt: answer.repliedAt } : quoted;
  const marginFromMin = margin(first, ticket.slaMinutes);
  const marginMin = margin(ticket, ticket.slaMinutes);
  if (marginFromMin === null || marginMin === null) return null;

  const booked = snapshot.vendors.find((v) => v.id === ticket.vendorId);
  const certified = booked?.services.includes(REEFER_CERTIFICATION) === true;
  const overLimit = ticket.reeferTempF !== null && ticket.reeferTempF >= REEFER_LIMIT_F;
  // Without the vendor's record its certification is unknown, so make no claim either way.
  if (overLimit && !booked) return null;
  const protectedLoad = overLimit && certified && marginMin >= 0;
  return {
    fromRev: first.rev,
    toRev: ticket.rev,
    etaFromMin: first.etaMin,
    etaToMin: ticket.etaMin,
    savedMin: first.etaMin - ticket.etaMin,
    slaMinutes: ticket.slaMinutes,
    marginFromMin,
    marginMin,
    vendorName: booked?.shortName ?? ticket.vendorName,
    certified,
    tempFromF: first.reeferTempF,
    tempToF: ticket.reeferTempF,
    overLimit,
    outcome: protectedLoad ? 'protected' : marginMin < 0 || overLimit ? 'at-risk' : 'within-sla',
    ...(ticket.vendorStatus && ticket.vendorStatus !== 'accepted' ? { pending: true } : {}),
  };
}

export interface ImpactCopy {
  figure: string;
  caption: string;
  /** Short lines that each fit the dock at one line; the work order runs them together. */
  lines: string[];
}

/** The words on the dispatch card and the work order, as fixed templates over the numbers. */
export function impactCopy(impact: ColdChainImpact): ImpactCopy {
  const { marginMin, slaMinutes, tempFromF, tempToF, vendorName } = impact;
  const late = marginMin < 0;

  if (impact.overLimit && tempToF !== null) {
    const temps =
      tempFromF !== null && tempFromF !== tempToF
        ? `${formatReading(tempFromF)} → ${formatReading(tempToF)}`
        : formatReading(tempToF);
    return {
      figure: `${Math.abs(marginMin)} min`,
      caption: late ? 'past SLA' : 'SLA margin',
      lines: [
        impact.certified ? `Certified ${vendorName}, ${slaMinutes}-min SLA` : `${vendorName} is not reefer certified`,
        `${temps}, over the ${REEFER_LIMIT_F}°F limit`,
        impact.outcome !== 'protected'
          ? 'Load at risk of rejection'
          : impact.pending
            ? 'Protects the load once the vendor accepts'
            : 'Prevents cargo rejection and spoilage',
      ],
    };
  }

  const saved = !late && impact.savedMin > 0;
  const held = impact.savedMin === 0;
  const revs = `Rev ${impact.fromRev} → Rev ${impact.toRev}`;
  return {
    figure: `${saved ? impact.savedMin : Math.abs(marginMin)} min`,
    caption: saved ? 'saved' : late ? 'past SLA' : 'SLA margin',
    lines: [
      held ? `ETA holds at ${impact.etaToMin} min, ${revs}` : `ETA ${impact.etaFromMin} → ${impact.etaToMin} min, ${revs}`,
      late
        ? `Arrival misses the ${slaMinutes}-min SLA`
        : held
          ? `Arrival stays inside the ${slaMinutes}-min SLA`
          : `SLA margin ${marginMin} of ${slaMinutes} min, was ${impact.marginFromMin} on Rev ${impact.fromRev}`,
    ],
  };
}
