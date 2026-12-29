/** Pure derivations from a session snapshot, shared by the inspector, dock and chime. */
import type { ProtocolEvent, StateSnapshot, TranscriptEntry, VoiceMetric, VoicePercentiles } from '../types';

export const VOICE_METRICS: ReadonlyArray<{ key: VoiceMetric; label: string }> = [
  { key: 'speechEndToFirstTokenMs', label: 'TTFT' },
  { key: 'toolExecMs', label: 'Tool' },
  { key: 'bargeInCutoverMs', label: 'Cutover' },
  { key: 'totalTurnMs', label: 'Turn' },
];

export function percentilePair(metric?: VoicePercentiles): string {
  return `${metric?.p50Ms ?? '—'} / ${metric?.p95Ms ?? '—'}`;
}

/** Dispatcher replies the driver cut off, leaving an unheard tail. */
export function countRollbacks(transcripts: Pick<TranscriptEntry, 'role' | 'interrupted_tail'>[]): number {
  return transcripts.filter((t) => t.role === 'assistant' && t.interrupted_tail).length;
}

export interface LanguageSwitches {
  count: number;
  /** The latest switch as "en-US → es-US", or the starting language when there was none. */
  route: string;
}

export function languageSwitches(events: Pick<ProtocolEvent, 'frame_type' | 'payload'>[]): LanguageSwitches {
  let current = 'en-US';
  let route = current;
  let count = 0;
  for (const event of events) {
    if (event.frame_type !== 'language') continue;
    const next = String(event.payload.language ?? '');
    if (!next || next === current) continue;
    route = `${current} → ${next}`;
    current = next;
    count += 1;
  }
  return { count, route };
}

/** One key per committed ticket revision (its SMS shares the key) and one for a supervisor brief. */
export function commitKeys(snap: Pick<StateSnapshot, 'activeTicket' | 'smsLog' | 'handoffPacket'>): string[] {
  const keys = new Set<string>();
  if (snap.activeTicket) keys.add(`${snap.activeTicket.ticketId}:${snap.activeTicket.rev}`);
  if (snap.activeTicket?.vendorStatus === 'accepted') {
    keys.add(`accepted:${snap.activeTicket.ticketId}:${snap.activeTicket.rev}`);
  }
  for (const sms of snap.smsLog) keys.add(`${sms.ticketId}:${sms.rev}`);
  if (snap.handoffPacket) keys.add('handoff');
  return [...keys];
}
