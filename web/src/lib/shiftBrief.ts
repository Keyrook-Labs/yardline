/**
 * The shift operations brief: fetches the server's rollup and writes it as a Markdown morning handoff.
 * The server computes and redacts every figure. This file only words them, then redacts and escapes
 * each recorded string once more, because the file is meant to be forwarded.
 */
import { sentence } from '../components/DispatchBoard';
import { formatReading } from '../format';
import { consoleHeaders, getConsoleKey } from '../relayClient';
import { saveBlob } from './auditExport';

export type IncidentStatus = 'within_sla' | 'at_risk' | 'escalated' | 'on_call' | 'no_dispatch';

export interface ShiftDispatch {
  ticketId: string;
  rev: number;
  poNumber: string | null;
  corridor: string;
  /** Every milepost the ticket has held, oldest first. */
  mileposts: number[];
  direction: string;
  fault: string;
  reeferTempF: number | null;
  vendorName: string;
  certifiedTech: boolean;
  /** `awaiting_acceptance`, `accepted` or `declined`; absent on tickets booked before it was tracked. */
  vendorStatus?: string | null;
  /** Faults that need a second unit, which is not booked. */
  secondaryServices?: string[];
  etaMin: number;
  slaMinutes: number;
  /** Negative when the vendor is due after the deadline. */
  slaMarginMin: number;
  bookedInSec: number | null;
  baselineMin: number;
  minutesSaved: number;
  languages: string[];
  languageSwitches: number;
  risk: 'spoilage' | 'detention';
  valueProtectedUsd: number;
  valueAtRiskUsd: number;
  detentionAvoidedUsd: number;
}

export interface ShiftIncident {
  unitId: string;
  driverName: string;
  vehicle: string;
  cargo: string;
  loadValueUsd: number;
  spoilRisk: string;
  detentionUsdPerHour: number;
  status: IncidentStatus;
  live: boolean;
  /** Caller number masked by the server, e.g. "•••• 0123". */
  caller: string | null;
  simulated: boolean;
  escalation: { severity: string; reason: string } | null;
  /** Earlier tickets for this unit on the shift, not counted twice. */
  supersededTickets: number;
  dispatch: ShiftDispatch | null;
}

export interface ShiftSummary {
  schema: 'yardline.shift/v1';
  generatedAt: string;
  server: { version: string };
  window: { hours: number };
  assumptions: string[];
  totals: {
    dispatches: number;
    atRisk: number;
    bilingualHandoffs: number;
    slaMinutesSaved: number;
    loadValueProtectedUsd: number;
    loadValueAtRiskUsd: number;
    detentionAvoidedUsd: number;
    supervisorEscalations: number;
    unverifiedEscalations: number;
  };
  incidents: ShiftIncident[];
}

export const STATUS_LABEL: Record<IncidentStatus, string> = {
  within_sla: 'Within SLA',
  at_risk: 'At risk',
  escalated: 'Escalated, no vendor',
  on_call: 'On the line',
  no_dispatch: 'No dispatch this shift',
};

export function formatUsd(amount: number): string {
  return `$${Math.round(amount).toLocaleString('en-US')}`;
}

export function unitName(unitId: string): string {
  return unitId.replace(/^UNIT-/, 'Unit ');
}

/** "en-US", "es-US" -> "EN → ES". */
export function languageRoute(languages: string[]): string {
  return languages.map((l) => l.slice(0, 2).toUpperCase()).join(' → ');
}

export function milepostTrail(mileposts: number[], direction: string): string {
  return `${mileposts.map((mp) => `MP ${mp}`).join(' → ')} ${direction}`;
}

export const VENDOR_STATUS_LABEL: Record<string, string> = {
  awaiting_acceptance: 'awaiting acceptance',
  accepted: 'accepted',
  declined: 'declined',
};

export function marginText(marginMin: number, slaMinutes: number): string {
  return marginMin >= 0
    ? `${marginMin} min inside the ${slaMinutes}-min SLA`
    : `${-marginMin} min past the ${slaMinutes}-min SLA`;
}

/* The same patterns as server/audit.py, so nothing shaped like a number or key survives the export. */

/* Code points that render as nothing: controls other than tabs and line breaks, Unicode format characters
   (zero-width space, soft hyphen, byte order mark, bidi marks, tags) and the other default-ignorables. */
const INVISIBLE = /(?![\t\n\v\f\r])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/* No-break, thin and ideographic spaces read as a space, so they must separate digits like one. */
const ODD_SPACE = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;
/* Each SPLIT_ pattern is used on text with its invisible characters taken out. That can glue a word, or a
   second number, onto a match, so none of them lets a neighboring letter excuse it. */
const CREDENTIAL_SHAPES = String.raw`(?:(AC|SK|CA)(?=[A-Za-z]{0,64}[0-9])[A-Za-z0-9]{16,}|(sk-)[A-Za-z0-9_-]{8,}|(AIza)[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{4,1024})`;
const SPLIT_CREDENTIAL = new RegExp(CREDENTIAL_SHAPES, 'g');
const CREDENTIAL = new RegExp(`(?<![A-Za-z0-9])${CREDENTIAL_SHAPES}`, 'g');
const SPLIT_BEARER = /(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const BEARER = new RegExp(String.raw`\b${SPLIT_BEARER.source}`, 'gi');
const PHONE_SHAPES = String.raw`\+[0-9](?:[ ().-]{0,2}[0-9]){6,14}|(?:1[ .-])?\(?[0-9]{3}\)?[ .-]{0,2}[0-9]{3}[ .-]?[0-9]{4}|[0-9]{10,15}|[0-9]{3}-[0-9]{4}`;
const SPLIT_PHONE = new RegExp(String.raw`(?<![0-9])(?:${PHONE_SHAPES}|\+?[0-9]{10,})(?![0-9])`, 'g');
const PHONE = new RegExp(`(?<![A-Za-z0-9+])(?:${PHONE_SHAPES})(?![A-Za-z0-9])`, 'g');

type Replacer = (match: string, ...groups: (string | undefined)[]) => string;

/** `replace` as if `text` had no invisible characters. Those outside a match stay where they are. */
function across(text: string, pattern: RegExp, replace: Replacer): string {
  if (text.search(INVISIBLE) < 0) return text;
  let joined = '';
  const at: number[] = []; // Where each UTF-16 unit of `joined` sits in `text`.
  let index = 0;
  for (const char of text) {
    if (char.search(INVISIBLE) < 0) {
      joined += char;
      for (let unit = 0; unit < char.length; unit++) at.push(index + unit);
    }
    index += char.length;
  }
  let out = '';
  let done = 0;
  for (const match of joined.matchAll(pattern)) {
    out += text.slice(done, at[match.index]) + replace(match[0], ...match.slice(1));
    done = at[match.index + match[0].length - 1] + 1;
  }
  return out + text.slice(done);
}

/** One rule, across invisible characters and then as usual, so one can neither hide a match nor cost one. */
function mask(text: string, pattern: RegExp, split: RegExp, replace: Replacer): string {
  return across(text, split, replace).replace(pattern, replace);
}

/**
 * Masks Twilio and LLM credentials, and keeps only the last four digits of a phone number.
 * An invisible character hides neither: both rules also match across it, and it is dropped afterwards.
 */
export function redact(text: string): string {
  let out = text.replace(ODD_SPACE, ' ');
  out = mask(out, CREDENTIAL, SPLIT_CREDENTIAL, (_match, twilio, openai, google) => {
    const prefix = twilio ?? openai ?? google;
    return prefix ? `${prefix}••••` : '[redacted token]';
  });
  out = mask(out, BEARER, SPLIT_BEARER, (_match, scheme) => `${scheme} [redacted]`);
  out = mask(out, PHONE, SPLIT_PHONE, (match) => `•••• ${match.replace(/[^0-9]/g, '').slice(-4)}`);
  return out.replace(INVISIBLE, '');
}

/** One line of literal text: a recorded value can never open a table cell, link, tag or emphasis. */
export function escapeMarkdown(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>#|~]/g, '\\$&');
}

/** Every recorded string goes through here on its way into the file. */
const md = (value: string) => escapeMarkdown(redact(value));

/** "2026-12-29T05:18:29Z" -> "2026-12-29 05:18 UTC". */
export function utcStamp(iso: string): string {
  const match = iso.match(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d)/);
  return match ? `${match[1]} ${match[2]} UTC` : 'time unknown';
}

export function shiftBriefFilename(generatedAt: string): string {
  const day = generatedAt.match(/^\d{4}-\d\d-\d\d/)?.[0];
  return day ? `yardline-shift-brief-${day}.md` : 'yardline-shift-brief.md';
}

function followUps({ incidents, totals }: ShiftSummary): string[] {
  const lines: string[] = [];
  for (const incident of incidents) {
    const unit = md(unitName(incident.unitId));
    if (incident.escalation) {
      lines.push(`- ${unit}: supervisor escalation (${md(sentence(incident.escalation.severity))}), ${md(incident.escalation.reason)}.`);
    }
    if (incident.status === 'at_risk' && incident.dispatch) {
      const { vendorName, slaMarginMin, slaMinutes, valueAtRiskUsd } = incident.dispatch;
      const why = slaMarginMin < 0 ? marginText(slaMarginMin, slaMinutes) : 'no certified reefer technician';
      const value = valueAtRiskUsd ? `, ${formatUsd(valueAtRiskUsd)} load at risk` : '';
      lines.push(`- ${unit}: ${md(vendorName)} is booked but ${why}${value}.`);
    }
    if (incident.status === 'escalated') lines.push(`- ${unit}: no vendor is booked.`);
    const { dispatch } = incident;
    if (dispatch?.vendorStatus && dispatch.vendorStatus !== 'accepted') {
      const state = dispatch.vendorStatus === 'declined' ? 'has declined' : 'has not accepted yet';
      lines.push(`- ${unit}: ${md(dispatch.vendorName)} ${state}.`);
    }
    if (dispatch?.secondaryServices?.length) {
      lines.push(`- ${unit}: a second unit for the ${md(dispatch.secondaryServices.join(' and '))} is not booked.`);
    }
    if (incident.live) lines.push(`- ${unit}: a call was still on the line when this brief was made.`);
  }
  if (totals.unverifiedEscalations) {
    lines.push(`- Supervisor requests from callers who had not verified a PIN: ${totals.unverifiedEscalations}.`);
  }
  return lines.length ? lines : ['- Nothing open.'];
}

function incidentSection(incident: ShiftIncident): string[] {
  const status = STATUS_LABEL[incident.status] ?? incident.status;
  const heading = `### ${md(unitName(incident.unitId))} · ${md(incident.driverName)} · ${md(status)}`;
  const lines = [heading, ''];
  const d = incident.dispatch;
  if (d) {
    const po = d.poNumber ? ` · ${md(d.poNumber)}` : '';
    const temp = d.reeferTempF === null ? '' : ` · cargo ${formatReading(d.reeferTempF)}`;
    lines.push(
      `- Ticket: ${md(d.ticketId)} Rev ${d.rev}${po}`,
      `- Location: ${md(d.corridor)} ${md(milepostTrail(d.mileposts, d.direction))}`,
      `- Fault: ${md(sentence(d.fault))}${temp}`,
      `- Vendor: ${md(d.vendorName)} · ETA ${d.etaMin} min · ${marginText(d.slaMarginMin, d.slaMinutes)}`,
    );
    if (d.vendorStatus) lines.push(`- Vendor acceptance: ${md(VENDOR_STATUS_LABEL[d.vendorStatus] ?? d.vendorStatus)}`);
  }
  const outcome = !d || d.risk === 'detention' ? '' : d.valueAtRiskUsd ? ' · **at risk**' : ' · protected';
  const risk = d ? ` · ${d.risk} risk` : '';
  lines.push(
    `- Load: ${formatUsd(incident.loadValueUsd)} declared, ${md(incident.cargo)}${risk}${outcome}`,
    `- Spoil risk on the manifest: ${md(incident.spoilRisk)}`,
  );
  if (d) {
    const booked = d.bookedInSec === null ? '' : ` (booked ${d.bookedInSec} s after answer)`;
    lines.push(
      `- Time saved: ${d.minutesSaved} min against a ${d.baselineMin}-min manual baseline${booked}`,
      `- Detention avoided: ${formatUsd(d.detentionAvoidedUsd)} at ${formatUsd(incident.detentionUsdPerHour)}/h`,
      `- Language: ${md(languageRoute(d.languages))}, ${d.languageSwitches} mid-call switch${d.languageSwitches === 1 ? '' : 'es'}`,
    );
  }
  if (incident.escalation) {
    lines.push(`- Escalation: ${md(incident.escalation.reason)} (${md(sentence(incident.escalation.severity))})`);
  }
  if (incident.caller) lines.push(`- Caller: ${md(incident.caller)}`);
  else if (incident.simulated) lines.push('- Caller: browser simulator');
  if (incident.supersededTickets) {
    lines.push(`- Earlier tickets for this unit on the shift, not counted twice: ${incident.supersededTickets}`);
  }
  lines.push('');
  return lines;
}

export function formatShiftBrief(summary: ShiftSummary): string {
  const t = summary.totals;
  return [
    '# Yardline shift operations & ROI brief',
    '',
    `I-80 Nebraska fleet dispatch · last ${summary.window.hours} hours · generated ${utcStamp(summary.generatedAt)} · Yardline ${md(summary.server.version)}`,
    '',
    '## Shift totals',
    '',
    '| Measure | Value |',
    '| --- | ---: |',
    `| Dispatches resolved (vendor booked) | ${t.dispatches} |`,
    `| Cargo / cold-chain load value protected | ${formatUsd(t.loadValueProtectedUsd)} |`,
    `| Load value at risk | ${formatUsd(t.loadValueAtRiskUsd)} |`,
    `| SLA minutes saved vs manual dispatch | ${t.slaMinutesSaved} |`,
    `| EN↔ES mid-call handoffs, no interpreter hold | ${t.bilingualHandoffs} |`,
    `| Detention avoided | ${formatUsd(t.detentionAvoidedUsd)} |`,
    `| Supervisor escalations | ${t.supervisorEscalations} |`,
    '',
    '## Follow up',
    '',
    ...followUps(summary),
    '',
    '## Incidents',
    '',
    ...summary.incidents.flatMap(incidentSection),
    '## How the figures are computed',
    '',
    ...summary.assumptions.map((line) => `- ${md(line)}`),
    '',
    '_Modeled figures on synthetic demo data. No vendor has been contacted._',
    '',
  ].join('\n');
}

export type ShiftResult = { ok: true; summary: ShiftSummary } | { ok: false; message: string };

export async function fetchShiftSummary(key = getConsoleKey()): Promise<ShiftResult> {
  try {
    const res = await fetch('/api/shift/summary', { headers: { Accept: 'application/json', ...consoleHeaders(key) } });
    if (res.status === 401) {
      return { ok: false, message: 'The shift brief needs the operator console key. Save it under Protocol, then reopen.' };
    }
    if (!res.ok) return { ok: false, message: `The shift brief failed with status ${res.status}.` };
    const summary = (await res.json()) as ShiftSummary;
    if (summary?.schema !== 'yardline.shift/v1' || !Array.isArray(summary.incidents)) {
      return { ok: false, message: 'The server sent an unexpected shift summary.' };
    }
    return { ok: true, summary };
  } catch {
    return { ok: false, message: 'The dispatch server is unreachable.' };
  }
}

/** Saves the brief as a `.md` file and returns its name. */
export function saveShiftBrief(summary: ShiftSummary, save: (blob: Blob, filename: string) => void = saveBlob): string {
  const filename = shiftBriefFilename(summary.generatedAt);
  save(new Blob([formatShiftBrief(summary)], { type: 'text/markdown;charset=utf-8' }), filename);
  return filename;
}
