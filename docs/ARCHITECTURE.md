# Yardline architecture

![Yardline Architecture](architecture.svg)

Yardline is one FastAPI process (`server/app.py`) that serves the web console, the Twilio webhooks and four WebSockets. Call logic is in `server/relay.py`, dispatch rules and tools in `server/fleet.py`, vendor acceptance in `server/acceptance.py`, the shift rollup in `server/shift_summary.py`, redaction in `server/redaction.py` and `server/audit.py`, and SQLite access in `server/db.py`.

## Routes

| Route | Purpose | Access control |
| --- | --- | --- |
| `POST /twiml/voice` | Returns `<Connect action="/twiml/handoff"><ConversationRelay>` | Twilio signature |
| `WSS /ws/relay` | ConversationRelay session | Twilio signature |
| `WSS /ws/sim` | The browser simulator's ConversationRelay session | `SIM-` IDs only; off when signatures are enforced; origin check; `CONSOLE_API_KEY` if set |
| `POST /twiml/handoff` | Runs after the relay session ends; dials the supervisor | Twilio signature |
| `POST /twiml/handoff/briefing/{reference}` | Supervisor-only briefing | Twilio signature and a random reference that expires in 5 minutes |
| `POST /twilio/dial-status` | `<Dial action>`: speaks a fallback only if the supervisor didn't answer | Twilio signature |
| `POST /twilio/vendor-reply` | Inbound SMS: `ACCEPT` or `DECLINE` | Twilio signature; the registered vendor phone, or an offer code (30 tries per number per hour) |
| `POST /twilio/sms-status` | Delivery reports for Yardline's texts | Twilio signature |
| `WSS /ws/console/{sessionId}` | Live snapshots for the web console | Origin check; `CONSOLE_API_KEY` if set |
| `WSS /ws/live` | "Watch Live Calls": follows the newest PSTN call | Origin check; `CONSOLE_API_KEY` if set |
| `GET /api/state/{sessionId}` | One snapshot | `CONSOLE_API_KEY` if set |
| `POST /api/session/{sessionId}/reset` | Deletes that caller's data | `CONSOLE_API_KEY` if set. Without the key, simulator callers only (`403` otherwise) |
| `POST /api/session/{sessionId}/vendor-reply` | The console's stand-in for a vendor's text | Simulator calls; phone calls need the key |
| `GET /api/session/{sessionId}/audit` | Redacted `yardline.audit/v1` JSON download (`server/audit.py`) | `CONSOLE_API_KEY` if set; `401` without it |
| `GET /api/shift/summary` | Redacted `yardline.shift/v1` rollup of the last 12 hours (`server/shift_summary.py`) | `CONSOLE_API_KEY` if set; `401` without it |
| `GET /api/twilio/token` | Voice SDK access token (15 minutes) | Same-origin, per-IP hourly limit; `CONSOLE_API_KEY` if set |
| `POST /api/call/outbound` | Places a call | Off by default; `OUTBOUND_API_KEY`; rate limit |
| `GET /api/health` | Readiness flags | Public |

Signature checks follow `ENFORCE_TWILIO_SIGNATURE`. In `auto` mode they apply only when `TWILIO_AUTH_TOKEN` is set.

## Tool-calling loop

Python code chooses every tool. The LLM does no function calling.

1. ConversationRelay sends a final `prompt` frame, or four `dtmf` digits (`#` submits early, `*` clears).
2. `plan_turn` extracts language, PIN, unit, milepost, direction, issue, vendor preference and emergency words with regular expressions.
3. `relay.turn` runs the tools the plan calls for:

| Tool | What it does |
| --- | --- |
| `verify_driver` | Compares the PIN in constant time |
| `lookup_unit_telemetry` | Returns vehicle, cargo, reefer temperature, SLA priority and position |
| `find_nearest_vendors` | Ranks by full capability match, number of matched services, ETA, then rating |
| `create_or_update_dispatch` | Writes the ticket and a revision in one transaction |
| `send_sms_dispatch_card` | Sends, or simulates, one SMS per ticket revision, in the background |
| `record_vendor_reply` | Applies a vendor's `ACCEPT` or `DECLINE` to the revision it answers |
| `escalate_warm_handoff` | Builds the supervisor packet |

4. Each call is written to the `tool_calls` table with redacted arguments, result, status and latency, then pushed to the console.
5. The reply is streamed to Twilio as `text` tokens, the final one with `last: true`.

Replies that carry dispatch facts, PIN failures, handoffs, the greeting and barge-in acknowledgements are streamed verbatim (`deterministic=True`). Other short prompts may be rephrased by the configured LLM. The model receives only server-written text, never the caller's words. It is instructed to keep every fact, but the server does not verify its wording. A provider error or the 8-second timeout falls back to the server text.

Fleet data is a fixed demo catalog: two units with declared load manifests, six vendors, and the I-80 corridor from milepost 120 to 200. ETA is `baseEtaMin + round(miles × 1.4)`.

## Cold-chain rule

The cold chain is violated when the cargo reads 40°F or more, or the reefer alarm is on (telematics, or the driver naming an alarm). Then the reefer is a fault whatever else was reported, and only a vendor holding the `thermoking` certification is eligible, even when an uncertified vendor covers every fault (`fleet.eligible_vendors`). Faults that technician can't fix are stored as `secondaryServices` and announced as still needing a unit; nothing books them. With no certified vendor in the segment, or once they have all declined, the call goes to a supervisor.

## Vendor acceptance

Every new revision opens one row in `vendor_offers` with status `awaiting_acceptance` and voids every earlier open offer on the ticket (`superseded`, with the revision that replaced it). The voided vendor gets a cancellation text. An answer applies only to an offer still awaiting it and only if the ticket is still on that revision, so a late `ACCEPT` for Rev 1 changes nothing. `ACCEPT` sets `vendorStatus`, `acceptedAt` and the confirmed ETA, which the SLA clock runs from. `DECLINE` adds the vendor to `declinedVendorIds` and books the next eligible vendor as a new revision, or escalates.

With `VENDOR_SMS_NUMBER` set, only that phone may answer (a bare reply means a job offered in the last 4 hours). Otherwise any phone may, quoting the offer's four-consonant code, which the console shows and the audit export omits. Offers, cancellations and the driver's "accepted" text live in `sms_notices`.

## PIN verification and redaction

- Dispatch requires a verified four-digit PIN. A spoken unit number narrows the match but never replaces the PIN.
- DTMF entry is stored as `[DTMF PIN]`. Tool arguments store `"[redacted]"`. Snapshots carry only `pin_digits_entered`, the number of keys pressed.
- `protect_transcript` removes phone-like numbers, four-digit groups, spoken four-digit sequences in English and Spanish, and whatever follows "my PIN is", even a partial entry.
- Both the live filter and the export mask Twilio SIDs (including call SIDs) and API keys.
- Text after a license or CDL keyword is dropped, and it is never read as a PIN.
- Caller numbers are stored as salted SHA-256 hashes. The plain number stays in memory during the call for SMS.
- The audit export keeps its own record of wire frames in memory, redacted as each frame arrives or leaves. `server/audit.py` redacts the finished document again.
- `server/redaction.py` matches rules across invisible code points (controls, format characters, tags, fillers and other default-ignorables), then drops them, so a zero-width space cannot split a number, PIN or SID past a pattern. No-break and other odd spaces become plain spaces. Removing a character can weld a number onto a word, and a character can also stand where a space should be, so each rule reads the text three ways: with the character gone, as a space, and as typed. The live filter and the export share this code, and `web/src/lib/shiftBrief.ts` does the same for its key and phone rules.

Limits: the database does hold driver names, unit data, redacted transcripts and handoff summaries. Redaction is pattern-based and does not catch every kind of personal data. Twilio and the speech providers process the audio. PINs are static demo values in source code. Five consecutive wrong PINs lock PIN entry for 60 seconds per caller hash, held in memory. A production system needs per-driver secrets and a persistent, shared throttle.

## Simulator isolation

The console's simulator used to share `/ws/relay` with Twilio. It now has `/ws/sim`, and the two cannot reach each other's calls:

- Every ID in a simulator `setup` frame (`callSid`, `sessionId`, `customParameters.sessionId`) is empty or matches `SIM-[A-Za-z0-9_-]{1,60}`. Anything else closes the socket with `1008` before any state is written. With no ID, the server makes a `SIM-` one.
- The server rebuilds the frame from those IDs and the language. `from`, `to`, `direction` and `outbound` are dropped, so a simulator cannot act as a phone caller or send them an SMS.
- A simulator never takes a session or call that a phone or WebRTC call holds, live or ended, even if that call's session starts with `SIM-`.
- The socket is off when Twilio signatures are enforced. It takes the console's origin only, and the console key when one is set.

The web console generates `SIM-` session IDs. Before a WebRTC call it switches to a `YL-CALL-` session.

## Watch Live Calls

A phone call (an E.164 caller on `/ws/relay`, not `client:` and not the simulator) gets an opaque `LIVE-` session alias. `/ws/live` sends the snapshot of the newest one, then follows it, so no call SID reaches the browser. Resetting that caller returns watchers to `Listening for live Twilio PSTN calls...`.

## Shift operations rollup

`GET /api/shift/summary` rolls up tickets touched in the last 12 hours, one incident per fleet unit (the latest ticket; earlier ones are counted as superseded, not added). It reads tickets, revisions, protocol events, transcript languages and escalation tool calls, and uses no model.

| Figure | Rule |
| --- | --- |
| Dispatches resolved | Units with a vendor assigned; each unit shows whether the vendor accepted. Repair completion is not tracked |
| EN↔ES mid-call handoffs | `language` events after the caller had spoken or keyed on that call |
| SLA minutes saved | 15-minute manual booking, plus 5 minutes of interpreter hold if Spanish was needed, minus answer-to-booking time rounded up |
| Load value protected | Declared manifest value of a spoil-risk load whose vendor is due inside the SLA, certified for reefers if cargo is at 40°F or more |
| Detention avoided | Minutes saved at the manifest's hourly detention rate |

A load is a spoil risk when the fault involves the reefer, the cargo is over the limit, or telematics raised a reefer alarm. A tire fault on a cold load counts detention only. The 15- and 5-minute baselines and the manifest values are assumptions for the demo, and every response states them.

The response carries no session ID, call SID or caller hash. Every string passes the audit redaction rules, and a phone caller appears as `•••• 0123`. The console's **Export Shift Brief (.md)** button writes the same data as Markdown after redacting and escaping it again (`web/src/lib/shiftBrief.ts`).

## Ticket amendments

There is one ticket per caller hash. The first dispatch creates `DSP-n`, revision 1. A later change to unit, corridor, milepost, direction, issue, vendor or priority increments the revision and records a diff such as `milepost: 142 -> 146`. Repeating the same facts changes nothing and sends no SMS.

Writes use `BEGIN IMMEDIATE`, so concurrent amendments get distinct revisions. `sms_log` is unique on `(ticket_id, rev)`, which prevents a second send for a revision. A location correction ranks vendors afresh, so a closer one takes over.

The card is queued before the reply is spoken and sent in the background, chained per caller so texts leave in order. Its status goes `sending` → `sent` → `delivered` (from `/twilio/sms-status`, when `PUBLIC_BASE_URL` is set), or `sms_failed`. A final status is never overwritten, and a failed send is not retried.

The same caller number can call back, verify again and amend the same ticket. Tickets have no close operation.

## Barge-in rollback

On an `interrupt` frame the server cancels the running reply task, which closes the provider stream. It finds the assistant turn that matches `utteranceUntilInterrupt`, keeps the heard prefix, and stores the rest as `interrupted_tail`. The next reply opens with "You cut me off. I'll adjust the report." (or the Spanish equivalent).

Rollback applies to the transcript. A ticket already written stays written; the driver's correction creates the next revision. Corrections that had not been applied yet stay pending, and texts run outside the turn, so a barge-in can't cancel them.

## Language switching

The session starts in `en-US`. Spanish keywords such as `hola`, `milla` or `humo` send a `language` frame that switches TTS and transcription to `es-US`; the word "english" switches back. The triggering utterance was transcribed by the previous language's model, so recognition of that first sentence can be weaker.

## Supervisor handoff

Fire, smoke, leak, hazmat, injury and emergency words are `EMERGENCY`. Asking for a human is `URGENT`. Both work without a PIN, so an emergency is never blocked.

1. The server builds the packet and speaks a short notice (with "call 911" for emergencies), sent with `interruptible: false` and `preemptible: false`.
2. It waits for the notice to play (estimated from its length), ignoring speech and keys meanwhile, then sends `{"type": "end", "handoffData": "<JSON string>"}`.
3. Twilio posts `HandoffData` to `/twiml/handoff`.
4. With `SUPERVISOR_TRANSFER_NUMBER` set, the server returns `<Dial answerOnBridge="true" action="/twilio/dial-status"><Number url=".../briefing/{reference}">`. The supervisor hears the summary before the bridge; the driver does not.
5. `/twilio/dial-status` speaks nothing after `completed` or `answered`. After `busy`, `no-answer`, `failed` or `canceled` it repeats the 911 guidance (for emergencies) and the backup line in the call's language, then hangs up.
6. Without a supervisor number, the server reads the summary to the caller with `<Say>`. Set the number for private briefing.

The console shows `Speaking safety notice…`, `Bridging to Supervisor…`, `Warm Transfer · Connected` (when Twilio fetches the whisper, so the supervisor picked up), `Supervisor Answered` or `Transfer Unavailable · Fallback Spoken`.

## Anti-fraud guardrails

- PIN gate before any ticket, vendor lookup for dispatch, or SMS.
- Without the operator key, a phone or browser caller's records can't be reset, live or ended.
- A vendor answers only for the revision offered to it.
- A stored ticket is shown only when the verified unit matches it.
- Vendors come from a fixed catalog and must cover every reported service. Out-of-corridor mileposts are rejected.
- SMS goes only to the number on the call.
- Twilio HMAC-SHA1 verification on webhooks and the relay WebSocket.
- The browser simulator lives in its own `SIM-` namespace on its own socket (see Simulator isolation).
- Outbound calling is disabled by default, needs its own key, and is limited to `OUTBOUND_RATE_LIMIT_PER_HOUR` per client IP and per destination.
- Webhook bodies are capped at 64 KiB and utterances at 8,192 characters.

Unverified callers can still trigger a supervisor handoff, and caller ID can be spoofed. Spoofing alone does not pass the PIN gate.

## Deployment constraint

Live call state and console subscriptions are in process memory. Run one machine with one worker. SQLite on a persistent volume keeps tickets across restarts; calls in progress are lost on restart.

## Tests

v2.6 has 437 tests: 242 pytest (`tests/test_yardline.py`) and 195 Vitest (`web/src/**/*.test.ts`). The v2.6 additions cover:

- Snapshots, broadcasts and exports carrying a PIN digit count and never the digits.
- An unauthenticated reset failing on live and ended phone and browser calls, and succeeding on simulator calls.
- Phone numbers, PINs and call SIDs split by invisible characters, in live snapshots and exports.
- Unit 205 with a reefer and a tire fault at MP 184 and 42°F never booking an uncertified vendor, and escalating when no certified one is in range.
- The notice playing out before `end`, the `<Dial>` action, and a fallback only for an unanswered transfer.
- Speech streaming while the SMS sender is stalled, then the status moving to sent or failed.
- Acceptance, decline cascade, voiding on barge-in, late and unauthorized replies, and the live feed.

The v2.5 additions cover phone numbers, keys, PINs and license numbers split by invisible characters; numbers welded onto words or each other once those characters are removed; and Spanish text coming through unchanged.

The v2.4 additions cover `/ws/sim` isolation, the shift rollup and its Markdown export.
