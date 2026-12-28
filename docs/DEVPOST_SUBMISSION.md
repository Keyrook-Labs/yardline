# Devpost submission: Yardline

Replace every `<…>` before submitting. The official [rules page](https://twilio.devpost.com/rules) could not be fetched while writing this, so the field list comes from a [third-party summary](https://earnkit.com/programs/twilio-voice-ai-hackathon-2026). Check the labels against the live form.

## Project name

Yardline

## Elevator pitch

A voice dispatcher for stranded truckers: verify by PIN, book roadside help, correct it mid-sentence in English or Spanish, and hand off to a supervisor who is already briefed.

## Story

**Quick look without a phone:** run the README quickstart and open `http://localhost:8092/?demo=1`, or click **Demo Call**. It plays a call of about 30 seconds through the real ConversationRelay WebSocket handler: PIN, blowout, a Spanish barge-in that moves the ticket to revision 2, and the supervisor whisper brief. It needs the local simulator, so it is disabled on a deployment that enforces Twilio signatures.

### Inspiration

A driver on the shoulder of an interstate has their hands full and can't fill in a form. With a refrigerated load of pharmaceuticals, every wrong detail costs time. A phone call is the interface they already have.

### What it does

Call Yardline and enter a PIN. It identifies the truck and cargo, takes the problem and milepost, ranks roadside vendors by capability and ETA, opens a ticket and texts a dispatch card. Interrupt it with a correction, in English or Spanish, and it amends the same ticket to revision 2, records what changed, and texts the new card. Say there is smoke and it transfers you to a supervisor, who hears a private briefing before the two of you are connected. A web console shows the map, ticket diffs, transcript and tool audit live.

### How we built it

- Twilio ConversationRelay for speech, DTMF, barge-in and language switching.
- `<Connect action>` with `handoffData`, then `<Dial><Number url>` for the supervisor briefing.
- Twilio SMS API for dispatch cards, and HMAC-SHA1 signature checks on webhooks and the relay WebSocket.
- A FastAPI orchestrator with six audited tools. Deterministic Python rules decide which tool runs.
- A streaming LLM (OpenAI, Anthropic or Gemini) rephrases short server-written prompts. Dispatch facts are spoken verbatim. A mock mode runs without keys.
- SQLite in WAL mode for tickets, revisions, audit logs and rate limits. React console.

### Challenges we ran into

- After an interruption, the log must reflect what the driver heard. We keep the heard prefix and mark the unspoken tail.
- A correction must amend the ticket without duplicating it or its SMS. Revisions are written atomically, and SMS is unique per revision.
- A model should not invent an ETA or a vendor. We kept tool choice and dispatch facts out of its hands.
- A supervisor needs context that the caller shouldn't have to hear. The briefing plays on the supervisor's leg only.

### Accomplishments we're proud of

One phone call covers verification, dispatch, a bilingual correction and a briefed handoff. 171 automated tests (64 pytest, 107 Vitest) cover signatures, barge-in, redaction, revisions, handoff and the guided replay.

### What we learned

For dispatch, predictable behavior matters more than open-ended conversation. Voice needs its own state rules: what was said, what was heard and what was committed can all differ.

### What's next

Real fleet telematics and vendor APIs, per-driver credentials, a persistent PIN lockout shared across instances, ticket closing, and shared call state for more than one instance.

### Current limits

The fleet, PINs and vendors are demo data. No vendor is actually contacted: the SMS goes to the driver. Five wrong PINs lock PIN entry for 60 seconds, tracked in memory per caller number. Run it as a single instance.

## Built with

`twilio` `conversationrelay` `twilio-sms` `twilio-voice-sdk` `python` `fastapi` `websockets` `sqlite` `react` `typescript` `vite` `openai` `anthropic` `gemini` `docker`

## Form fields

| Field | Answer |
| --- | --- |
| Track | Track 1: The Voice AI Agent |
| Code repository | `<public GitHub URL>` (MIT license, `LICENSE` at root) |
| Demo video | `<public YouTube URL, under 3 minutes>` |
| Phone number for judges | `<+1 number>` |
| Testing instructions | Call `<+1 number>`. Press 4812 (demo driver, UNIT-418). Say "Steer tire blowout at milepost 142 eastbound". Interrupt with "Actually, milepost 146, and the reefer too". Say "Get me a supervisor" to test the handoff. Second demo driver: PIN 7390 (UNIT-205). All data is synthetic. |
| Text description | Yardline is a voice dispatcher for fleet drivers with a roadside breakdown. Drivers call, verify by PIN, and get a vendor, ETA, ticket and SMS card. They can interrupt, correct in English or Spanish, and escalate to a briefed supervisor. It uses Twilio ConversationRelay, TwiML handoff, Programmable Messaging and request signature validation. |
| Architecture diagram / write-up | Upload `docs/architecture.svg` (export PNG if SVG is refused) and link `docs/ARCHITECTURE.md` |
| Twilio products used | Programmable Voice, ConversationRelay, Programmable Messaging; Voice JavaScript SDK (browser WebRTC calls from the console; same-origin, rate-limited tokens) |
| New or existing project | `<Confirm: new project built during the submission period. If not, describe the significant changes.>` |

## Before submitting

- [ ] The judge number answers, and the SMS arrives on a phone that is not yours.
- [ ] Decide what a judge's supervisor request should dial. `SUPERVISOR_TRANSFER_NUMBER` must be a phone you are willing to have ring.
- [ ] A judge calling twice from one number continues the same ticket. This is expected; mention it if asked.
- [ ] Review the first-person story and edit it to match your own experience.
