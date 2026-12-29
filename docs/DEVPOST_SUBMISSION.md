# Devpost submission: Yardline

Replace every `<…>` before submitting. The official [rules page](https://twilio.devpost.com/rules) could not be fetched while writing this, so the field list comes from a [third-party summary](https://earnkit.com/programs/twilio-voice-ai-hackathon-2026). Check the labels against the live form.

## Project name

Yardline

## Elevator pitch

A voice dispatcher for stranded truckers: verify by PIN, book roadside help that only counts once the vendor texts ACCEPT, correct it mid-sentence in English or Spanish, and hand off to a supervisor who is already briefed.

## Story

**Watch a real call:** open the deployed console and click **Watch Live Calls**, then call the number. The console follows the phone call live.

**Quick look without a phone:** run the README quickstart and open `http://localhost:8092/?demo=1` (`UNIT-418`) or `http://localhost:8092/?demo=2` (`UNIT-205`), or use the **Unit 418 / Unit 205** shift switcher and **Demo Call**. Each plays a guided call through the real ConversationRelay WebSocket handler: PIN verification, dispatch, the vendor's `ACCEPT`, a mid-sentence bilingual barge-in that voids it and creates revision 2, the new `ACCEPT`, a 4-step workflow ribbon with live SLA countdown, a **Cold-Chain & SLA Impact** summary, the supervisor whisper brief, a printable A4 bilingual **Work order** and a redacted audit log under **Protocol → Export Audit Log (.json)**. Run both, then open **Shift brief** and **Export Shift Brief (.md)**. The replays need the local simulator, so they are disabled on a deployment that enforces Twilio signatures.

### Inspiration

A driver on the shoulder of an interstate has their hands full and can't fill in a form. With a refrigerated load of pharmaceuticals, every wrong detail costs time. A phone call is the interface they already have.

### What it does

Call Yardline and enter a PIN. It identifies the truck and cargo, takes the problem and milepost, ranks roadside vendors by capability and ETA, opens a ticket and texts a dispatch card. The vendor gets the offer by text, and the job reads "awaiting acceptance" until they reply `ACCEPT`, with their own ETA if they like. Interrupt Yardline with a correction, in English or Spanish, and it amends the ticket to revision 2: the old acceptance is voided, that vendor is told not to roll, and the new one is asked. Say there is smoke and it transfers you to a supervisor, who hears a private briefing before the two of you are connected. A web console shows the map, offers, ticket diffs, transcript and tool audit live, and a shift brief rolls the incidents up for the fleet VP.

New in v2.6:

- **A verified vendor acceptance loop.** Acceptance belongs to one revision. A correction voids it, a late `ACCEPT` is refused, and a decline moves to the next qualified vendor, then to a supervisor.
- **Watch Live Calls.** One button follows live PSTN calls, on signed deployments too.
- **A cold chain that never fails open.** Warm cargo or a reefer alarm gets a certified reefer technician or a supervisor. Another fault is flagged for a second unit instead of swapping in an uncertified shop.
- **A safer emergency transfer.** The 911 line plays in full, `<Dial action>` catches an unanswered supervisor with spoken fallback guidance, and the console never says "connected" early.
- **No silence while texting.** Dispatch is spoken at once; SMS goes out in the background with Twilio delivery reports.
- **Privacy fixes.** Consoles get only a count of PIN digits, visitors can't reset a phone call, and numbers or CallSids split by invisible characters are masked.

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

- Twilio ConversationRelay for speech, DTMF, barge-in and language switching, with a non-interruptible safety notice.
- `<Connect action>` with `handoffData`, then `<Dial action><Number url>` for the supervisor briefing and the unanswered fallback.
- Twilio Programmable Messaging both ways: dispatch cards with delivery status callbacks, vendor offers out, `ACCEPT` / `DECLINE` in. HMAC-SHA1 signature checks on every webhook and the relay WebSocket.
- A FastAPI orchestrator with seven audited tools. Deterministic Python rules decide which tool runs.
- A streaming LLM (OpenAI, Anthropic or Gemini) rephrases short server-written prompts. Dispatch facts are spoken verbatim. A mock mode runs without keys.
- A server-side redaction module builds the audit export. Impact and shift figures are plain arithmetic over recorded tickets and events, not model output.
- The browser simulator runs on its own WebSocket, separated from Twilio's by ID namespace.
- SQLite in WAL mode for tickets, revisions, audit logs and rate limits. React console.

### Challenges we ran into

- After an interruption, the log must reflect what the driver heard. We keep the heard prefix and mark the unspoken tail.
- A correction must amend the ticket without duplicating it or its SMS. Revisions are written atomically, and SMS is unique per revision.
- A vendor's "yes" can arrive after the job changed. We bind each answer to the revision it was offered, and refuse the rest.
- Ending a ConversationRelay session stops playback, so the transfer used to cut off the 911 instruction. The notice is now non-interruptible and the app waits for it before sending `end`.
- A safety rule that "falls back" is not a safety rule. An over-temperature reefer with a second fault once picked an uncertified shop that covered both.
- A model should not invent an ETA or a vendor. We kept tool choice and dispatch facts out of its hands.
- A supervisor needs context that the caller shouldn't have to hear. The briefing plays on the supervisor's leg only.
- A zero-width space inside a phone number or key slipped it past the redaction patterns. Just stripping such characters would have opened a second hole by welding numbers onto neighboring words, so each rule reads the text both ways.
- A browser test client must never touch a real call. We gave the simulator its own socket and a namespace Twilio never issues.
- An ROI number is only useful if it can be checked. Every figure in the shift brief comes with the rule that produced it.

### Accomplishments we're proud of

One phone call covers verification, dispatch, vendor confirmation, a bilingual correction that voids and re-asks for it, and a briefed handoff, across two I-80 Nebraska breakdowns (`UNIT-418` tire and reefer, `UNIT-205` cold chain). 437 automated tests (242 pytest, 195 Vitest) cover signatures, barge-in, the acceptance loop, redaction, the audit export, revisions, cold-chain certification and SLA math, handoff and dial status, background SMS, work order sheets, both guided replays, the shift rollup and simulator isolation.

### What we learned

For dispatch, predictable behavior matters more than open-ended conversation. Voice needs its own state rules: what was said, what was heard, what was committed and what the other side agreed to can all differ.

### What's next

Real fleet telematics and vendor APIs, per-driver credentials, a persistent PIN lockout shared across instances, ticket closing, and shared call state for more than one instance.

### Current limits

The fleet, PINs, vendors and load manifests are demo data, and the manual dispatch baseline is an assumption, so the impact and shift figures are modeled, not measured. No real vendor is contacted: offers go to one demo vendor phone or stay on the console. Without a registered vendor phone, anyone who can see an offer code can answer it, so set `VENDOR_SMS_NUMBER` and `CONSOLE_API_KEY` for real data. A second unit is flagged, not booked. Audit wire frames are held in memory and audit redaction is pattern-based. Five wrong PINs lock PIN entry for 60 seconds, tracked in memory per caller number. Run it as a single instance.

## Built with

`twilio` `conversationrelay` `twilio-sms` `twilio-voice-sdk` `python` `fastapi` `websockets` `sqlite` `react` `typescript` `vite` `openai` `anthropic` `gemini` `docker`

## Form fields

| Field | Answer |
| --- | --- |
| Track | Track 1: The Voice AI Agent |
| Code repository | `https://github.com/Keyrook-Labs/yardline` (MIT license, `LICENSE` at root) |
| Demo video | `<public YouTube URL, under 3 minutes>` |
| Phone number for judges | `<+1 number>` |
| Testing instructions | Open `<https://host>`, click **Watch Live Calls**, and call `<+1 number>`. Press `4812` (UNIT-418, Marco Ruiz, I-80 MP 142 EB) and report a flat tire. The console shows **Awaiting Vendor Acceptance** and an offer code: from your phone, text `ACCEPT <code> 30` to `<+1 number>`. Say "Actually" and interrupt with "I'm at milepost 146" to void it (Rev 2), and say "Get me a supervisor" for the whisper handoff. `7390` is UNIT-205 (Elena Morales, Spanish-first, reefer alarm at MP 184). Without a phone, run locally and open `http://localhost:8092/?demo=1` and `/?demo=2`. All data is synthetic. |
| Text description | Yardline is a voice dispatcher for fleet drivers with a roadside breakdown. Drivers call, verify by PIN, and get a vendor, ETA, ticket and SMS card. The vendor confirms by text, and any correction, in English or Spanish, voids that confirmation and asks again. Emergencies go to a briefed supervisor. It uses Twilio ConversationRelay, TwiML handoff with `<Dial action>`, two-way Programmable Messaging and request signature validation. |
| Architecture diagram / write-up | Upload `docs/architecture.svg` (export PNG if SVG is refused) and link `docs/ARCHITECTURE.md` |
| Twilio products used | Programmable Voice, ConversationRelay, Programmable Messaging; Voice JavaScript SDK (browser WebRTC calls from the console; same-origin, rate-limited tokens) |
| New or existing project | `<Confirm: new project built during the submission period. If not, describe the significant changes.>` |

## Before submitting

- [ ] The judge number answers, and the SMS arrives on a phone that is not yours.
- [ ] The number's messaging webhook points to `/twilio/vendor-reply`, and a texted `ACCEPT <code>` changes the console.
- [ ] Decide whether to set `VENDOR_SMS_NUMBER`. With it set, judges can't answer offers from their own phones; without it, they can with the code on the console.
- [ ] Decide what a judge's supervisor request should dial. `SUPERVISOR_TRANSFER_NUMBER` must be a phone you are willing to have ring.
- [ ] A judge calling twice from one number continues the same ticket. With the other unit's PIN, the call takes the ticket over and the shift brief drops the first unit. Mention this if asked.
- [ ] Review the first-person story and edit it to match your own experience.
