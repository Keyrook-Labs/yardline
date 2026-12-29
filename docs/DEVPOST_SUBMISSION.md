# Devpost submission: Yardline

Replace every `<…>` before submitting. The official [rules page](https://twilio.devpost.com/rules) could not be fetched while writing this, so the field list comes from a [third-party summary](https://earnkit.com/programs/twilio-voice-ai-hackathon-2026). Check the labels against the live form.

## Project name

Yardline

## Elevator pitch

A voice dispatcher for stranded truckers: verify by PIN, book roadside help, correct it mid-sentence in English or Spanish, and hand off to a supervisor who is already briefed.

## Story

**Quick look without a phone:** run the README quickstart and open `http://localhost:8092/?demo=1` (`UNIT-418`) or `http://localhost:8092/?demo=2` (`UNIT-205`), or use the **Unit 418 / Unit 205** shift switcher and **Demo Call**. Each plays a guided call through the real ConversationRelay WebSocket handler: PIN verification, dispatch, a mid-sentence bilingual barge-in that updates the ticket to revision 2 (including certified ThermoKing specialist swap when cold-chain cargo climbs past 40°F on `UNIT-205`), a 4-step workflow ribbon with live SLA countdown, a **Cold-Chain & SLA Impact** summary, a printable A4 bilingual **Work order** sheet, the supervisor whisper brief, and a redacted audit log under **Protocol → Export Audit Log (.json)**. Run both, then open **Shift brief** and **Export Shift Brief (.md)**. It needs the local simulator, so it is disabled on a deployment that enforces Twilio signatures.

### Inspiration

A driver on the shoulder of an interstate has their hands full and can't fill in a form. With a refrigerated load of pharmaceuticals, every wrong detail costs time. A phone call is the interface they already have.

### What it does

Call Yardline and enter a PIN. It identifies the truck and cargo, takes the problem and milepost, ranks roadside vendors by capability and ETA, opens a ticket and texts a dispatch card. Interrupt it with a correction, in English or Spanish, and it amends the same ticket to revision 2, records what changed, and texts the new card. Say there is smoke and it transfers you to a supervisor, who hears a private briefing before the two of you are connected. A web console shows the map, ticket diffs, transcript and tool audit live, and a shift brief rolls the incidents up for the fleet VP.

New in v2.5:

- **Redaction that reads through invisible characters.** A zero-width space, soft hyphen or byte order mark inside a phone number or API key no longer hides it from the audit export or the shift brief. Spanish driver text comes through unchanged.
- **The whole story in one take.** The demo script runs both breakdowns, the $308,000 shift brief, the audit export and the A4 work order in under 3 minutes.

New in v2.4:

- **Shift operations and ROI brief.** One screen and one Markdown export for the morning handoff: each unit's SLA status and escalations, dispatches resolved, EN↔ES mid-call handoffs, SLA minutes saved and cargo value protected. In the demo's synthetic model, the two calls protect $308,000 of declared load value ($240,000 pharma, $68,000 dairy and produce) and save 38 minutes against an assumed 15-minute manual booking (plus 5 minutes of interpreter hold). Phone numbers keep their last four digits and keys are masked.
- **Simulator isolation.** The browser simulator has its own WebSocket that accepts only `SIM-` IDs, ignores caller numbers and cannot claim a phone or WebRTC call.

New in v2.3:

- **Redacted audit export.** One JSON file (`yardline.audit/v1`) holds every ConversationRelay frame with its timing, the tool calls with latencies, the Rev 1 → Rev 2 diff, the SMS cards and the supervisor whisper brief. The server masks PINs, phone numbers and API keys before the file leaves it.
- **Cold-chain impact on the work order.** In the demo's synthetic fleet model, the Unit 418 correction cuts the ETA from 59 to 19 minutes (40 saved). The Unit 205 `+42°F` alarm gets a certified ThermoKing technician 13 minutes inside the 45-minute cold-chain SLA.

### How we built it

- Twilio ConversationRelay for speech, DTMF, barge-in and language switching.
- `<Connect action>` with `handoffData`, then `<Dial><Number url>` for the supervisor briefing.
- Twilio SMS API for dispatch cards, and HMAC-SHA1 signature checks on webhooks and the relay WebSocket.
- A FastAPI orchestrator with six audited tools. Deterministic Python rules decide which tool runs.
- A streaming LLM (OpenAI, Anthropic or Gemini) rephrases short server-written prompts. Dispatch facts are spoken verbatim. A mock mode runs without keys.
- A server-side redaction module builds the audit export. Impact and shift figures are plain arithmetic over recorded tickets and events, not model output.
- The browser simulator runs on its own WebSocket, separated from Twilio's by ID namespace.
- SQLite in WAL mode for tickets, revisions, audit logs and rate limits. React console.

### Challenges we ran into

- After an interruption, the log must reflect what the driver heard. We keep the heard prefix and mark the unspoken tail.
- A correction must amend the ticket without duplicating it or its SMS. Revisions are written atomically, and SMS is unique per revision.
- A model should not invent an ETA or a vendor. We kept tool choice and dispatch facts out of its hands.
- A supervisor needs context that the caller shouldn't have to hear. The briefing plays on the supervisor's leg only.
- A zero-width space inside a phone number or key slipped it past the redaction patterns. Just stripping such characters would have opened a second hole by welding numbers onto neighboring words, so each rule reads the text both ways.
- A browser test client must never touch a real call. We gave the simulator its own socket and a namespace Twilio never issues.
- An ROI number is only useful if it can be checked. Every figure in the shift brief comes with the rule that produced it.

### Accomplishments we're proud of

One phone call covers verification, dispatch, a bilingual correction, a printable A4 bilingual work order, and a briefed handoff across two distinct I-80 Nebraska breakdown scenarios (`UNIT-418` tire/reefer & `UNIT-205` cold-chain ThermoKing escalation). 371 automated tests (193 pytest, 178 Vitest) cover signatures, barge-in, redaction, the audit export, revisions, cold-chain vendor certification and SLA math, handoff, work order sheets, both guided replays, the shift rollup and its Markdown, and simulator isolation.

### What we learned

For dispatch, predictable behavior matters more than open-ended conversation. Voice needs its own state rules: what was said, what was heard and what was committed can all differ.

### What's next

Real fleet telematics and vendor APIs, per-driver credentials, a persistent PIN lockout shared across instances, ticket closing, and shared call state for more than one instance.

### Current limits

The fleet, PINs, vendors and load manifests are demo data, and the manual dispatch baseline is an assumption, so the impact and shift figures are modeled, not measured. No vendor is actually contacted: the SMS goes to the driver. Audit wire frames are held in memory and audit redaction is pattern-based. Five wrong PINs lock PIN entry for 60 seconds, tracked in memory per caller number. Run it as a single instance.

## Built with

`twilio` `conversationrelay` `twilio-sms` `twilio-voice-sdk` `python` `fastapi` `websockets` `sqlite` `react` `typescript` `vite` `openai` `anthropic` `gemini` `docker`

## Form fields

| Field | Answer |
| --- | --- |
| Track | Track 1: The Voice AI Agent |
| Code repository | `https://github.com/Keyrook-Labs/yardline` (MIT license, `LICENSE` at root) |
| Demo video | `<public YouTube URL, under 3 minutes>` |
| Phone number for judges | `<+1 number>` |
| Testing instructions | Call `<+1 number>` (or run locally and open `http://localhost:8092/?demo=1` for UNIT-418 and `/?demo=2` for UNIT-205). Press `4812` (UNIT-418, Marco Ruiz, I-80 MP 142 EB) or `7390` (UNIT-205, Elena Morales, Spanish-first I-80 MP 184 WB reefer alarm `+38°F -> +42°F`). Interrupt mid-sentence to amend to Rev 2, click **Work order** for the A4 bilingual dispatch sheet, say "Get me a supervisor" to test the whisper handoff, then use **Protocol → Export Audit Log (.json)** in the console and **Shift brief → Export Shift Brief (.md)**. To see both units in the brief, call about each from a different number. All data is synthetic. |
| Text description | Yardline is a voice dispatcher for fleet drivers with a roadside breakdown. Drivers call, verify by PIN, and get a vendor, ETA, ticket and SMS card. They can interrupt, correct in English or Spanish, and escalate to a briefed supervisor. It uses Twilio ConversationRelay, TwiML handoff, Programmable Messaging and request signature validation. |
| Architecture diagram / write-up | Upload `docs/architecture.svg` (export PNG if SVG is refused) and link `docs/ARCHITECTURE.md` |
| Twilio products used | Programmable Voice, ConversationRelay, Programmable Messaging; Voice JavaScript SDK (browser WebRTC calls from the console; same-origin, rate-limited tokens) |
| New or existing project | `<Confirm: new project built during the submission period. If not, describe the significant changes.>` |

## Before submitting

- [ ] The judge number answers, and the SMS arrives on a phone that is not yours.
- [ ] Decide what a judge's supervisor request should dial. `SUPERVISOR_TRANSFER_NUMBER` must be a phone you are willing to have ring.
- [ ] A judge calling twice from one number continues the same ticket. With the other unit's PIN, the call takes the ticket over and the shift brief drops the first unit. Mention this if asked.
- [ ] Review the first-person story and edit it to match your own experience.
