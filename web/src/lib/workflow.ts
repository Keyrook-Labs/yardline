/** The four-step dispatch workflow and the SLA clock, both derived from server state. */
import type { DispatchTicket } from '../types';

/** Cargo at or above this needs a certified reefer technician. Mirrors server/fleet.py. */
export const REEFER_LIMIT_F = 40;

export const WORKFLOW_LABELS = ['Verify PIN', 'Locate milepost', 'Vendor accepts', 'Dispatch & whisper'] as const;

export type StepState = 'done' | 'now' | 'next';

export interface WorkflowStep {
  label: (typeof WORKFLOW_LABELS)[number];
  state: StepState;
}

export interface WorkflowFacts {
  verified: boolean;
  /** The driver reported a milepost, or a ticket already pins one. */
  located: boolean;
  /** The booked vendor accepted the current revision. */
  vendorLocked: boolean;
  /** The supervisor whisper brief was issued. */
  whispered: boolean;
}

/** Each step is done on its own evidence; the first open one is current. */
export function workflowSteps(facts: WorkflowFacts): WorkflowStep[] {
  const done = [facts.verified, facts.located, facts.vendorLocked, facts.whispered];
  const current = done.indexOf(false);
  return WORKFLOW_LABELS.map((label, i) => ({ label, state: done[i] ? 'done' : i === current ? 'now' : 'next' }));
}

export type SlaStatus = 'waiting' | 'on-track' | 'at-risk' | 'breached';

export interface SlaClock {
  status: SlaStatus;
  /** "44:12" left, "+01:05" once over, or the full window before a ticket exists. */
  clock: string;
  minutes: number;
  /** Epoch seconds, when a ticket is open. */
  dueAt: number | null;
  arrivalAt: number | null;
  /** Whole minutes between the promised arrival and the deadline; negative when late. */
  marginMin: number | null;
}

export function formatCountdown(totalSeconds: number): string {
  const seconds = Math.abs(totalSeconds);
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return `${totalSeconds < 0 ? '+' : ''}${mm}:${ss}`;
}

export function slaClock(
  ticket: (Pick<DispatchTicket, 'openedAt' | 'dispatchedAt' | 'slaMinutes' | 'etaMin'> & { acceptedAt?: number | null }) | null,
  nowMs: number,
  fallbackMinutes: number,
): SlaClock {
  const minutes = ticket?.slaMinutes ?? fallbackMinutes;
  if (!ticket || ticket.openedAt === null) {
    return { status: 'waiting', clock: formatCountdown(minutes * 60), minutes, dueAt: null, arrivalAt: null, marginMin: null };
  }
  const dueAt = ticket.openedAt + minutes * 60;
  // A vendor's ETA runs from the moment they accept.
  const arrivalAt = (ticket.acceptedAt ?? ticket.dispatchedAt ?? ticket.openedAt) + ticket.etaMin * 60;
  const left = Math.min(minutes * 60, Math.ceil(dueAt - nowMs / 1000));
  const marginMin = Math.floor((dueAt - arrivalAt) / 60);
  const status: SlaStatus = left < 0 ? 'breached' : arrivalAt <= dueAt ? 'on-track' : 'at-risk';
  return { status, clock: formatCountdown(left), minutes, dueAt, arrivalAt, marginMin };
}
