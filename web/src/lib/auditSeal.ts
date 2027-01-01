/**
 * Independent client-side WebCrypto SHA-256 verification for server-sealed audit JSON exports.
 * Preserves raw JSON numeric tokens (e.g. `0.0`) so canonical bytes match Python's
 * `json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)` byte-for-byte.
 */
export interface SealVerification {
  status: 'verified' | 'mismatch' | 'unsealed' | 'unavailable';
  sha256?: string;
  actual?: string;
}

export function canonicalAuditJson(rawJson: string): string {
  let i = 0;
  const n = rawJson.length;
  const ws = () => {
    while (i < n && (rawJson[i] === ' ' || rawJson[i] === '\t' || rawJson[i] === '\r' || rawJson[i] === '\n')) i++;
  };
  const readString = (): { raw: string; decoded: string } => {
    const start = i;
    i++;
    while (i < n) {
      const ch = rawJson[i++];
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') break;
    }
    const raw = rawJson.slice(start, i);
    return { raw, decoded: JSON.parse(raw) as string };
  };
  const parseValue = (depth: number): string => {
    ws();
    const ch = rawJson[i];
    if (ch === '"') return JSON.stringify(readString().decoded);
    if (ch === '{') {
      i++;
      ws();
      const entries: { key: string; val: string }[] = [];
      if (rawJson[i] === '}') {
        i++;
        return '{}';
      }
      while (i < n) {
        ws();
        const { decoded: key } = readString();
        ws();
        i++;
        const val = parseValue(depth + 1);
        if (!(depth === 0 && key === 'integrity')) {
          entries.push({ key, val });
        }
        ws();
        if (rawJson[i] === ',') {
          i++;
          continue;
        }
        if (rawJson[i] === '}') {
          i++;
          break;
        }
        throw new Error('Malformed JSON object');
      }
      entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      return `{${entries.map((e) => `${JSON.stringify(e.key)}:${e.val}`).join(',')}}`;
    }
    if (ch === '[') {
      i++;
      ws();
      const items: string[] = [];
      if (rawJson[i] === ']') {
        i++;
        return '[]';
      }
      while (i < n) {
        items.push(parseValue(depth + 1));
        ws();
        if (rawJson[i] === ',') {
          i++;
          continue;
        }
        if (rawJson[i] === ']') {
          i++;
          break;
        }
        throw new Error('Malformed JSON array');
      }
      return `[${items.join(',')}]`;
    }
    const start = i;
    while (i < n && !/[\s,\]}]/.test(rawJson[i])) i++;
    return rawJson.slice(start, i);
  };
  return parseValue(0);
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyAuditSeal(rawJson: string): Promise<SealVerification> {
  let parsed: { integrity?: { algorithm?: unknown; canonicalSha256?: unknown } } | null = null;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { status: 'unsealed' };
  }
  const expected = parsed?.integrity?.canonicalSha256;
  if (parsed?.integrity?.algorithm !== 'SHA-256' || typeof expected !== 'string' || !/^[0-9a-f]{64}$/i.test(expected)) {
    return { status: 'unsealed' };
  }
  const canonical = canonicalAuditJson(rawJson);
  let actual: string;
  try {
    actual = await sha256Hex(canonical);
  } catch {
    // An insecure origin may lack SubtleCrypto. A browser may also reject digest().
    return { status: 'unavailable' };
  }
  return { status: actual.toLowerCase() === expected.toLowerCase() ? 'verified' : 'mismatch', sha256: expected, actual };
}

export function formatSealSuffix(seal: SealVerification): string {
  if (seal.status === 'unavailable') return ' · Seal unchecked (WebCrypto unavailable)';
  if (seal.status === 'unsealed' || !seal.sha256) return ' · No valid SHA-256 seal';
  const short = seal.sha256.slice(0, 8);
  return seal.status === 'verified' ? ` · SHA-256 ${short}… ✓` : ` · SHA-256 ${short}… SEAL MISMATCH`;
}

export function formatSealCheckMessage(filename: string, seal: SealVerification): string {
  if (seal.status === 'unavailable') {
    return `Cannot verify ${filename} · WebCrypto unavailable. Retry on HTTPS or localhost.`;
  }
  if (seal.status === 'verified' && seal.sha256) {
    return `Verified ${filename} · SHA-256 ${seal.sha256.slice(0, 8)}… ✓ (0 bytes tampered)`;
  }
  if (seal.status === 'mismatch' && seal.sha256) {
    const got = seal.actual ? `, got ${seal.actual.slice(0, 8)}…` : '';
    return `TAMPER DETECTED in ${filename} · expected ${seal.sha256.slice(0, 8)}…${got}`;
  }
  return `No valid SHA-256 audit seal found in ${filename}`;
}
