import { useState, type FormEvent } from 'react';
import { ArrowUp, Check } from 'lucide-react';
import type { DispatchController, ScenarioCue } from '../useDispatch';
import { SCENARIO_CUES, SPANISH_CORRECTION_CUE } from '../useDispatch';
import { RadioHeader } from './RadioHeader';
import { DispatchBoard } from './DispatchBoard';
import { CallTranscript } from './CallTranscript';
import { ToolAudit } from './ToolAudit';

export type DockTab = 'dispatch' | 'transcript' | 'tools';

/** Index of the next demo step: 0 verify, 1 correction, 2 handoff, 3 all done. */
export function nextCueStep(p: { verified: boolean; rev: number; handoff: boolean }): number {
  if (p.handoff) return 3;
  if (p.rev >= 2) return 2;
  if (p.verified && p.rev >= 1) return 1;
  return 0;
}

interface CueStep {
  label: string;
  detail: string;
  cue: ScenarioCue;
  alt?: { label: string; cue: ScenarioCue };
}

export const CUE_STEPS: readonly CueStep[] = [
  { label: 'Verify PIN 4812', detail: 'Dials the PIN, reports a steer-tire blowout at MP 142', cue: SCENARIO_CUES[0] },
  {
    label: 'Spanish MP 146 correction',
    detail: '“Hola, cambia a milla 146”, reefer tripped, fastest vendor',
    cue: SPANISH_CORRECTION_CUE,
    alt: { label: 'English', cue: SCENARIO_CUES[1] },
  },
  { label: 'Compressor smoke handoff', detail: 'Possible hazmat, asks for a supervisor', cue: SCENARIO_CUES[2] },
];

function Cues({ ctl }: { ctl: DispatchController }) {
  const [busy, setBusy] = useState(false);
  const snap = ctl.snapshot;
  const next = nextCueStep({
    verified: snap?.state.verified === true,
    rev: snap?.activeTicket?.rev ?? 0,
    handoff: Boolean(ctl.handoff || snap?.state.handoffTriggered),
  });
  const run = async (cue: ScenarioCue) => {
    setBusy(true);
    try {
      await ctl.actions.runCue(cue);
    } finally {
      setBusy(false);
    }
  };
  if (next >= CUE_STEPS.length) {
    return (
      <div className="cues-done">
        <span className="cue-num">
          <Check size={11} strokeWidth={3} />
        </span>
        Demo call complete. Reset to replay all three cues.
      </div>
    );
  }
  return (
    <ol className="cues" aria-label="Demo call cues">
      {CUE_STEPS.map((s, i) => {
        const state = i < next ? 'done' : i === next ? 'now' : 'later';
        return (
          <li key={s.label} className={`cue cue-${state}`}>
            <button type="button" className="cue-main" onClick={() => void run(s.cue)} disabled={busy} title={s.cue.text}>
              <span className="cue-num">{state === 'done' ? <Check size={11} strokeWidth={3} /> : i + 1}</span>
              <span className="cue-copy">
                <span className="cue-label">{s.label}</span>
                {state === 'now' && <span className="cue-detail">{s.detail}</span>}
              </span>
            </button>
            {s.alt && state === 'now' && (
              <button type="button" className="cue-alt" onClick={() => void run(s.alt!.cue)} disabled={busy} title={s.alt.cue.text}>
                {s.alt.label}
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Composer({ ctl }: { ctl: DispatchController }) {
  const [draft, setDraft] = useState('');
  const spanish = ctl.language === 'es-US';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    void ctl.actions.sendText(text).then((ok) => ok && setDraft(''));
  };
  return (
    <form className="composer" onSubmit={submit}>
      <label className="sr-only" htmlFor="driver-line">
        Driver line
      </label>
      <input
        id="driver-line"
        value={ctl.pttActive ? ctl.interim : draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={ctl.pttActive ? 'Listening…' : spanish ? 'Habla el conductor…' : 'Speak as the driver…'}
        readOnly={ctl.pttActive}
        autoComplete="off"
      />
      <button type="submit" className="send" aria-label="Send to dispatcher" disabled={!draft.trim()}>
        <ArrowUp size={15} strokeWidth={2.4} />
      </button>
    </form>
  );
}

export function DispatchDock({ ctl }: { ctl: DispatchController }) {
  const [tab, setTab] = useState<DockTab>('dispatch');
  const turns = ctl.snapshot?.transcripts ?? [];
  const tabs: { id: DockTab; label: string; count?: number }[] = [
    { id: 'dispatch', label: 'Dispatch' },
    { id: 'transcript', label: 'Transcript', count: turns.length },
    { id: 'tools', label: 'Tools', count: ctl.toolCalls.length },
  ];
  return (
    <aside className="dock" aria-label="Dispatch dock">
      <RadioHeader ctl={ctl} />
      <div className="dock-body">
        <div className="tabs" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? 'on' : undefined}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {t.count ? <span className="tab-count">{t.count}</span> : null}
            </button>
          ))}
        </div>
        <div className="dock-scroll" role="tabpanel">
          {tab === 'dispatch' && <DispatchBoard snapshot={ctl.snapshot} handoff={ctl.handoff} toolCalls={ctl.toolCalls} />}
          {tab === 'transcript' && (
            <CallTranscript
              transcripts={turns}
              streaming={ctl.streaming}
              interruptions={ctl.snapshot?.state.interruptionCount ?? 0}
            />
          )}
          {tab === 'tools' && <ToolAudit calls={ctl.toolCalls} />}
        </div>
        {tab !== 'tools' && (
          <div className="dock-foot">
            {tab === 'dispatch' && <Cues ctl={ctl} />}
            <Composer ctl={ctl} />
          </div>
        )}
      </div>
    </aside>
  );
}
