# Yardline architecture

![Yardline Architecture](architecture.svg)

Yardline is one FastAPI process (`server/app.py`) that serves the web console, the Twilio webhooks and three WebSockets. Call logic is in `server/relay.py`, dispatch rules and tools in `server/fleet.py`, the shift rollup in `server/shift_summary.py`, redaction in `server/audit.py`, and SQLite access in `server/db.py`.

## Routes

| Route | Purpose | Access control |
| --- | --- | --- |
| `POST /twiml/voice` | Returns `<Connect action="/twiml/handoff"><ConversationRelay>` | Twilio signature |
| `WSS /ws/relay` | ConversationRelay session | Twilio signature |
| `WSS /ws/sim` | The browser simulator's ConversationRelay session | `SIM-` IDs only; off when signatures are enforced; origin check; `CONSOLE_API_KEY` if set |
| `POST /twiml/handoff` | Runs after the relay session ends; dials the supervisor | Twilio signature |
| `POST /twiml/handoff/briefing/{reference}` | Supervisor-only briefing | Twilio signature and a random reference that expires in 5 minutes |
| `WSS /ws/console/{sessionId}` | Live snapshots for the web console | Origin check; `CONSOLE_API_KEY` if set |
| `GET /api/state/{sessionId}` | One snapshot | `CONSOLE_API_KEY` if set |
| `POST /api/session/{sessionId}/reset` | Deletes that caller's data | `CONSOLE_API_KEY` if set |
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
| `send_sms_dispatch_card` | Sends, or simulates, one SMS per ticket revision |
| `escalate_warm_handoff` | Builds the supervisor packet |

4. Each call is written to the `tool_calls` table with redacted arguments, result, status and latency, then pushed to the console.
5. The reply is streamed to Twilio as `text` tokens, the final one with `last: true`.

Replies that carry dispatch facts, PIN failures, handoffs, the greeting and barge-in acknowledgements are streamed verbatim (`deterministic=True`). Other short prompts may be rephrased by the configured LLM. The model receives only server-written text, never the caller's words. It is instructed to keep every fact, but the server does not verify its wording. A provider error or the 8-second timeout falls back to the server text.

Fleet data is a fixed demo catalog: two units with declared load manifests, six vendors, and the I-80 corridor from milepost 120 to 200. ETA is `baseEtaMin + round(miles × 1.4)`.

## PIN verification and redaction

- Dispatch requires a verified four-digit PIN. A spoken unit number narrows the match but never replaces the PIN.
- DTMF entry is stored as `[DTMF PIN]`. Tool arguments store `"[redacted]"`.
- `protect_transcript` removes phone-like numbers, four-digit groups and spoken four-digit sequences in English and Spanish before storage.
- Text after a license or CDL keyword is dropped, and it is never read as a PIN.
- Caller numbers are stored as salted SHA-256 hashes. The plain number stays in memory during the call for SMS.
- The audit export keeps its own record of wire frames in memory, redacted as each frame arrives or leaves. `server/audit.py` redacts the finished document again.
- `server/audit.py` matches its rules across invisible code points (controls, format characters and other default-ignorables), then drops them, so a zero-width space cannot split a number or key past a pattern. No-break and other odd spaces become plain spaces. Removing a character can weld a number onto a word, so each rule reads the text both with and without it. `web/src/lib/shiftBrief.ts` does the same for its key and phone rules.
- The console's live transcript and event log go through a separate filter, `protect_transcript`, which does not read through invisible characters. Neither export uses its output.

Limits: the database does hold driver names, unit data, redacted transcripts and handoff summaries. Redaction is pattern-based and does not catch every kind of personal data. Twilio and the speech providers process the audio. PINs are static demo values in source code. Five consecutive wrong PINs lock PIN entry for 60 seconds per caller hash, held in memory. A production system needs per-driver secrets and a persistent, shared throttle.

## Simulator isolation

The console's simulator used to share `/ws/relay` with Twilio. It now has `/ws/sim`, and the two cannot reach each other's calls:

- Every ID in a simulator `setup` frame (`callSid`, `sessionId`, `customParameters.sessionId`) is empty or matches `SIM-[A-Za-z0-9_-]{1,60}`. Anything else closes the socket with `1008` before any state is written. With no ID, the server makes a `SIM-` one.
- The server rebuilds the frame from those IDs and the language. `from`, `to`, `direction` and `outbound` are dropped, so a simulator cannot act as a phone caller or send them an SMS.
- A simulator never takes a session or call that a phone or WebRTC call holds, live or ended, even if that call's session starts with `SIM-`.
- The socket is off when Twilio signatures are enforced. It takes the console's origin only, and the console key when one is set.

The web console generates `SIM-` session IDs. Before a WebRTC call it switches to a `YL-CALL-` session.

## Shift operations rollup

`GET /api/shift/summary` rolls up tickets touched in the last 12 hours, one incident per fleet unit (the latest ticket; earlier ones are counted as superseded, not added). It reads tickets, revisions, protocol events, transcript languages and escalation tool calls, and uses no model.

| Figure | Rule |
| --- | --- |
| Dispatches resolved | Units with a vendor booked. Repair completion is not tracked |
| EN↔ES mid-call handoffs | `language` events after the caller had spoken or keyed on that call |
| SLA minutes saved | 15-minute manual booking, plus 5 minutes of interpreter hold if Spanish was needed, minus answer-to-booking time rounded up |
| Load value protected | Declared manifest value of a spoil-risk load whose vendor is due inside the SLA, certified for reefers if cargo is at 40°F or more |
| Detention avoided | Minutes saved at the manifest's hourly detention rate |

A load is a spoil risk when the fault involves the reefer, the cargo is over the limit, or telematics raised a reefer alarm. A tire fault on a cold load counts detention only. The 15- and 5-minute baselines and the manifest values are assumptions for the demo, and every response states them.

The response carries no session ID, call SID or caller hash. Every string passes the audit redaction rules, and a phone caller appears as `•••• 0123`. The console's **Export Shift Brief (.md)** button writes the same data as Markdown after redacting and escaping it again (`web/src/lib/shiftBrief.ts`).

## Ticket amendments

There is one ticket per caller hash. The first dispatch creates `DSP-n`, revision 1. A later change to unit, corridor, milepost, direction, issue, vendor or priority increments the revision and records a diff such as `milepost: 142 -> 146`. Repeating the same facts changes nothing and sends no SMS.

Writes use `BEGIN IMMEDIATE`, so concurrent amendments get distinct revisions. `sms_log` is unique on `(ticket_id, rev)`, which prevents a second send for a revision. A failed send is recorded as `sms_failed` and is not retried.

The same caller number can call back, verify again and amend the same ticket. Tickets have no close operation.

## Barge-in rollback

On an `interrupt` frame the server cancels the running reply task, which closes the provider stream. It finds the assistant turn that matches `utteranceUntilInterrupt`, keeps the heard prefix, and stores the rest as `interrupted_tail`. The next reply opens with "You cut me off. I'll adjust the report." (or the Spanish equivalent).

Rollback applies to the transcript. A ticket already written stays written; the driver's correction creates the next revision. Corrections that had not been applied yet stay pending, and SMS sends are shielded from cancellation.

## Language switching

The session starts in `en-US`. Spanish keywords such as `hola`, `milla` or `humo` send a `language` frame that switches TTS and transcription to `es-US`; the word "english" switches back. The triggering utterance was transcribed by the previous language's model, so recognition of that first sentence can be weaker.

## Supervisor handoff

Fire, smoke, leak, hazmat, injury and emergency words are `EMERGENCY`. Asking for a human is `URGENT`. Both work without a PIN, so an emergency is never blocked.

1. The server builds the packet and speaks a short notice (with "call 911" for emergencies).
2. It sends `{"type": "end", "handoffData": "<JSON string>"}`.
3. Twilio posts `HandoffData` to `/twiml/handoff`.
4. With `SUPERVISOR_TRANSFER_NUMBER` set, the server returns `<Dial answerOnBridge="true"><Number url=".../briefing/{reference}">`. The supervisor hears the summary before the bridge; the driver does not.
5. Without it, the server reads the summary to the caller with `<Say>`. Set the number for private briefing.

## Anti-fraud guardrails

- PIN gate before any ticket, vendor lookup for dispatch, or SMS.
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

v2.5 has 371 tests: 193 pytest (`tests/test_yardline.py`) and 178 Vitest (`web/src/**/*.test.ts`). The v2.5 additions cover:

- Phone numbers, keys, PINs and license numbers split by invisible characters, on the server and (keys and phones) in the browser.
- Numbers welded onto words or each other once those characters are removed.
- Spanish text, composed and decomposed, coming through unchanged.
- A split number and key sent over the simulator socket and checked in the downloaded audit log.

The v2.4 additions cover:

- `/ws/sim` closing with `1008` on non-`SIM-` IDs without writing state, and a simulator failing to take a live phone or WebRTC call.
- The shift rollup across both units, one incident per unit, the value and SLA rules, caller masking, redaction and the console key.
- The Markdown brief's formatting, escaping, redaction and export.

