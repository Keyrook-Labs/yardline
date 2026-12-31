/** v2.3: the audit export client helper and its button in the Protocol Inspector. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtocolInspector } from '../components/ProtocolInspector';
import { auditFilename, exportAuditLog, saveBlob } from './auditExport';
import { canonicalAuditJson, formatSealCheckMessage, sha256Hex, verifyAuditSeal } from './auditSeal';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const NAME = 'yardline-audit-DSP-8421.json';

function server(status: number, headers: Record<string, string> = {}) {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"schema":"yardline.audit/v1"}', { status, headers }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('audit filename', () => {
  it('takes the server attachment name and rejects anything else', () => {
    expect(auditFilename(`attachment; filename="${NAME}"`, 'fallback.json')).toBe(NAME);
    for (const header of [null, 'attachment', 'attachment; filename="../../etc/passwd"', 'attachment; filename="x.exe"']) {
      expect(auditFilename(header, 'fallback.json')).toBe('fallback.json');
    }
  });
});

describe('audit export', () => {
  it('downloads the server document unchanged and confirms inline', async () => {
    const fetch = server(200, { 'Content-Disposition': `attachment; filename="${NAME}"` });
    const save = vi.fn();
    await expect(exportAuditLog('YL-DEMO-AAAAAAAA', { key: '', save })).resolves.toEqual({
      ok: true,
      message: `Saved ${NAME} · PINs redacted`,
    });
    expect(fetch).toHaveBeenCalledWith('/api/session/YL-DEMO-AAAAAAAA/audit', { headers: { Accept: 'application/json' } });
    const [blob, filename] = save.mock.calls[0];
    expect(filename).toBe(NAME);
    expect(await blob.text()).toBe('{"schema":"yardline.audit/v1"}');
  });

  it('sends the operator console key when one is set', async () => {
    const fetch = server(200);
    const save = vi.fn();
    const result = await exportAuditLog('YL-ABCDEFGH', { key: 'operator-key', save });
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ 'X-Console-Api-Key': 'operator-key' });
    // Without an attachment header the name falls back to the session.
    expect(result.message).toBe('Saved yardline-audit-YL-ABCDEFGH.json · PINs redacted');
  });

  it('independently verifies a genuine SHA-256 seal with WebCrypto and catches 1-byte tampering', async () => {
    const base = { schema: 'yardline.audit/v1', ticket: { ticketId: 'DSP-8421', etaMin: 19 } };
    const sha = await sha256Hex(canonicalAuditJson(JSON.stringify(base)));
    const sealed = JSON.stringify({ ...base, integrity: { algorithm: 'SHA-256', canonicalSha256: sha } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(sealed, { status: 200, headers: { 'Content-Disposition': `attachment; filename="${NAME}"` } })),
    );
    const save = vi.fn();
    await expect(exportAuditLog('YL-SEAL-1', { key: '', save })).resolves.toEqual({
      ok: true,
      message: `Saved ${NAME} · PINs redacted · SHA-256 ${sha.slice(0, 8)}… ✓`,
    });

    const tampered = sealed.replace('"etaMin":19', '"etaMin":18');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(tampered, { status: 200, headers: { 'Content-Disposition': `attachment; filename="${NAME}"` } })),
    );
    await expect(exportAuditLog('YL-SEAL-2', { key: '', save })).resolves.toEqual({
      ok: true,
      message: `Saved ${NAME} · PINs redacted · SHA-256 ${sha.slice(0, 8)}… SEAL MISMATCH`,
    });

    const okSeal = await verifyAuditSeal(sealed);
    expect(okSeal.status).toBe('verified');
    expect(formatSealCheckMessage(NAME, okSeal)).toContain('✓ (0 bytes tampered)');
    const badSeal = await verifyAuditSeal(tampered);
    expect(badSeal.status).toBe('mismatch');
    expect(badSeal.actual).toMatch(/^[0-9a-f]{64}$/);
    expect(formatSealCheckMessage(NAME, badSeal)).toContain('TAMPER DETECTED');
  });

  it('saves nothing and says why on a refusal, a server error or a dead network', async () => {
    const save = vi.fn();
    server(401);
    expect(await exportAuditLog('s', { key: '', save })).toMatchObject({ ok: false, message: expect.stringContaining('console key') });
    server(500);
    expect(await exportAuditLog('s', { key: '', save })).toEqual({ ok: false, message: 'Export failed with status 500.' });
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))));
    expect(await exportAuditLog('s', { key: '', save })).toMatchObject({ ok: false, message: expect.stringContaining('unreachable') });
    expect(save).not.toHaveBeenCalled();
  });

  it('clicks a temporary download link and releases it', () => {
    vi.useFakeTimers();
    const link = { href: '', download: '', click: vi.fn(), remove: vi.fn() };
    const append = vi.fn();
    vi.stubGlobal('document', { createElement: () => link, body: { append } });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:audit');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    saveBlob(new Blob(['{}']), NAME);
    expect(link).toMatchObject({ href: 'blob:audit', download: NAME });
    expect(append).toHaveBeenCalledWith(link);
    expect(link.click).toHaveBeenCalledOnce();
    expect(link.remove).toHaveBeenCalledOnce();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:audit');
  });
});

describe('Protocol Inspector', () => {
  it('offers the export inside the drawer', () => {
    const html = renderToStaticMarkup(
      createElement(ProtocolInspector, {
        open: true, onClose: () => undefined, sessionId: 'YL-ABCDEFGH', health: null, latency: null, events: [],
        transcripts: [], hmacVerified: false, consoleStatus: 'open', relayStatus: 'idle',
        placeOutbound: async () => ({ ok: true, message: '' }), consoleKey: '', setConsoleKey: () => undefined,
      }),
    );
    expect(html).toContain('Export Audit Log (.json)');
    expect(html).toContain('redacted on the server');
  });
});
