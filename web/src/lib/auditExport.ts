/** Downloads the audit log. The server builds and redacts it; nothing is rewritten here. */
import { consoleHeaders, getConsoleKey } from '../relayClient';

export interface AuditExportResult {
  ok: boolean;
  message: string;
}

/** The server's attachment name, or `fallback` when the header is missing or unexpected. */
export function auditFilename(disposition: string | null, fallback: string): string {
  const name = disposition?.match(/filename="([^"]+)"/)?.[1] ?? '';
  return /^yardline-audit-[A-Za-z0-9_-]+\.json$/.test(name) ? name : fallback;
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  // Some browsers read the blob after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportAuditLog(
  sessionId: string,
  { key = getConsoleKey(), save = saveBlob }: { key?: string; save?: (blob: Blob, filename: string) => void } = {},
): Promise<AuditExportResult> {
  try {
    const res = await fetch(`/api/session/${encodeURIComponent(sessionId)}/audit`, {
      headers: { Accept: 'application/json', ...consoleHeaders(key) },
    });
    if (res.status === 401) {
      return { ok: false, message: 'Export needs the operator console key. Save it below, then export again.' };
    }
    if (!res.ok) return { ok: false, message: `Export failed with status ${res.status}.` };
    const filename = auditFilename(res.headers.get('Content-Disposition'), `yardline-audit-${sessionId}.json`);
    const raw = await res.text();
    let seal = '';
    try {
      const parsed = JSON.parse(raw) as { integrity?: { canonicalSha256?: unknown } } | null;
      const digest = parsed?.integrity?.canonicalSha256;
      if (typeof digest === 'string' && /^[0-9a-f]{64}$/i.test(digest)) {
        seal = ` · SHA-256 ${digest.slice(0, 8)}…`;
      }
    } catch {
      /* non-JSON body passes through untouched */
    }
    save(new Blob([raw], { type: 'application/json' }), filename);
    return { ok: true, message: `Saved ${filename} · PINs redacted${seal}` };
  } catch {
    return { ok: false, message: 'Export failed. The dispatch server is unreachable.' };
  }
}
