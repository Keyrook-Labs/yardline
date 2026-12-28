import { Check, Timer } from 'lucide-react';
import { SHIFTS, type ShiftId } from '../lib/shifts';
import { useNow } from '../lib/useNow';
import { slaClock, type SlaStatus, type WorkflowStep } from '../lib/workflow';
import type { DispatchTicket } from '../types';

const SLA_NOTE: Record<SlaStatus, string> = {
  waiting: 'starts when the ticket opens',
  'on-track': 'left, vendor due in time',
  'at-risk': 'left, vendor due late',
  breached: 'over',
};

/** Shift switcher, the four dispatch steps and the SLA clock, in one strip under the top bar. */
export function ShiftRibbon({
  shift,
  onSelect,
  steps,
  ticket,
}: {
  shift: ShiftId;
  onSelect: (shift: ShiftId) => void;
  steps: WorkflowStep[];
  ticket: DispatchTicket | null;
}) {
  const now = useNow(ticket !== null);
  const sla = slaClock(ticket, now, SHIFTS[shift].slaMinutes);
  return (
    <div className="ribbon">
      <div className="shift-switch" role="group" aria-label="Shift">
        {Object.values(SHIFTS).map((s) => (
          <button
            key={s.id}
            type="button"
            aria-pressed={s.id === shift}
            className={s.id === shift ? 'on' : undefined}
            onClick={() => onSelect(s.id)}
            title={`${s.unit} · ${s.driver} · ${s.slaMinutes}-minute SLA`}
          >
            {s.unit}
          </button>
        ))}
      </div>
      <ol className="flow" aria-label="Dispatch workflow">
        {steps.map((step, i) => (
          <li key={step.label} className={`flow-${step.state}`} aria-current={step.state === 'now' ? 'step' : undefined}>
            <span className="flow-num">{step.state === 'done' ? <Check size={11} strokeWidth={3.2} /> : i + 1}</span>
            <span className="flow-label">{step.label}</span>
          </li>
        ))}
      </ol>
      <div className={`sla sla-${sla.status}`} role="timer" title={`${sla.minutes}-minute SLA · ${sla.clock} ${SLA_NOTE[sla.status]}`}>
        <Timer size={14} />
        SLA
        <span className="mono sla-clock">{sla.clock}</span>
      </div>
    </div>
  );
}
