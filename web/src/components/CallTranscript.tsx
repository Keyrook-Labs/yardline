import { useEffect, useRef } from 'react';
import type { LanguageCode, TranscriptEntry } from '../types';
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

function LangTag({ lang }: { lang: string }) {
  return isSpanish(lang) ? <span className="tag tag-cold mono">ES-US</span> : null;
}

function Row({ entry, prevLang }: { entry: TranscriptEntry; prevLang: string | null }) {
  const { spoken, tail } = splitInterrupted(entry);
  const shifted = prevLang !== null && isSpanish(prevLang) !== isSpanish(entry.language);
  const assistant = entry.role === 'assistant';
  return (
    <>
      {shifted && (
        <li className={`lang-shift mono${isSpanish(entry.language) ? ' es' : ''}`}>
          LANGUAGE SHIFT → {isSpanish(entry.language) ? 'ES-US' : 'EN-US'}
        </li>
      )}
      <li className={`turn ${assistant ? 'turn-agent' : 'turn-driver'}`}>
        <div className="turn-meta">
          <span className="turn-role">{assistant ? 'YARDLINE' : 'DRIVER'}</span>
          <span className="mono dim">{fmtClock(entry.created_at)}</span>
          <LangTag lang={entry.language} />
          {assistant && entry.latency_ms !== null && <span className="mono turn-ttft">TTFT {fmtMs(entry.latency_ms)}</span>}
        </div>
        <p className="turn-text">
          {spoken}
          {tail && (
            <>
              {' '}
              <span className="rolled">{tail}</span>
              <span className="tag tag-live mono rolled-tag">ROLLED BACK</span>
            </>
          )}
        </p>
      </li>
    </>
  );
}

function StreamingRow({ turn }: { turn: StreamingTurn }) {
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
    <li className="turn turn-agent streaming" aria-live="polite">
      <div className="turn-meta">
        <span className="turn-role">YARDLINE</span>
        <span className="mono live-text">{turn.interrupted ? 'CUT' : turn.done ? 'SPEAKING' : 'STREAMING'}</span>
        <LangTag lang={turn.lang as LanguageCode} />
        {turn.ttftMs !== null && <span className="mono turn-ttft">TTFT {fmtMs(turn.ttftMs)}</span>}
      </div>
      <p className="turn-text">
        <span>{spoken}</span>
        {rest && (
          <>
            {' '}
            <span className={turn.interrupted ? 'rolled' : 'unspoken'}>{rest}</span>
          </>
        )}
        {turn.interrupted ? (
          <span className="tag tag-live mono rolled-tag">ROLLED BACK</span>
        ) : (
          !turn.done && <span className="caret" aria-hidden="true" />
        )}
      </p>
    </li>
  );
}

export function CallTranscript({
  transcripts,
  streaming,
  interruptions,
}: {
  transcripts: TranscriptEntry[];
  streaming: StreamingTurn | null;
  interruptions: number;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const tick = streaming ? `${streaming.text.length}:${streaming.spokenChars}` : '';
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [transcripts.length, tick]);

  return (
    <div className="panel transcript">
      <header className="panel-head">
        <span className="micro">LIVE CALL TRANSCRIPT</span>
        <span className="mono dim">
          {transcripts.length} TURNS · {interruptions} BARGE-IN
        </span>
      </header>
      {transcripts.length === 0 && !streaming ? (
        <p className="empty">Answer the line, then speak or type as the driver. Dispatcher replies stream here as they are voiced.</p>
      ) : (
        <ol className="turns" ref={listRef}>
          {transcripts.map((t, i) => (
            <Row key={String(t.id)} entry={t} prevLang={i > 0 ? transcripts[i - 1].language : null} />
          ))}
          {streaming && <StreamingRow turn={streaming} />}
        </ol>
      )}
    </div>
  );
}
