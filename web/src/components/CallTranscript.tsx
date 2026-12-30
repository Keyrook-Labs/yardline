import { useEffect, useRef } from 'react';
import type { TranscriptEntry } from '../types';
import type { StreamingTurn } from '../useDispatch';
import { fmtClock, fmtMs } from '../format';
import { sliceAtSpokenIndex } from '../voice';

function isSpanish(lang: string | null | undefined): boolean {
  return String(lang ?? '').toLowerCase().startsWith('es');
}

/** Separates the delivered text from the rolled-back tail, tolerating servers that keep both in `text`. */
export function splitInterrupted(entry: Pick<TranscriptEntry, 'text' | 'interrupted_tail'>): { spoken: string; tail: string | null } {
  const tail = entry.interrupted_tail?.trim() || null;
  if (!tail) return { spoken: entry.text, tail: null };
  const text = entry.text.trimEnd();
  const spoken = text.endsWith(tail) ? text.slice(0, text.length - tail.length).trimEnd() : text;
  return { spoken, tail };
}

/** Marks a reply cut by barge-in: everything struck through was never heard. */
function RolledBack() {
  return (
    <span className="rolled-note">
      <span className="rolled-stamp">ROLLED BACK</span>
      past <span className="mono">utteranceUntilInterrupt</span>
    </span>
  );
}

/**
 * While a reply is being voiced its live bubble stands in for the stored copy.
 * Once the server has recorded a rollback, the stored copy is the record.
 */
export function liveView<T extends Pick<TranscriptEntry, 'role' | 'text' | 'interrupted_tail'>>(
  entries: T[],
  streaming: Pick<StreamingTurn, 'text' | 'interrupted'> | null,
): { turns: T[]; live: boolean } {
  if (!streaming) return { turns: entries, live: false };
  const isCopy = (e: T) => e.role === 'assistant' && streaming.text.startsWith(e.text);
  if (streaming.interrupted && entries.some((e) => e.interrupted_tail && isCopy(e))) return { turns: entries, live: false };
  const last = entries[entries.length - 1];
  if (last && isCopy(last)) return { turns: entries.slice(0, -1), live: true };
  // The call has moved past a reply that is still being voiced: its stored copy stands.
  return { turns: entries, live: !entries.some((e) => e.role === 'assistant' && e.text === streaming.text) };
}

function Lang({ lang }: { lang: string }) {
  const es = isSpanish(lang);
  return <span className={`lang-tag mono${es ? ' es' : ''}`}>{es ? 'ES-US' : 'EN-US'}</span>;
}

function Turn({ entry, prevLang }: { entry: TranscriptEntry; prevLang: string | null }) {
  const { spoken, tail } = splitInterrupted(entry);
  const shifted = prevLang !== null && isSpanish(prevLang) !== isSpanish(entry.language);
  const agent = entry.role === 'assistant';
  return (
    <>
      {shifted && <li className="shift">Language switched to {isSpanish(entry.language) ? 'Spanish' : 'English'}</li>}
      <li className={`msg ${agent ? 'msg-agent' : 'msg-driver'}`}>
        <div className="msg-meta">
          <span className="msg-who">{agent ? 'Yardline' : 'Driver'}</span>
          <span className="mono">{fmtClock(entry.created_at)}</span>
          <Lang lang={entry.language} />
          {agent && entry.latency_ms !== null && <span className="mono">TTFT {fmtMs(entry.latency_ms)}</span>}
        </div>
        <p className="msg-bubble">
          {spoken}
          {tail && (
            <>
              {' '}
              <span className="rolled" title="Rolled back by barge-in, never heard by the driver">
                {tail}
              </span>
            </>
          )}
        </p>
        {tail && <RolledBack />}
      </li>
    </>
  );
}

function Streaming({ turn }: { turn: StreamingTurn }) {
  let spoken: string;
  let rest: string;
  if (turn.interrupted) {
    spoken = turn.spokenText ?? '';
    rest = turn.unspokenTail ?? '';
  } else {
    const parts = sliceAtSpokenIndex(turn.text, turn.spokenChars);
    spoken = parts.spoken;
    rest = parts.unspoken;
  }
  return (
    <li className="msg msg-agent live" aria-live="polite">
      <div className="msg-meta">
        <span className="msg-who">Yardline</span>
        <span className="live-word">{turn.interrupted ? 'Cut' : turn.done ? 'Speaking' : 'Streaming'}</span>
        <Lang lang={turn.lang} />
        {turn.ttftMs !== null && <span className="mono">TTFT {fmtMs(turn.ttftMs)}</span>}
      </div>
      <p className="msg-bubble">
        <span>{spoken}</span>
        {rest && (
          <>
            {' '}
            <span className={turn.interrupted ? 'rolled' : 'unspoken'}>{rest}</span>
          </>
        )}
        {!turn.interrupted && !turn.done && <span className="caret" aria-hidden="true" />}
      </p>
      {turn.interrupted && <RolledBack />}
    </li>
  );
}

export function CallTranscript({
  transcripts,
  streaming,
  interruptions,
  partialPrompt,
}: {
  transcripts: TranscriptEntry[];
  streaming: StreamingTurn | null;
  interruptions: number;
  partialPrompt: string | null;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const { turns, live } = liveView(transcripts, streaming);
  const tick = streaming ? `${streaming.text.length}:${streaming.spokenChars}` : '';
  const rolled = transcripts.filter((t) => t.interrupted_tail).length;
  useEffect(() => {
    const el = listRef.current?.closest('.dock-scroll');
    if (el) el.scrollTop = el.scrollHeight;
  }, [transcripts.length, tick, rolled, partialPrompt]);

  if (transcripts.length === 0 && !streaming && !partialPrompt) {
    return (
      <section className="empty-card">
        <span className="empty-title">No call yet</span>
        <p>Answer the line, then speak or type as the driver. Dispatcher replies stream here as they are voiced.</p>
      </section>
    );
  }
  return (
    <div className="transcript">
      <div className="transcript-meta">
        {transcripts.length} turns · {interruptions} barge-in{interruptions === 1 ? '' : 's'}
      </div>
      <ol className="msgs" ref={listRef}>
        {turns.map((t, i) => (
          <Turn key={String(t.id)} entry={t} prevLang={i > 0 ? turns[i - 1].language : null} />
        ))}
        {live && streaming && <Streaming turn={streaming} />}
        {partialPrompt && (
          <li className="msg-partial">
            <div role="status" className="partial-prompt">
              <strong>Driver speaking…</strong>{' '}
              <span title={partialPrompt}>{partialPrompt}</span>
            </div>
          </li>
        )}
      </ol>
    </div>
  );
}
