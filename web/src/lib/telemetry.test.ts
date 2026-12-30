import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VoiceTelemetryStrip } from '../components/VoiceTelemetryStrip';
import { WorkOrderPaper } from '../components/WorkOrderSheet';
import { normalizeSnapshot } from '../relayClient';
import { buildWorkOrder } from './workOrder';

const snapshot = normalizeSnapshot({
  activeTicket: { ticketId: 'DSP-19', rev: 2, unitId: 'UNIT-418', vendorName: 'Prairie Rapid' },
  voiceTelemetry: {
    source: 'simulator',
    turns: [{
      turnIndex: 3, input: 'speech', outcome: 'completed', speechEndToFirstTokenMs: 80,
      toolExecMs: 10, totalTurnMs: 100, toolSpans: [{ offsetMs: 10, durationMs: 10 }],
    }],
    bargeIns: [{ turnIndex: 1, bargeInCutoverMs: 5 }],
    revisionVoidRedispatchCount: 1,
    silenceRepromptCount: 1,
    silenceReprompts: [{ trigger: 'simulator', context: 'ticket', language: 'es-US', consecutiveCount: 1 }],
    summary: {
      speechEndToFirstTokenMs: { samples: 2, p50Ms: 62, p95Ms: 80 },
      toolExecMs: { samples: 2, p50Ms: 0, p95Ms: 10 },
      bargeInCutoverMs: { samples: 1, p50Ms: 5, p95Ms: 5 },
      totalTurnMs: { samples: 2, p50Ms: 90, p95Ms: 100 },
    },
  },
});

describe('voice telemetry in the dock and work order', () => {
  it('renders the measured values, proportional waterfall and re-dispatch count', () => {
    const html = renderToStaticMarkup(createElement(VoiceTelemetryStrip, { telemetry: snapshot.voiceTelemetry }));
    expect(html).toContain('Voice Latency &amp; Barge-In Telemetry');
    expect(html).toContain('Simulator');
    for (const value of ['80 ms', '10 ms', '5 ms', '100 ms', '62 / 80', '0 / 10', 'Void / re-dispatch 1']) {
      expect(html).toContain(value);
    }
    expect(html).toContain('voice-lane-ttft"><i style="left:0%;width:80%');
    expect(html).toContain('voice-lane-tool"><i style="left:10%;width:10%');
    expect(html).toContain('voice-lane-cutover"><i style="left:0%;width:5%');
    expect(html).toContain('· 1 check-ins');
    expect(snapshot.voiceTelemetry?.silenceReprompts).toEqual([
      { trigger: 'simulator', context: 'ticket', language: 'es-US', consecutiveCount: 1 },
    ]);
  });

  it('uses the server summary for the printable footer', () => {
    const order = buildWorkOrder(snapshot, null, 0)!;
    const html = renderToStaticMarkup(createElement(WorkOrderPaper, { order }));
    expect(html).toContain('Voice p50 / p95 (ms)');
    for (const value of ['TTFT 62 / 80', 'Tool 0 / 10', 'Cutover 5 / 5', 'Turn 90 / 100']) {
      expect(html).toContain(value);
    }
  });

  it('supports older snapshots and leaves unsampled metrics empty', () => {
    const old = normalizeSnapshot({});
    expect(old.voiceTelemetry).toBeNull();
    const html = renderToStaticMarkup(createElement(VoiceTelemetryStrip, { telemetry: old.voiceTelemetry }));
    expect(html).toContain('— / —');
    expect(html).not.toContain('<i style');
  });
});
