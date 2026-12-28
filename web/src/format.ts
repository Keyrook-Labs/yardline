/** HH:MM:SS in local time; tolerates ISO strings, SQLite UTC stamps, epoch seconds and epoch ms. */
export function fmtClock(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '--:--:--';
  let d: Date;
  if (typeof value === 'number') d = new Date(value < 1e12 ? value * 1000 : value);
  else if (/^\d+(\.\d+)?$/.test(value)) d = new Date(Number(value) < 1e12 ? Number(value) * 1000 : Number(value));
  // SQLite's CURRENT_TIMESTAMP is UTC but carries no zone, which Date would read as local time.
  else d = new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toTimeString().slice(0, 8);
}

/** A reefer reading: "+42°F", "−4°F". */
export function formatReading(tempF: number): string {
  return `${tempF > 0 ? '+' : tempF < 0 ? '−' : ''}${Math.abs(tempF)}°F`;
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return `${Math.round(ms)} ms`;
}

function shortValue(v: unknown): string {
  if (v === null || v === undefined) return '∅';
  if (typeof v === 'string') return v.length > 22 ? `${v.slice(0, 21)}…` : v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.length}]`;
  return '{…}';
}

/** One-line `key=value` digest of tool arguments for compact audit rows. */
export function summarizeArgs(args: Record<string, unknown> | null | undefined, max = 3): string {
  if (!args) return '';
  const entries = Object.entries(args);
  const shown = entries.slice(0, max).map(([k, v]) => `${k}=${shortValue(v)}`);
  if (entries.length > max) shown.push(`+${entries.length - max}`);
  return shown.join(' · ');
}

export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

const OK_STATUSES = new Set(['ok', 'success', 'succeeded', 'completed', 'complete', 'done', 'sent', 'delivered']);

export function isOkStatus(status: string | null | undefined): boolean {
  return OK_STATUSES.has(String(status ?? '').toLowerCase());
}

export function humanize(value: string | null | undefined): string {
  if (!value) return '—';
  return value.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Whole seconds until a PIN lockout (epoch seconds) ends; 0 when unlocked or expired. */
export function lockSecondsLeft(lockedUntil: number | null, nowMs: number): number {
  return lockedUntil === null ? 0 : Math.max(0, Math.ceil(lockedUntil - nowMs / 1000));
}
