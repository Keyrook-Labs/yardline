import { useState } from 'react';
import { AlertTriangle, Check, ChevronRight } from 'lucide-react';
import type { ToolCall } from '../types';
import { fmtClock, isOkStatus, prettyJson, summarizeArgs } from '../format';

function ToolRow({ call }: { call: ToolCall }) {
  const [open, setOpen] = useState(false);
  const ok = isOkStatus(call.status);
  const escalation = call.name === 'escalate_warm_handoff';
  const tone = escalation ? 'alert' : ok ? 'ok' : 'warn';
  return (
    <li className={`tool${open ? ' open' : ''}`}>
      <button type="button" className="tool-line" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className={`tool-status ${tone}`} aria-label={call.status}>
          {escalation || !ok ? <AlertTriangle size={11} strokeWidth={2.6} /> : <Check size={11} strokeWidth={3} />}
        </span>
        <span className="tool-copy">
          <span className="mono tool-name">{call.name}</span>
          <span className="mono tool-args">{summarizeArgs(call.args) || 'no arguments'}</span>
        </span>
        <span className="tool-side">
          <span className="mono tool-ms">{Math.round(call.latencyMs)} ms</span>
          <span className="mono tool-time">{fmtClock(call.createdAt)}</span>
        </span>
        <ChevronRight size={14} className="tool-chev" />
      </button>
      {open && (
        <div className="tool-json">
          <span className="json-label">Arguments</span>
          <pre className="mono">{prettyJson(call.args)}</pre>
          <span className="json-label">Result · {call.status}</span>
          <pre className="mono">{prettyJson(call.result)}</pre>
        </div>
      )}
    </li>
  );
}

export function ToolAudit({ calls }: { calls: ToolCall[] }) {
  if (!calls.length) {
    return (
      <section className="empty-card">
        <span className="empty-title">No tool calls yet</span>
        <p>Each SQLite-audited tool call appears here as the dispatcher verifies the driver, reads telemetry and books vendors.</p>
      </section>
    );
  }
  const total = calls.reduce((s, c) => s + c.latencyMs, 0);
  return (
    <div className="tools">
      <div className="transcript-meta">
        {calls.length} audited calls · {Math.round(total)} ms total
      </div>
      <ol className="tool-list">
        {calls.map((c) => (
          <ToolRow key={String(c.id)} call={c} />
        ))}
      </ol>
    </div>
  );
}
