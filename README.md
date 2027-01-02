# Yardline v2.14.0

[![License: MIT](https://img.shields.io/badge/License-MIT-16181c.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/Tests-500%20Passing-15803d.svg)](#tests)

Hands-free fleet and roadside dispatch over the phone, built on Twilio ConversationRelay.

A stranded driver calls, enters a PIN, and reports the problem. Yardline picks a roadside vendor, opens a ticket and texts a dispatch card. The job counts as confirmed only when that vendor texts `ACCEPT`. The driver can interrupt with a correction in English or Spanish, which voids the old acceptance and asks again. An emergency goes to a supervisor who hears a private briefing first.

## Visual Showcase

| Full-Bleed I-80 Corridor Dispatch Board | Protocol Inspector · Preflight & Offline `Verify Seal` |
| :---: | :---: |
| ![Yardline v2.11 graphic-first I-80 Nebraska corridor dispatch board](docs/screenshot-graphic-dispatch-v211.png) | ![Yardline Protocol Inspector with live Twilio Preflight, WebCrypto SHA-256 export and offline Verify Seal](docs/screenshot-audit-seal-v212.png) |
| Live vendor ETA vs 60-min SLA bar, cold-chain `-4°F` badge, bilingual EN/ES barge-in rollback, and two-way SMS `ACCEPT` state machine. | Live `/api/preflight` checks, Glitch/Silence/Caption drills, redacted `yardline.audit/v1` export, and **offline WebCrypto `Verify Seal`** tamper detector. |

![Yardline Twilio ConversationRelay and Two-Way SMS Dispatch Architecture](docs/architecture-diagram.png)

## New in v2.14.0

- **Live Voice Production Hardening (Wave 38).** Production `Dockerfile` forwards reverse-proxy TLS headers (`--proxy-headers --forwarded-allow-ips='*'`) for accurate `X-Twilio-Signature` validation; streaming SSE LLM output passes through a zero-latency spoken-text markdown sanitizer (`clean_spoken_chunk`) preserving mileposts, ticket IDs, and Spanish accents; and `/twiml/voice` supports env-configurable `TTS_PROVIDER` / `TRANSCRIPTION_PROVIDER` / `SPEECH_MODEL` / `TTS_VOICE_EN` / `TTS_VOICE_ES` (e.g., `ElevenLabs` + `Deepgram nova-3-general`) (`500/500` tests PASS: `294` pytest + `206` Vitest).
- **Twilio ConversationRelay `events="speaker-events"` + `partialPromptOnHangup="false"` & Live Playback Synchronization.** `/twiml/voice` now subscribes to real Twilio `agentSpeaking` and `clientSpeaking` events and disables trailing partial captions on hangup. On live Twilio calls, silence check-ins defer while either speaker is active and resume cleanly once both finish; non-interruptible 911/supervisor emergency handoffs wait for live `agentSpeaking="off"` (with a bounded safety ceiling fallback if an event drops) instead of relying solely on character-rate estimates.

## New in v2.12.2–v2.13.0

- **Client-Side WebCrypto `SHA-256` Self-Verifying Audit Seal, Offline `Verify Seal` Button & Voice Prompt-Injection Resistance.** Every `yardline.audit/v1` export is sealed server-side (`integrity.canonicalSha256`) and independently verified in-browser via `crypto.subtle.digest("SHA-256")` (`auditSeal.ts`), rendering `SHA-256 <8hex>… ✓` (or `SEAL MISMATCH` on 1-byte tampering). Judges can also click **`Verify Seal`** in the Protocol Inspector to check any downloaded or edited `.json` file offline. Deterministic cold-chain (`≥40°F`) and PIN/CDL redaction guards are regression-tested against adversarial voice prompt injections (`tests/test_audit_integrity.py`, `487/487` tests PASS: `281` pytest + `206` Vitest).

## New in v2.11.0

- **Multi-Provider LLM Parity (`anthropic`, `openai`, `gemini`, `LLM_PROVIDER=auto`).** Supports Anthropic, OpenAI, and **Google Gemini (`gemini-2.5-flash` via `GEMINI_API_KEY`)** with automatic key detection (`LLM_PROVIDER=auto`) and zero-key deterministic `mock` fallback, plus full `AIza...` / Bearer / Twilio SID redaction (including invisible-character resistance).
- **Graphic-First Corridor Dispatch Board & `Hide tokens` Inspector Toggle.** Live I-80 vendor ETA vs SLA progress bar, cold-chain temperature badge, icon-led 4-step workflow bar, bespoke Architecture Diagram, and `Hide tokens` filter in Protocol Inspector.

## New in v2.10.0

- **Live Twilio Preflight Card (`#preflight-card`) in Protocol Inspector.** Opening **Protocol** fetches `GET /api/preflight` directly with a 1-click **Re-check** control (`#preflight-refresh`), displaying `LIVE READY` / `DEMO MODE`, Twilio HMAC enforcement, `/ws/relay` WSS registration, SQLite WAL write check, LLM provider mode, Voice SDK browser token readiness, and inbound vendor `ACCEPT` SMS route status without exposing any secret.
- **1-Click `Test Live Caption` Redaction Drill (`#sim-partial-caption`).** Inside **Protocol**, fire a real ConversationRelay interim speech frame (`{"type":"prompt","last":false}`) containing synthetic driver PIN and callback phone digits without a microphone: the **Transcript** immediately displays the `Driver speaking…` live caption with all sensitive digits scrubbed server-side before broadcast.

![Yardline v2.10.0 Protocol Inspector with live Twilio Preflight readiness card and 1-click Test Live Caption redaction drill in Transcript](docs/screenshot-preflight-caption-v210.png)

## New in v2.9.0

- **Live turn-taking.** The Transcript shows “Driver speaking…” as interim speech arrives. Yardline masks numeric digits, spoken digits, URLs and credentials before showing it. A final prompt clears the preview and starts the dispatch turn.
- **Driver silence check-ins.** After the dispatcher finishes speaking, Yardline waits `YARDLINE_SILENCE_REPROMPT_SEC` seconds (default `14.0`, `0` disables the timer). It checks in up to twice between driver inputs, in English or Spanish, based on PIN verification and dispatch status. Use **Protocol → Test Silence Nudge** on an open simulator call to trigger a check-in immediately. The telemetry strip and audit JSON record each check-in.

![Yardline v2.9.0 Protocol Inspector after clicking Test Silence Nudge: highway shoulder silence check-in spoken live in Transcript with 1 check-in telemetry count and Build 2.9.0](docs/screenshot-silence-nudge.png)

## New in v2.8.0

Twilio Voice AI Hackathon Track 1, Wave 13. [Start with the 30-second judge walkthrough.](JUDGE.md)

- **Graceful ConversationRelay Error-Frame Recovery & 1-Click Glitch Drill.** When Twilio ConversationRelay reports an inbound `{"type": "error"}` frame during a highway dispatch call, Yardline scrubs sensitive URLs/phones/SIDs before logging, immediately speaks an in-character bilingual recovery line (`en-US` or `es-US`) offering keypad unit-PIN fallback, guards against TTS storms with a 3-second cooldown (max 3 consecutive recoveries), logs `errorRecoveryCount` in `voiceTelemetry` and `yardline.audit/v1` exports, and adds a 1-click **Test Line Glitch** button (`#sim-line-glitch`) inside the Protocol Inspector.

## New in v2.7.0

Twilio Voice AI Hackathon Track 1, Wave 12. [Start with the 30-second judge walkthrough.](JUDGE.md)

- **Voice Latency & Barge-In Telemetry.** The dispatch dock shows the latest turn and cutover on a micro waterfall, with session p50/p95 and a count of voided offers that were re-dispatched. Live ConversationRelay and guided replay share the same measurement path. `GET /api/state/{sessionId}` and the redacted audit download include `voiceTelemetry` with per-turn samples, barge-ins and percentile sample counts. The A4 work order carries the four p50/p95 pairs in its footer.
- **Live-call preflight.** `GET /api/preflight` checks signature enforcement, the secure ConversationRelay route, local browser-token signing, the SMS vendor-reply route, LLM configuration and a rolled-back SQLite write. It returns fixed statuses and route names. `liveReady` means all six local checks passed. Validate external Twilio routing and provider connectivity with a live call.

Timing starts when Yardline receives the final speech prompt. TTFT ends when the first outbound text frame is sent, and total turn ends at the last text frame or when the turn stops. Tool time sums the tool executions inside that turn. Cutover runs from receipt of Twilio’s playback interrupt report, through stream cancellation and the saved heard-only rollback. In guided replay the browser generates the equivalent interrupt frame. These are server-side measurements. Percentiles use nearest rank and omit missing samples. Keypad turns contribute tool and turn time, and speech turns contribute TTFT when a first token was sent.

## New in v2.6

- **Vendor acceptance, bound to a revision.** A booking starts as `Dispatched · Awaiting Vendor Acceptance`. The vendor texts `ACCEPT` (also `ACCEPT 22` or `ACCEPT ETA 22m`) or `DECLINE` to `POST /twilio/vendor-reply`. An acceptance puts the confirmed ETA on the map, the work order and a text to the driver, with its time in the audit log. Any correction creates Rev 2, marks Rev 1's acceptance `Superseded / Invalidated (Rev 2 Re-Dispatched)`, cancels that vendor and asks again. A late `ACCEPT` for Rev 1 is refused. A decline moves to the next qualified vendor, then to a supervisor.
- **Watch Live Calls.** A header button follows live Twilio PSTN calls, with no browser console setup, signed deployments included. Simulator and browser calls are left out.
- **The cold chain never fails open.** With cargo at 40°F or more, or a reefer alarm on, only a certified reefer technician is booked, even if an uncertified vendor covers every fault. Faults the technician can't fix are flagged for a second unit. With no certified technician in range, the call goes to a supervisor.
- **Emergency handoff that finishes the sentence.** The 911 notice can't be interrupted and plays out before the transfer. `<Dial action="/twilio/dial-status">` reports the outcome, and the driver hears fallback guidance only if nobody answered. The console says `Bridging to Supervisor…` until the supervisor's phone picks up.
- **No waiting on SMS.** The dispatch is spoken at once and the text sends in the background. The console shows `Sending SMS`, `SMS Sent`, `SMS Delivered` (from Twilio's delivery report) or `SMS Failed`.
- **Private by default.** Consoles receive a count of PIN digits, never the digits. Without the operator key, Reset works only on simulator calls, so a visitor can't end a phone call or erase its records. Phone numbers, PINs and CallSids split by invisible characters are masked in live views and exports.

## New in v2.5

- **Redaction reads through invisible characters.** A phone number or key split by zero-width spaces, soft hyphens, byte order marks or bidi marks is masked in the audit export and the shift brief. The server does this, and the browser checks the brief again. No-break and thin spaces count as spaces. Removing an invisible character cannot glue a word onto a number and let it through, and Spanish accents stay as typed.
- **One demo script for the whole story.** [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) runs both breakdowns, the shift brief, the audit export and the A4 work order in 2:50, with a browser-only fallback.

## New in v2.4

- **Shift brief.** The **Shift brief** button rolls up the last 12 hours, one row per unit: SLA status, supervisor escalation, ticket, vendor, ETA, SLA margin and load. The totals are load value protected, SLA minutes saved against manual dispatch, dispatches resolved, EN↔ES mid-call handoffs and detention avoided. **Export Shift Brief (.md)** saves it as a morning handoff for the fleet VP, with phone numbers and keys redacted. The data comes from `GET /api/shift/summary`, which answers `401` without the key when `CONSOLE_API_KEY` is set.
- **Grounded, modeled ROI.** The figures are arithmetic over recorded tickets and events, two declared demo manifests (`$240,000` of pharma on Unit 418, `$68,000` of dairy and produce on Unit 205) and two stated assumptions: 15 minutes for a manual booking, plus 5 minutes of interpreter hold on calls that need Spanish. After both demo calls the brief shows `$308,000` protected, 38 minutes saved and 1 mid-call handoff. They are not measured savings.
- **Simulator isolation.** The browser simulator has its own socket, `/ws/sim`. It takes only `SIM-` IDs (or none), closes with `1008` otherwise, ignores caller numbers, and never takes a session that a phone or WebRTC call holds. It stays off when Twilio signatures are enforced.

## New in v2.3

- **Redacted audit log.** **Protocol → Export Audit Log (.json)** downloads `yardline-audit-<ticket>.json` (schema `yardline.audit/v1`): every ConversationRelay frame in and out with its offset in ms, the tool calls with latencies, the ticket revisions with a Rev 1 → Rev 2 diff, the SMS cards and the supervisor whisper brief. The server redacts it: DTMF and spoken PINs and `pin` arguments become `•`, phone numbers keep their last four digits, and Twilio and LLM keys are masked. The same file comes from `GET /api/session/{sessionId}/audit`, which answers `401` without the key when `CONSOLE_API_KEY` is set.
- **Cold-Chain & SLA Impact.** From Rev 2 on, the dispatch card and the A4 work order carry a short summary computed from the recorded revisions, tagged `Synthetic fleet SLA model`. Unit 418 shows ETA 59 → 19 min (40 min saved) and a 40 min margin on the 60-min SLA. Unit 205 shows the certified ThermoKing Mobile arriving 13 min inside the 45-min SLA with `+42°F` cargo. If the technician is late or not reefer certified, it says the load is at risk instead.

## Quickstart (no keys)

Needs Python 3.11+ and Node 22.

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
(cd web && npm ci && npm run build)
.venv/bin/uvicorn server.app:app --port 8092
```

Open <http://localhost:8092>. You don't need a `.env` file: the LLM runs as a mock and SMS is simulated.

**Quick look:** open <http://localhost:8092/?demo=1> (`UNIT-418`), <http://localhost:8092/?demo=2> (`UNIT-205`), or use the **Unit 418 / Unit 205** shift switcher and **Demo Call** in the top bar. Each guided call plays over the real `/ws/sim` simulator in a fresh session that leaves yours alone:

1. **Unit 418 (`?demo=1`, PIN `4812`, 60-min SLA):** Marco Ruiz reports a blown steer tire at I-80 MP 142 EB and asks for Miller, who accepts. He then barges in speaking Spanish to move to MP 146 and add a reefer fault. Miller's acceptance is voided, Prairie Rapid takes Rev 2 and accepts, and compressor smoke triggers the Supervisor Whisper Brief.
2. **Unit 205 (`?demo=2`, PIN `7390`, 45-min cold-chain SLA):** Elena Morales calls in Spanish from I-80 MP 184 WB near Gothenburg, NE with a `+38°F` reefer compressor alarm on Fresh Dairy & Produce. Only certified **`Platte Valley ThermoKing Mobile`** is offered the job, although `Sandhills Road & Tire` is closer. She barges in with `+42°F` and a flat tire. ThermoKing must accept Rev 2, and a second unit for the tire is flagged, not booked.
3. **Dispatch Work Order & 4-Step Ribbon:** Click **Work order** in the top bar at any time to open the A4-printable physical ticket (with tilted keypad PIN stamp, PO authorization, SLA margin, impact summary, revision log, and side-by-side English + Spanish call summary) or **Copy brief** for Slack/SMS handoff.
4. **Audit log:** Open **Protocol** and click **Export Audit Log (.json)** to download the redacted record of the call.
5. **Shift brief:** Run both demos, click **Shift brief**, then **Export Shift Brief (.md)**.

**Stop demo** ends it. Ring, keypad tones and chime play only after you have clicked or pressed a key, so a `?demo=1` page load is silent until then; the bell button mutes them. The browser's OS voice stays off. A server that enforces Twilio signatures rejects the simulator, so the button is disabled there.

To drive the call yourself:

1. Click **Answer Line**.
2. Click the cue under the driver line. It dials PIN `4812` and reports a blowout at milepost 142.
3. Click **Vendor texts “ACCEPT 22”** on the work order to answer as the vendor.
4. Run the next cue, or the Spanish one. The acceptance is voided and Rev 2 waits for its own. Press **B** while the dispatcher is speaking to barge in.
5. Run the last cue to escalate.

For frontend development, keep the server on 8092 and run `cd web && npm run dev` (port 5175).

Demo drivers: PIN `4812` is UNIT-418 (Marco Ruiz, Volvo VNL 860, cold-chain pharmaceuticals `-4°F`, 60-min critical SLA, I-80 MP 120–170). PIN `7390` is UNIT-205 (Elena Morales, Freightliner Cascadia, perishable dairy & produce `+38°F` reefer alarm, 45-min critical SLA, Spanish-first, I-80 MP 171–200).

## Twilio setup

Copy `.env.example` to `.env`, fill in what you use, and replace or blank `PUBLIC_BASE_URL`. Full instructions are in [docs/DEPLOY_TWILIO.md](docs/DEPLOY_TWILIO.md).

| Channel | Setup |
| --- | --- |
| PSTN | Set `PUBLIC_BASE_URL` and `TWILIO_AUTH_TOKEN`. Point the number's voice webhook (`POST`) to `/twiml/voice`, then click **Watch Live Calls** |
| SMS | Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` |
| Vendor replies | Point the number's messaging webhook (`POST`) to `/twilio/vendor-reply`. Set `VENDOR_SMS_NUMBER` to the vendor phone, or let any phone answer with the code shown on the console |
| WebRTC | Set the API key and TwiML App SID, then click **Via Twilio** in the console. Tokens are same-origin and rate-limited per IP |
| Warm handoff | Set `SUPERVISOR_TRANSFER_NUMBER`, and optionally `BACKUP_DISPATCH_NUMBER` for the fallback message |

Once `TWILIO_AUTH_TOKEN` is set, signature checks are on and the browser simulator is rejected.

## Deploy

`Dockerfile`, `fly.toml` and `render.yaml` are included. Run exactly one instance, with a volume at `/data`.

## Tests

496 tests across pytest (290) and Vitest (206).

```sh
.venv/bin/pytest -q
(cd web && npm test)
```

## Limits

- Fleet, vendors and PINs are demo data. No real vendor is contacted: offers go to `VENDOR_SMS_NUMBER` or stay on the console.
- The PIN lockout (5 tries, then 60 seconds) is in memory and per caller number.
- With `CONSOLE_API_KEY` unset, session state and the audit log are readable by anyone who knows the session ID. The shift brief and Watch Live Calls (both redacted) are open to anyone who can reach the server. Without a registered vendor phone, anyone who sees an offer code can answer it. For anything real, set the key (enter it under **Protocol → Operator console key**) and `VENDOR_SMS_NUMBER`.
- An acceptance can't be withdrawn by text. A second unit is flagged for the other fault, not booked.
- `SMS Delivered` needs `PUBLIC_BASE_URL`, so Twilio can report delivery. Without it a text stays at `SMS Sent`.
- On live Twilio calls, emergency handoff completion tracks ConversationRelay `events="speaker-events"` (`agentSpeaking="off"`) with a bounded timer fallback if an event is missed; browser simulator sessions (`/ws/sim`) use the notice's estimated length.
- A vendor's answer is texted to the driver from a number held in memory for up to 2 hours. After a restart that text is skipped.
- With signature checks off, `/ws/relay` still accepts any client. Keep them on for anything public.
- The audit log covers the session's latest call, plus that caller's ticket revisions and SMS cards. Wire frames are held in memory (up to 5,000 per call), so a restart clears them.
- Audit redaction is pattern-based. It masks digits and spoken single digits in English and Spanish, but not a PIN said as compound numbers ("forty-eight twelve", "double one"), which the dispatcher does not accept as a PIN either. It can also miss a number written with full-width digits or typographic dashes, or run into an extension (`555-0123x45`).
- The impact and shift figures come from demo vendor ETAs, demo load manifests and an assumed manual baseline. They are not measured savings.
- The shift brief counts one incident per unit, its latest ticket. It does not track whether the roadside repair was completed.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Deployment and Twilio](docs/DEPLOY_TWILIO.md)
- [Demo video script](docs/DEMO_SCRIPT.md)
- [Devpost submission](docs/DEVPOST_SUBMISSION.md)

## License

[MIT](LICENSE)
