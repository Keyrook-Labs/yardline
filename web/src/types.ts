// Wire contract shared with the Yardline server (server/).

export type LanguageCode = 'en-US' | 'es-US';
/** A booking is an offer until the vendor accepts that revision. */
export type VendorStatus = 'awaiting_acceptance' | 'accepted' | 'declined';
export type OfferStatus = VendorStatus | 'superseded';
/** Where the warm transfer stands. `answered` means the supervisor's phone picked up. */
export type HandoffStatus =
  | 'announcing'
  | 'bridging'
  | 'answered'
  | 'completed'
  | 'unavailable'
  | 'no_number'
  | 'simulated'
  | 'follow_up';
export type Direction = 'EB' | 'WB';
export type SlaPriority = 'CRITICAL' | 'STANDARD';

export interface HealthResponse {
  status: 'ok' | string;
  twilioConfigured: boolean;
  voiceSdkConfigured: boolean;
  outboundEnabled: boolean;
  smsEnabled: boolean;
  phoneNumber: string | null;
  llmProvider: string;
  activeCalls: number;
  version: string;
  /** True when Twilio upgrades must be signed; the server then refuses the simulator on /ws/sim. */
  signatureEnforced?: boolean;
}

export interface CallState {
  verified: boolean;
  driverName: string | null;
  unitId: string | null;
  language: LanguageCode;
  milepost: number;
  direction: Direction;
  issueType: string | null;
  callCount: number;
  interruptionCount: number;
  handoffTriggered: boolean;
  /** Keypad digits received toward a PIN. The digits themselves never leave the server. */
  pinDigitsEntered: number;
  /** Failed PINs left before a lockout (server allows 5 in a row). */
  pinAttemptsRemaining: number;
  /** Epoch seconds when a PIN lockout ends; null when not locked. */
  pinLockedUntil: number | null;
  /** How the PIN arrived, and when it verified (epoch seconds). */
  pinMethod: 'keypad' | 'voice' | null;
  verifiedAt: number | null;
  /** The driver named a milepost on this call. */
  locationReported: boolean;
  /** Latest reefer reading in °F, from telematics or the driver. */
  reeferTempF: number | null;
  /** The reefer alarm is on, per telematics or the driver. Only certified technicians are booked. */
  reeferAlarm: boolean;
}

export interface FleetUnit {
  unitId: string;
  truckModel: string;
  driverName: string;
  cargo: string;
  reeferTempF: number | null;
  reeferAlarm: boolean;
  slaPriority: SlaPriority;
  corridor: string;
  milepost: number;
  direction: string;
}

export interface Vendor {
  id: string;
  name: string;
  /** Map label that always fits a callout plate, e.g. "Prairie Rapid". */
  shortName: string;
  milepost: number;
  services: string[];
  baseEtaMin: number;
  distanceMiles: number;
  liveEtaMin: number;
  rating: number;
  phone: string;
  selected?: boolean;
}

export interface DispatchTicket {
  ticketId: string;
  rev: number;
  unitId: string;
  milepost: number;
  direction: string;
  issueType: string;
  vendorId: string;
  vendorName: string;
  etaMin: number;
  priority: string;
  status: string;
  poNumber: string | null;
  slaMinutes: number | null;
  /** Epoch seconds: first booking (starts the SLA clock) and latest booking. */
  openedAt: number | null;
  dispatchedAt: number | null;
  reeferTempF: number | null;
  vendorStatus: VendorStatus | null;
  /** Epoch seconds; the vendor's ETA runs from here. */
  acceptedAt: number | null;
  /** Faults the booked vendor cannot fix. A second unit is needed; none is booked. */
  secondaryServices: string[];
}

export interface TicketRevision {
  id: string | number;
  ticketId: string;
  rev: number;
  changes: string[];
  createdAt: string;
  /** The ticket as it stood after this revision. */
  snapshot: DispatchTicket | null;
}

export interface SmsRecord {
  id: string | number;
  ticketId: string;
  rev: number;
  body: string;
  status: string;
  createdAt: string;
  /** `dispatch` for the card, or the follow-up: `accepted`, `declined`, `offer`, `cancel`. */
  kind: string;
}

export interface VendorOffer {
  ticketId: string;
  rev: number;
  vendorId: string;
  vendorName: string;
  status: OfferStatus;
  quotedEtaMin: number;
  etaMin: number | null;
  /** The code an unregistered phone must quote; null when a vendor phone is registered. */
  replyCode: string | null;
  supersededByRev: number | null;
  repliedVia: string | null;
  offeredAt: number | null;
  repliedAt: number | null;
}

export interface ToolCall {
  id: string | number;
  name: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  status: string;
  latencyMs: number;
  createdAt: string;
}

export interface TranscriptEntry {
  id: string | number;
  role: 'user' | 'assistant';
  text: string;
  interrupted_tail: string | null;
  language: string;
  latency_ms: number | null;
  created_at: string;
}

export interface ProtocolEvent {
  id: string | number;
  direction: 'inbound' | 'outbound';
  frame_type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface HandoffPacket {
  ticketId: string | null;
  rev: number | null;
  unitId: string | null;
  driverName: string | null;
  corridor: string | null;
  milepost: number | null;
  direction: string | null;
  issueType: string | null;
  vendorName: string | null;
  etaMin: number | null;
  severity: string;
  reason: string;
  summary: string;
  toolCount: number;
  reeferTempF: number | null;
}

export interface LatencyStats {
  samples: number;
  lastTtftMs: number | null;
  averageTtftMs: number | null;
}

export type VoiceMetric = 'speechEndToFirstTokenMs' | 'toolExecMs' | 'totalTurnMs' | 'bargeInCutoverMs';

export interface VoicePercentiles {
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface VoiceTelemetry {
  source: 'conversationRelay' | 'simulator' | null;
  turns: {
    turnIndex: number | null;
    input: 'speech' | 'keypad';
    outcome: 'completed' | 'cancelled' | 'failed';
    speechEndToFirstTokenMs: number | null;
    toolExecMs: number;
    totalTurnMs: number;
    toolSpans: { offsetMs: number; durationMs: number }[];
  }[];
  bargeIns: { turnIndex: number | null; bargeInCutoverMs: number }[];
  summary: Record<VoiceMetric, VoicePercentiles>;
  revisionVoidRedispatchCount: number;
  errorRecoveryCount?: number;
  errorRecoveries?: { code: number | null; reason: string; recoveryMs: number }[];
  silenceRepromptCount: number;
  silenceReprompts: {
    trigger: 'timer' | 'simulator';
    context: 'unverified' | 'verified' | 'ticket';
    language: LanguageCode;
    consecutiveCount: number;
  }[];
}

export interface StateSnapshot {
  sessionId: string;
  active: boolean;
  partialPrompt: string | null;
  state: CallState;
  unit: FleetUnit | null;
  vendors: Vendor[];
  activeTicket: DispatchTicket | null;
  revisions: TicketRevision[];
  smsLog: SmsRecord[];
  toolCalls: ToolCall[];
  transcripts: TranscriptEntry[];
  protocolEvents: ProtocolEvent[];
  handoffPacket: HandoffPacket | null;
  latency: LatencyStats;
  voiceTelemetry: VoiceTelemetry | null;
  /** The call's relay socket passed X-Twilio-Signature verification. */
  hmacVerified: boolean;
  vendorOffers: VendorOffer[];
  /** Offers and cancellations texted (or, without a vendor phone, only recorded) to vendors. */
  vendorMessages: SmsRecord[];
  vendorPhoneRegistered: boolean;
  handoffStatus: HandoffStatus | null;
}

/** One demo shift as `/api/shifts` describes it. */
export interface ShiftInfo {
  unit: FleetUnit;
  vendors: Vendor[];
}

export interface TwilioTokenResponse {
  configured: boolean;
  token?: string;
  identity?: string;
}

/** Barge-in rollback notice pushed on the console socket. */
export interface RollbackNotice {
  utteranceUntilInterrupt?: string;
  interruptedTail?: string | null;
  durationUntilInterruptMs?: number;
  transcriptId?: string | number;
  [key: string]: unknown;
}

export type ConsoleMessage =
  | { type: 'state'; snapshot: StateSnapshot }
  | { type: 'live'; snapshot: StateSnapshot | null; caller: string | null }
  | { type: 'tool'; toolCall: ToolCall }
  | { type: 'rollback'; rollback: RollbackNotice }
  | { type: 'protocol'; event: ProtocolEvent };

// ConversationRelay frames sent by the caller side (Twilio -> app).
export interface RelaySetupFrame {
  type: 'setup';
  callSid: string;
  customParameters: { sessionId: string; language?: LanguageCode };
}
export interface RelayPromptFrame {
  type: 'prompt';
  voicePrompt: string;
  lang: LanguageCode;
  last: boolean;
}
export interface RelayDtmfFrame {
  type: 'dtmf';
  digit: string;
}
export interface RelayInterruptFrame {
  type: 'interrupt';
  utteranceUntilInterrupt: string;
  durationUntilInterruptMs: number;
}
export type RelayOutboundFrame = RelaySetupFrame | RelayPromptFrame | RelayDtmfFrame | RelayInterruptFrame
  | { type: 'error'; description: string; code: number }
  | { type: 'info'; event: 'silence_timeout' };

// ConversationRelay frames sent by the app (app -> Twilio).
export interface RelayTextFrame {
  type: 'text';
  token: string;
  last: boolean;
  /** First token of a simulator check-in, which can follow an interrupted reply. */
  idleReprompt?: true;
}
export interface RelayLanguageFrame {
  type: 'language';
  ttsLanguage: LanguageCode;
  transcriptionLanguage: LanguageCode;
}
export interface RelayEndFrame {
  type: 'end';
  handoffData: HandoffPacket | null;
}
export type RelayInboundFrame = RelayTextFrame | RelayLanguageFrame | RelayEndFrame;

export type AudioPhase = 'idle' | 'ringing' | 'listening' | 'thinking' | 'speaking' | 'interrupted';
export type DockTab = 'dispatch' | 'transcript' | 'tools';
export type LinkStatus = 'idle' | 'connecting' | 'open' | 'closed';
