import type {
  ConsoleMessage,
  HandoffPacket,
  HandoffStatus,
  HealthResponse,
  LanguageCode,
  RelayDtmfFrame,
  RelayInboundFrame,
  RelayInterruptFrame,
  RelayOutboundFrame,
  RelayPromptFrame,
  RelaySetupFrame,
  ShiftInfo,
  StateSnapshot,
  TwilioTokenResponse,
  VendorOffer,
  VendorStatus,
  VoiceTelemetry,
} from './types';

/* ------------------------------------------------------------------ */
/* Session identity                                                    */
/* ------------------------------------------------------------------ */

export const SESSION_STORAGE_KEY = 'yardline.sessionId';
const SESSION_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;
/** The simulator's namespace: /ws/sim refuses any other ID, and Twilio never issues one. */
const SIM_PREFIX = 'SIM-';

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

function randomToken(length: number): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function createSessionId(): string {
  return `${SIM_PREFIX}${randomToken(8)}`;
}

export function isSimSessionId(id: string): boolean {
  return id.startsWith(SIM_PREFIX);
}

/** A Twilio WebRTC call is a real call, so the console watches it outside the simulator's namespace. */
export function createCallSessionId(): string {
  return `YL-CALL-${randomToken(8)}`;
}

/** Returns a sessionId that survives reloads; falls back to an ephemeral id if storage is blocked. */
export function getStableSessionId(store?: KeyValueStore | null, storageKey = SESSION_STORAGE_KEY): string {
  let storage: KeyValueStore | null = store ?? null;
  if (store === undefined) {
    try {
      storage = typeof localStorage !== 'undefined' ? localStorage : null;
    } catch {
      storage = null;
    }
  }
  try {
    const existing = storage?.getItem(storageKey);
    if (existing && SESSION_PATTERN.test(existing)) return existing;
    const fresh = createSessionId();
    storage?.setItem(storageKey, fresh);
    return fresh;
  } catch {
    return createSessionId();
  }
}

/* ------------------------------------------------------------------ */
/* Operator console key (optional, this tab only)                      */
/* ------------------------------------------------------------------ */

export const CONSOLE_KEY_STORAGE_KEY = 'yardline.consoleKey';
/** Selected by the server so browsers accept the console socket handshake. */
export const CONSOLE_SUBPROTOCOL = 'yardline';
/** RFC 7230 token characters: what a WebSocket subprotocol may carry. */
const KEY_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;

type KeyStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function tabStore(): KeyStore | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function isValidConsoleKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

export function getConsoleKey(store: KeyStore | null = tabStore()): string {
  try {
    const key = store?.getItem(CONSOLE_KEY_STORAGE_KEY) ?? '';
    return isValidConsoleKey(key) ? key : '';
  } catch {
    return '';
  }
}

/** Stores a key for this tab only; an empty or invalid key clears it. */
export function setConsoleKey(key: string, store: KeyStore | null = tabStore()): string {
  const value = key.trim();
  try {
    if (isValidConsoleKey(value)) store?.setItem(CONSOLE_KEY_STORAGE_KEY, value);
    else store?.removeItem(CONSOLE_KEY_STORAGE_KEY);
  } catch {
    /* storage blocked: the key is not kept */
  }
  return getConsoleKey(store);
}

export function consoleHeaders(key = getConsoleKey()): Record<string, string> {
  return key ? { 'X-Console-Api-Key': key } : {};
}

/** Browsers cannot set headers on a WebSocket upgrade, so the key rides in a subprotocol. */
export function consoleSubprotocols(key = getConsoleKey()): string[] {
  return key ? [CONSOLE_SUBPROTOCOL, `auth.${key}`] : [];
}

export function createSimCallSid(): string {
  return `${SIM_PREFIX}${randomToken(10)}`;
}

/* ------------------------------------------------------------------ */
/* ConversationRelay frame assembly and parsing                        */
/* ------------------------------------------------------------------ */

export function buildSetupFrame(sessionId: string, callSid = createSimCallSid(), language?: LanguageCode): RelaySetupFrame {
  return { type: 'setup', callSid, customParameters: { sessionId, ...(language ? { language } : {}) } };
}

export function buildPromptFrame(voicePrompt: string, lang: LanguageCode): RelayPromptFrame {
  return { type: 'prompt', voicePrompt: voicePrompt.trim(), lang, last: true };
}

export function buildDtmfFrame(digit: string): RelayDtmfFrame {
  if (!/^[0-9A-D*#]$/i.test(digit)) throw new Error(`Invalid DTMF digit: ${digit}`);
  return { type: 'dtmf', digit: digit.toUpperCase() };
}

export function buildInterruptFrame(utteranceUntilInterrupt: string, durationUntilInterruptMs: number): RelayInterruptFrame {
  return {
    type: 'interrupt',
    utteranceUntilInterrupt,
    durationUntilInterruptMs: Math.max(0, Math.round(durationUntilInterruptMs)),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return allowed.includes(v as T) ? (v as T) : null;
}

const HANDOFF_STATUSES: readonly HandoffStatus[] = [
  'announcing', 'bridging', 'answered', 'completed', 'unavailable', 'no_number', 'simulated', 'follow_up',
];

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** Normalizes ConversationRelay handoffData, which Twilio carries as a JSON string. */
export function parseHandoffData(raw: unknown): HandoffPacket | null {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(data)) return null;
  const inner = isRecord(data.handoffPacket) ? data.handoffPacket : data;
  return {
    ticketId: str(inner.ticketId),
    rev: num(inner.rev),
    unitId: str(inner.unitId),
    driverName: str(inner.driverName),
    corridor: str(inner.corridor),
    milepost: num(inner.milepost),
    direction: str(inner.direction),
    issueType: str(inner.issueType),
    vendorName: str(inner.vendorName),
    etaMin: num(inner.etaMin),
    severity: str(inner.severity) ?? 'UNSPECIFIED',
    reason: str(inner.reason) ?? str(data.reasonCode) ?? 'supervisor-handoff',
    summary: str(inner.summary) ?? '',
    toolCount: num(inner.toolCount) ?? 0,
    reeferTempF: num(inner.reeferTempF),
  };
}

function asLanguage(v: unknown): LanguageCode {
  return typeof v === 'string' && v.toLowerCase().startsWith('es') ? 'es-US' : 'en-US';
}

/** Parses an app->caller ConversationRelay frame; returns null for unknown or malformed frames. */
export function parseRelayFrame(raw: string): RelayInboundFrame | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;
  switch (data.type) {
    case 'text':
      return {
        type: 'text', token: typeof data.token === 'string' ? data.token : '', last: data.last === true,
        ...(data.idleReprompt === true ? { idleReprompt: true } : {}),
      };
    case 'language':
      return {
        type: 'language',
        ttsLanguage: asLanguage(data.ttsLanguage),
        transcriptionLanguage: asLanguage(data.transcriptionLanguage ?? data.ttsLanguage),
      };
    case 'end':
      return { type: 'end', handoffData: parseHandoffData(data.handoffData) };
    default:
      return null;
  }
}

/** The server ticket carries no status; a stored ticket is a booked dispatch. */
export function normalizeTicket(t: Record<string, unknown>): NonNullable<StateSnapshot['activeTicket']> {
  return {
    ticketId: String(t.ticketId ?? ''),
    rev: num(t.rev) ?? 1,
    unitId: String(t.unitId ?? ''),
    milepost: num(t.milepost) ?? 142,
    direction: String(t.direction ?? 'EB'),
    issueType: String(t.issueType ?? ''),
    vendorId: String(t.vendorId ?? ''),
    vendorName: String(t.vendorName ?? ''),
    etaMin: num(t.etaMin) ?? 0,
    priority: String(t.priority ?? 'STANDARD'),
    status: str(t.status) ?? 'DISPATCHED',
    poNumber: str(t.poNumber),
    slaMinutes: num(t.slaMinutes),
    openedAt: num(t.openedAt),
    dispatchedAt: num(t.dispatchedAt),
    reeferTempF: num(t.reeferTempF),
    vendorStatus: oneOf<VendorStatus>(t.vendorStatus, ['awaiting_acceptance', 'accepted', 'declined']),
    acceptedAt: num(t.acceptedAt),
    secondaryServices: Array.isArray(t.secondaryServices) ? t.secondaryServices.map(String) : [],
  };
}

function normalizeUnit(u: Record<string, unknown>): NonNullable<StateSnapshot['unit']> {
  return {
    unitId: String(u.unitId ?? ''),
    truckModel: String(u.truckModel ?? u.vehicle ?? ''),
    driverName: String(u.driverName ?? ''),
    cargo: String(u.cargo ?? ''),
    reeferTempF: num(u.reeferTempF),
    reeferAlarm: u.reeferAlarm === true,
    slaPriority: u.slaPriority === 'CRITICAL' ? 'CRITICAL' : 'STANDARD',
    corridor: String(u.corridor ?? 'I-80'),
    milepost: num(u.milepost) ?? 142,
    direction: String(u.direction ?? 'EB'),
  };
}

function normalizeVendor(item: unknown, assignedId: string | undefined): StateSnapshot['vendors'][number] {
  const v = (isRecord(item) ? item : {}) as Record<string, unknown>;
  const id = String(v.id ?? v.vendorId ?? '');
  const name = String(v.name ?? '');
  return {
    id,
    name,
    shortName: str(v.shortName) ?? name.split(/\s+/).slice(0, 2).join(' '),
    milepost: num(v.milepost) ?? 140,
    services: Array.isArray(v.services) ? v.services.map(String) : [],
    baseEtaMin: num(v.baseEtaMin) ?? 20,
    distanceMiles: num(v.distanceMiles) ?? 0,
    liveEtaMin: num(v.liveEtaMin) ?? 20,
    rating: num(v.rating) ?? 4.5,
    phone: String(v.phone ?? ''),
    selected: Boolean(v.selected) || assignedId === id,
  };
}

export function normalizeShifts(raw: unknown): ShiftInfo[] {
  const list = isRecord(raw) && Array.isArray(raw.shifts) ? raw.shifts : [];
  return list.filter(isRecord).map((item) => ({
    unit: normalizeUnit(item),
    vendors: (Array.isArray(item.vendors) ? item.vendors : []).map((v) => normalizeVendor(v, undefined)),
  }));
}

function normalizeSms(item: unknown, idx: number): StateSnapshot['smsLog'][number] {
  const s = (isRecord(item) ? item : {}) as Record<string, unknown>;
  return {
    id: (s.id ?? idx + 1) as string | number,
    ticketId: String(s.ticketId ?? ''),
    rev: num(s.rev) ?? 1,
    body: String(s.body ?? ''),
    status: String(s.status ?? 'simulated_sms'),
    createdAt: String(s.createdAt ?? s.created_at ?? ''),
    kind: str(s.kind) ?? 'dispatch',
  };
}

function normalizeOffer(item: unknown): VendorOffer {
  const o = (isRecord(item) ? item : {}) as Record<string, unknown>;
  return {
    ticketId: String(o.ticketId ?? ''),
    rev: num(o.rev) ?? 1,
    vendorId: String(o.vendorId ?? ''),
    vendorName: String(o.vendorName ?? ''),
    status: oneOf(o.status, ['awaiting_acceptance', 'accepted', 'declined', 'superseded']) ?? 'awaiting_acceptance',
    quotedEtaMin: num(o.quotedEtaMin) ?? 0,
    etaMin: num(o.etaMin),
    replyCode: str(o.replyCode),
    supersededByRev: num(o.supersededByRev),
    repliedVia: str(o.repliedVia),
    offeredAt: num(o.offeredAt),
    repliedAt: num(o.repliedAt),
  };
}

function normalizeVoiceTelemetry(raw: unknown): VoiceTelemetry | null {
  if (!isRecord(raw)) return null;
  const records = (value: unknown) => Array.isArray(value) ? value.filter(isRecord) : [];
  const summary = isRecord(raw.summary) ? raw.summary : {};
  const percentiles = (value: unknown) => {
    const metric = isRecord(value) ? value : {};
    return { samples: num(metric.samples) ?? 0, p50Ms: num(metric.p50Ms), p95Ms: num(metric.p95Ms) };
  };
  return {
    source: oneOf(raw.source, ['conversationRelay', 'simulator']),
    turns: records(raw.turns).flatMap((turn) => {
      const input = oneOf(turn.input, ['speech', 'keypad']);
      const outcome = oneOf(turn.outcome, ['completed', 'cancelled', 'failed']);
      const toolExecMs = num(turn.toolExecMs);
      const totalTurnMs = num(turn.totalTurnMs);
      if (!input || !outcome || toolExecMs === null || totalTurnMs === null) return [];
      return [{
        turnIndex: num(turn.turnIndex), input, outcome, toolExecMs, totalTurnMs,
        speechEndToFirstTokenMs: num(turn.speechEndToFirstTokenMs),
        toolSpans: records(turn.toolSpans).flatMap((span) => {
          const offsetMs = num(span.offsetMs);
          const durationMs = num(span.durationMs);
          return offsetMs === null || durationMs === null ? [] : [{ offsetMs, durationMs }];
        }),
      }];
    }),
    bargeIns: records(raw.bargeIns).flatMap((cutover) => {
      const bargeInCutoverMs = num(cutover.bargeInCutoverMs);
      return bargeInCutoverMs === null ? [] : [{ turnIndex: num(cutover.turnIndex), bargeInCutoverMs }];
    }),
    summary: {
      speechEndToFirstTokenMs: percentiles(summary.speechEndToFirstTokenMs),
      toolExecMs: percentiles(summary.toolExecMs),
      totalTurnMs: percentiles(summary.totalTurnMs),
      bargeInCutoverMs: percentiles(summary.bargeInCutoverMs),
    },
    revisionVoidRedispatchCount: num(raw.revisionVoidRedispatchCount) ?? 0,
    errorRecoveryCount: num(raw.errorRecoveryCount) ?? 0,
    silenceRepromptCount: num(raw.silenceRepromptCount) ?? 0,
    silenceReprompts: records(raw.silenceReprompts).flatMap((sample) => {
      const trigger = oneOf(sample.trigger, ['timer', 'simulator']);
      const context = oneOf(sample.context, ['unverified', 'verified', 'ticket']);
      const language = oneOf(sample.language, ['en-US', 'es-US']);
      const consecutiveCount = num(sample.consecutiveCount);
      return trigger && context && language && consecutiveCount !== null
        ? [{ trigger, context, language, consecutiveCount }] : [];
    }),
  };
}

export function normalizeSnapshot(raw: unknown): StateSnapshot {
  const data = (isRecord(raw) ? raw : {}) as Record<string, unknown>;
  const rawState = (isRecord(data.state) ? data.state : {}) as Record<string, unknown>;
  const rawUnit = isRecord(data.unit) ? data.unit : null;
  const activeTicket = isRecord(data.activeTicket) ? normalizeTicket(data.activeTicket) : null;
  const rawVendors = Array.isArray(data.vendors) ? data.vendors : [];
  const rawRevs = Array.isArray(data.revisions) ? data.revisions : [];
  const rawSms = Array.isArray(data.smsLog) ? data.smsLog : [];
  const rawTools = Array.isArray(data.toolCalls) ? data.toolCalls : [];
  const rawTurns = Array.isArray(data.transcripts) ? data.transcripts : [];
  const rawEvents = Array.isArray(data.protocolEvents) ? data.protocolEvents : [];

  const transcripts: StateSnapshot['transcripts'] = rawTurns.map((item, idx) => {
    const t = (isRecord(item) ? item : {}) as Record<string, unknown>;
    const tail = t.interrupted_tail ?? t.interruptedTail;
    const lat = t.latency_ms ?? t.latencyMs;
    const created = t.created_at ?? t.createdAt;
    return {
      id: (t.id ?? t.turnIndex ?? idx + 1) as string | number,
      role: t.role === 'user' ? 'user' : 'assistant',
      text: typeof t.text === 'string' ? t.text : '',
      interrupted_tail: typeof tail === 'string' && tail.length > 0 ? tail : null,
      language: typeof t.language === 'string' ? t.language : 'en-US',
      latency_ms: num(lat),
      created_at: typeof created === 'string' ? created : '',
    };
  });

  const protocolEvents: StateSnapshot['protocolEvents'] = rawEvents.map((item, idx) => {
    const ev = (isRecord(item) ? item : {}) as Record<string, unknown>;
    const frameType = String(ev.frame_type ?? ev.frameType ?? ev.type ?? 'event');
    const payload = (isRecord(ev.payload) ? ev.payload : isRecord(ev.data) ? ev.data : {}) as Record<string, unknown>;
    const inferredDir =
      ev.direction === 'inbound' || ev.direction === 'outbound'
        ? ev.direction
        : ['prompt', 'dtmf', 'interrupt', 'rollback', 'setup', 'error'].includes(frameType)
        ? 'inbound'
        : 'outbound';
    return {
      id: (ev.id ?? idx + 1) as string | number,
      direction: inferredDir,
      frame_type: frameType,
      payload,
      created_at: String(ev.created_at ?? ev.createdAt ?? ''),
    };
  });

  const rawLat = (isRecord(data.latency) ? data.latency : {}) as Record<string, unknown>;
  const turnLats = transcripts.map((t) => t.latency_ms).filter((v): v is number => v !== null);
  const lastTtftMs = num(rawLat.lastTtftMs) ?? num(rawLat.ttftMs) ?? (turnLats.length ? turnLats[turnLats.length - 1] : null);
  const averageTtftMs =
    num(rawLat.averageTtftMs) ??
    (turnLats.length ? Math.round((turnLats.reduce((a, b) => a + b, 0) / turnLats.length) * 10) / 10 : lastTtftMs);
  const samples = num(rawLat.samples) ?? (turnLats.length || (lastTtftMs !== null ? 1 : 0));

  return {
    sessionId: String(data.sessionId ?? ''),
    active: Boolean(data.active),
    partialPrompt: str(data.partialPrompt),
    state: {
      verified: Boolean(rawState.verified),
      driverName: str(rawState.driverName),
      unitId: str(rawState.unitId),
      language: asLanguage(rawState.language),
      milepost: num(rawState.milepost) ?? 142,
      direction: rawState.direction === 'WB' ? 'WB' : 'EB',
      issueType: str(rawState.issueType),
      callCount: num(rawState.callCount) ?? 0,
      interruptionCount: num(rawState.interruptionCount) ?? 0,
      handoffTriggered: Boolean(rawState.handoffTriggered),
      pinDigitsEntered: num(rawState.pin_digits_entered) ?? 0,
      pinAttemptsRemaining: num(rawState.pinAttemptsRemaining) ?? 5,
      pinLockedUntil: num(rawState.pinLockedUntil),
      pinMethod: rawState.pinMethod === 'keypad' || rawState.pinMethod === 'voice' ? rawState.pinMethod : null,
      verifiedAt: num(rawState.verifiedAt),
      locationReported: rawState.locationReported === true,
      reeferTempF: num(rawState.reeferTempF),
      reeferAlarm: rawState.reeferAlarm === true,
    },
    unit: rawUnit ? normalizeUnit(rawUnit) : null,
    vendors: rawVendors.map((item) => normalizeVendor(item, activeTicket?.vendorId)),
    activeTicket,
    revisions: rawRevs.map((item, idx) => {
      const r = (isRecord(item) ? item : {}) as Record<string, unknown>;
      return {
        id: (r.id ?? `${r.ticketId ?? 'rev'}-${r.rev ?? idx}`) as string | number,
        ticketId: String(r.ticketId ?? ''),
        rev: num(r.rev) ?? idx + 1,
        changes: Array.isArray(r.changes) ? r.changes.map(String) : [],
        createdAt: String(r.createdAt ?? r.created_at ?? ''),
        snapshot: isRecord(r.snapshot) ? normalizeTicket(r.snapshot) : null,
      };
    }),
    smsLog: rawSms.map(normalizeSms),
    toolCalls: rawTools.map((item, idx) => {
      const tc = (isRecord(item) ? item : {}) as Record<string, unknown>;
      return {
        id: (tc.id ?? idx + 1) as string | number,
        name: String(tc.name ?? ''),
        args: (isRecord(tc.args) ? tc.args : {}) as Record<string, unknown>,
        result: (isRecord(tc.result) ? tc.result : {}) as Record<string, unknown>,
        status: String(tc.status ?? 'ok'),
        latencyMs: num(tc.latencyMs ?? tc.latency_ms) ?? 0,
        createdAt: String(tc.createdAt ?? tc.created_at ?? ''),
      };
    }),
    transcripts,
    protocolEvents,
    handoffPacket: isRecord(data.handoffPacket) ? parseHandoffData(data.handoffPacket) : null,
    latency: { samples, lastTtftMs, averageTtftMs },
    voiceTelemetry: normalizeVoiceTelemetry(data.voiceTelemetry),
    hmacVerified: data.hmacVerified === true,
    vendorOffers: (Array.isArray(data.vendorOffers) ? data.vendorOffers : []).map(normalizeOffer),
    vendorMessages: (Array.isArray(data.vendorMessages) ? data.vendorMessages : []).map(normalizeSms),
    vendorPhoneRegistered: data.vendorPhoneRegistered === true,
    handoffStatus: oneOf<HandoffStatus>(data.handoffStatus, HANDOFF_STATUSES),
  };
}

export function parseConsoleMessage(raw: string): ConsoleMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;
  if (data.type === 'live') {
    const snapshot = isRecord(data.snapshot) ? normalizeSnapshot(data.snapshot) : null;
    return { type: 'live', snapshot, caller: str(data.caller) };
  }
  if (data.type === 'state' && isRecord(data.snapshot)) {
    return { type: 'state', snapshot: normalizeSnapshot(data.snapshot) };
  }
  if (typeof data.sessionId === 'string' && isRecord(data.state)) {
    return { type: 'state', snapshot: normalizeSnapshot(data) };
  }
  if (data.type === 'tool' && isRecord(data.toolCall)) return data as unknown as ConsoleMessage;
  if (data.type === 'rollback' && isRecord(data.rollback)) return data as unknown as ConsoleMessage;
  if (data.type === 'protocol' && isRecord(data.event)) return data as unknown as ConsoleMessage;
  return null;
}

/* ------------------------------------------------------------------ */
/* URLs and REST helpers                                               */
/* ------------------------------------------------------------------ */

export function wsUrl(path: string, loc: Pick<Location, 'protocol' | 'host'> = window.location): string {
  const scheme = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${loc.host}${path.startsWith('/') ? path : `/${path}`}`;
}

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { Accept: 'application/json', ...(init?.headers ?? {}) } });
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { detail?: unknown; error?: unknown };
      detail = String(body.detail ?? body.error ?? '');
    } catch {
      detail = res.statusText;
    }
    throw new Error(`${res.status} ${detail}`.trim());
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export const api = {
  health: () => getJson<HealthResponse>('/api/health'),
  state: (sessionId: string) =>
    getJson<unknown>(`/api/state/${enc(sessionId)}`, { headers: consoleHeaders() }).then(normalizeSnapshot),
  reset: (sessionId: string) =>
    getJson<unknown>(`/api/session/${enc(sessionId)}/reset`, { method: 'POST', headers: consoleHeaders() }).then(
      normalizeSnapshot,
    ),
  shifts: () => getJson<unknown>('/api/shifts', { headers: consoleHeaders() }).then(normalizeShifts),
  /** The simulator's stand-in for the vendor's text. */
  vendorReply: (sessionId: string, decision: 'accept' | 'decline', etaMin?: number) =>
    getJson<{ outcome: string; snapshot: unknown }>(`/api/session/${enc(sessionId)}/vendor-reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...consoleHeaders() },
      body: JSON.stringify({ decision, ...(etaMin ? { etaMin } : {}) }),
    }).then((r) => ({ outcome: r.outcome, snapshot: normalizeSnapshot(r.snapshot) })),
  twilioToken: () => getJson<TwilioTokenResponse>('/api/twilio/token', { headers: consoleHeaders() }),
  outbound: (to: string, key?: string) =>
    getJson<Record<string, unknown>>('/api/call/outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Outbound-Api-Key': key, 'X-Outbound-Key': key } : {}) },
      body: JSON.stringify({ to }),
    }),
};

export const E164_PATTERN = /^\+1\d{10}$/;

/* ------------------------------------------------------------------ */
/* ConversationRelay simulator socket (/ws/sim)                        */
/* ------------------------------------------------------------------ */

export interface RelayHandlers {
  onFrame: (frame: RelayInboundFrame) => void;
  onStatus: (status: 'connecting' | 'open' | 'closed') => void;
  onSent?: (frame: Record<string, unknown>) => void;
}

export class RelayClient {
  private ws: WebSocket | null = null;
  readonly callSid = createSimCallSid();

  constructor(
    private readonly sessionId: string,
    private readonly handlers: RelayHandlers,
    /** The driver's language, sent in the setup frame so the greeting uses it. */
    private readonly language?: LanguageCode,
  ) {}

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    if (this.ws) return;
    this.handlers.onStatus('connecting');
    const url = wsUrl('/ws/sim');
    const protocols = consoleSubprotocols();
    const ws = protocols.length ? new WebSocket(url, protocols) : new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.send(buildSetupFrame(this.sessionId, this.callSid, this.language));
      this.handlers.onStatus('open');
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return;
      const frame = parseRelayFrame(ev.data);
      if (frame) this.handlers.onFrame(frame);
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.handlers.onStatus('closed');
    };
    ws.onerror = () => ws.close();
  }

  private send(frame: RelayOutboundFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    this.handlers.onSent?.({ ...frame });
    return true;
  }

  prompt(text: string, lang: LanguageCode): boolean {
    return text.trim() ? this.send(buildPromptFrame(text, lang)) : false;
  }

  dtmf(digit: string): boolean {
    return this.send(buildDtmfFrame(digit));
  }

  interrupt(utterance: string, durationMs: number): boolean {
    return this.send(buildInterruptFrame(utterance, durationMs));
  }

  sendError(description = 'Simulated STT line dropout', code = 64101): boolean {
    return this.send({ type: 'error', description, code });
  }

  simulateSilenceTimeout(): boolean {
    return this.send({ type: 'info', event: 'silence_timeout' });
  }

  sendPartialPrompt(voicePrompt: string, lang: LanguageCode = 'en-US'): boolean {
    return this.send({ type: 'prompt', voicePrompt, lang, last: false });
  }

  close(): void {
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close(1000, 'caller hung up');
    this.handlers.onStatus('closed');
  }
}

/* ------------------------------------------------------------------ */
/* Live console socket (/ws/console/{sessionId})                       */
/* ------------------------------------------------------------------ */

export interface ConsoleHandlers {
  onMessage: (msg: ConsoleMessage) => void;
  onStatus: (status: 'connecting' | 'open' | 'closed') => void;
}

export class ConsoleLiveClient {
  private ws: WebSocket | null = null;
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly sessionId: string,
    private readonly handlers: ConsoleHandlers,
    private readonly path = `/ws/console/${encodeURIComponent(sessionId)}`,
  ) {}

  /** "Watch Live Calls": follows the newest phone call, whatever its session ID. */
  static live(handlers: ConsoleHandlers): ConsoleLiveClient {
    return new ConsoleLiveClient('live', handlers, '/ws/live');
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  private open(): void {
    if (this.stopped) return;
    this.handlers.onStatus('connecting');
    const url = wsUrl(this.path);
    const protocols = consoleSubprotocols();
    const ws = protocols.length ? new WebSocket(url, protocols) : new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.handlers.onStatus('open');
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return;
      const msg = parseConsoleMessage(ev.data);
      if (msg) this.handlers.onMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.handlers.onStatus('closed');
      if (this.stopped) return;
      const delay = Math.min(8000, 500 * 2 ** this.retry);
      this.retry += 1;
      this.retryTimer = setTimeout(() => this.open(), delay);
    };
    ws.onerror = () => ws.close();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const ws = this.ws;
    this.ws = null;
    // Closing a socket that is still connecting logs a browser warning, so let it open first.
    if (ws && ws.readyState === WebSocket.CONNECTING) ws.onopen = () => ws.close();
    else ws?.close();
  }
}

/* ------------------------------------------------------------------ */
/* Twilio Voice JS SDK (WebRTC) line                                   */
/* ------------------------------------------------------------------ */

export type TwilioLineStatus = 'unavailable' | 'ready' | 'connecting' | 'live' | 'error';

type TwilioDevice = import('@twilio/voice-sdk').Device;
type TwilioCall = import('@twilio/voice-sdk').Call;

export class TwilioVoiceLine {
  private device: TwilioDevice | null = null;
  private call: TwilioCall | null = null;

  constructor(private readonly onStatus: (status: TwilioLineStatus, detail?: string) => void) {}

  /** Places a WebRTC call into the Yardline TwiML app, tagged with the console sessionId. */
  async connect(sessionId: string): Promise<void> {
    this.onStatus('connecting');
    try {
      const token = await api.twilioToken();
      if (!token.configured || !token.token) {
        this.onStatus('unavailable');
        return;
      }
      const { Device } = await import('@twilio/voice-sdk');
      if (!this.device) {
        this.device = new Device(token.token, { closeProtection: true, logLevel: 'error' });
        this.device.on('tokenWillExpire', () => {
          void api.twilioToken().then((t) => t.token && this.device?.updateToken(t.token));
        });
      } else {
        this.device.updateToken(token.token);
      }
      const call = await this.device.connect({ params: { sessionId } });
      this.call = call;
      call.on('accept', () => this.onStatus('live'));
      call.on('disconnect', () => {
        this.call = null;
        this.onStatus('ready');
      });
      call.on('cancel', () => {
        this.call = null;
        this.onStatus('ready');
      });
      call.on('error', (err: { message?: string }) => this.onStatus('error', err.message));
    } catch (err) {
      this.onStatus('error', err instanceof Error ? err.message : 'Twilio connect failed');
    }
  }

  sendDigits(digits: string): void {
    this.call?.sendDigits(digits);
  }

  get isLive(): boolean {
    return this.call !== null;
  }

  hangup(): void {
    this.call?.disconnect();
    this.call = null;
  }

  destroy(): void {
    this.hangup();
    this.device?.destroy();
    this.device = null;
  }
}
