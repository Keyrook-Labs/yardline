import type { VoiceTelemetry } from '../types';
import { percentilePair, VOICE_METRICS } from '../lib/telemetry';

export function VoiceTelemetryStrip({ telemetry }: { telemetry: VoiceTelemetry | null }) {
  const turn = telemetry?.turns.at(-1);
  const cutover = telemetry?.bargeIns.at(-1)?.bargeInCutoverMs;
  const spans = turn?.toolSpans ?? [];
  const scale = Math.max(1, turn?.totalTurnMs ?? 0, cutover ?? 0,
    ...spans.map((span) => span.offsetMs + span.durationMs));
  const segment = (offsetMs: number, durationMs: number) => ({
    left: `${(100 * offsetMs) / scale}%`, width: `${(100 * durationMs) / scale}%`,
  });
  const source = telemetry?.source === 'conversationRelay' ? 'Twilio relay' : telemetry?.source === 'simulator' ? 'Simulator' : null;
  const checkIns = telemetry?.silenceRepromptCount ?? 0;

  return (
    <section className="voice-telemetry" aria-labelledby="voice-telemetry-title">
      <div className="voice-telemetry-head">
        <h2 id="voice-telemetry-title">Voice Latency &amp; Barge-In Telemetry</h2>
        {source && <span>{source}</span>}
      </div>
      <div className="voice-waterfall" aria-hidden="true">
        <div className="voice-lane voice-lane-ttft">
          {turn?.speechEndToFirstTokenMs != null && <i style={segment(0, turn.speechEndToFirstTokenMs)} />}
        </div>
        <div className="voice-lane voice-lane-tool">
          {spans.map((span, i) => <i key={i} style={segment(span.offsetMs, span.durationMs)} />)}
        </div>
        <div className="voice-lane voice-lane-cutover">
          {cutover != null && <i style={segment(0, cutover)} />}
        </div>
      </div>
      <dl className="voice-telemetry-values">
        {VOICE_METRICS.map(({ key, label }) => {
          const latest = key === 'bargeInCutoverMs' ? cutover : turn?.[key];
          const summary = telemetry?.summary[key];
          return (
            <div key={key}>
              <dt>{label}</dt>
              <dd>{latest == null ? '—' : `${latest} ms`}</dd>
              <dd className="voice-percentiles" title={`p50 / p95 · ${summary?.samples ?? 0} samples`}>
                {percentilePair(summary)}
              </dd>
            </div>
          );
        })}
      </dl>
      <div className="voice-telemetry-foot">
        <span>p50 / p95 · ms</span>
        <span>
          Void / re-dispatch {telemetry?.revisionVoidRedispatchCount ?? 0}
          {(telemetry?.errorRecoveryCount ?? 0) > 0 && ` · Error recoveries ${telemetry?.errorRecoveryCount}`}
          {checkIns > 0 && ` · ${checkIns} check-ins`}
        </span>
      </div>
    </section>
  );
}
