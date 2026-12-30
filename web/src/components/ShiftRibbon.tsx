import { AudioLines, Check, MapPin, ShieldCheck, Timer, Truck } from 'lucide-react';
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

const FLOW_ICONS = {
  'Verify PIN': ShieldCheck,
  'Locate milepost': MapPin,
  'Vendor accepts': Truck,
  'Dispatch & whisper': AudioLines,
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
        {steps.map((step, i) => {
          if (step.state === 'now') {
            return (
              <li key={step.label} className="flow-now" aria-current="step">
                <span className="flow-num">{i + 1}</span>
                <span className="flow-label">{step.label}</span>
              </li>
            );
          }
          const Icon = FLOW_ICONS[step.label];
          return (
            <li key={step.label} className={`flow-${step.state}`} title={step.label}>
              <span className="flow-node" aria-hidden="true">
                <Icon size={14} />
                {step.state === 'done' && <span className="flow-check"><Check size={8} strokeWidth={3} /></span>}
              </span>
              <span className="sr-only">{step.label}</span>
              {step.state === 'done' && <span className="sr-only"> complete</span>}
            </li>
          );
        })}
      </ol>
      <div className={`sla sla-${sla.status}`} role="timer" title={`${sla.minutes}-minute SLA · ${sla.clock} ${SLA_NOTE[sla.status]}`}>
        <Timer size={14} />
        SLA
        <span className="mono sla-clock">{sla.clock}</span>
      </div>
    </div>
  );
}
