# Yardline

[![License: MIT](https://img.shields.io/badge/License-MIT-16181c.svg)](LICENSE)

Hands-free fleet and roadside dispatch over the phone, built on Twilio ConversationRelay.

A stranded driver calls, enters a PIN, and reports the problem. Yardline picks a roadside vendor, opens a ticket and texts a dispatch card. The driver can interrupt with a correction in English or Spanish, and an emergency goes to a supervisor who hears a private briefing first.

![End of the guided replay: supervisor whisper brief, revision 2 work order with its Cold-Chain & SLA Impact strip (40 min saved), 4-step workflow ribbon, SLA timer, and the truck relocated from milepost 142 to 146 on I-80](docs/screenshot-console.png)

![Printable A4 Fleet Breakdown Dispatch Work Order for UNIT-205 (Elena Morales, I-80 MP 184 WB, +38°F -> +42°F reefer alarm, ThermoKing swap, 13 min SLA margin impact summary, and bilingual English/Spanish call summary)](docs/screenshot-workorder.png)

![Shift operations & ROI brief drawer: $308,000 cold-chain load value protected, 38 SLA minutes saved, 2 dispatches, 1 EN↔ES mid-call handoff, then Unit 418 and Unit 205 ledger rows with SLA and escalation pills and the Export Shift Brief (.md) button](docs/screenshot-shift-brief.png)

![Yardline Architecture](docs/architecture.svg)

## New in v2.5

- **Redaction reads through invisible characters.** A phone number or key split by zero-width spaces, soft hyphens, byte order marks or bidi marks is masked in the audit export and the shift brief. The server does this, and the browser checks the brief again. No-break and thin spaces count as spaces. Removing an invisible character cannot glue a word onto a number and let it through, and Spanish accents stay as typed.
- **One demo script for the whole story.** [docs/DEMO_SCRIPT.md](docs/DEMO_SCRIPT.md) runs both breakdowns, the shift brief, the audit export and the A4 work order in 2:50, with a browser-only fallback.

## New in v2.4

- **Shift brief.** The **Shift brief** button rolls up the last 12 hours, one row per unit: SLA status, supervisor escalation, ticket, vendor, ETA, SLA margin and load. The totals are load value protected, SLA minutes saved against manual dispatch, dispatches resolved, EN↔ES mid-call handoffs and detention avoided. **Export Shift Brief (.md)** saves it as a morning handoff for the fleet VP, with phone numbers and keys redacted. The data comes from `GET /api/shift/summary`, which answers `401` without the key when `CONSOLE_API_KEY` is set.
- **Grounded, modeled ROI.** The figures are arithmetic over recorded tickets and events, two declared demo manifests (`$240,000` of pharma on Unit 418, `$68,000` of dairy and produce on Unit 205) and two stated assumptions: 15 minutes for a manual booking, plus 5 minutes of interpreter hold on calls that need Spanish. After both demo calls the brief shows `$308,000` protected, 38 minutes saved and 1 mid-call handoff. They are not measured savings.
- **Simulator isolation.** The browser simulator has its own socket, `/ws/sim`. It takes only `SIM-` IDs (or none), closes with `1008` otherwise, ignores caller numbers, and never takes a session that a phone or WebRTC call holds. It stays off when Twilio signatures are enforced.

## New in v2.3

- **Redacted audit log.** **Protocol → Export Audit Log (.json)** downloads `yardline-audit-<ticket>.json` (schema `yardline.audit/v1`): every ConversationRelay frame in and out with its offset in ms, the tool calls with latencies, the ticket revisions with a Rev 1 → Rev 2 diff, the SMS cards and the supervisor whisper brief. The server redacts it: DTMF and spoken PINs and `pin` arguments become `•`, phone numbers keep their last four digits, and Twilio and LLM keys are masked. The same file comes from `GET /api/session/{sessionId}/audit`, which answers `401` without the key when `CONSOLE_API_KEY` is set.
- **Cold-Chain & SLA Impact.** From Rev 2 on, the dispatch card and the A4 work order carry a short summary computed from the recorded revisions, tagged `Synthetic fleet SLA model`. Unit 418 shows ETA 59 → 19 min (40 min saved) and a 40 min margin on the 60-min SLA. Unit 205 shows the certified ThermoKing Mobile swap for `+42°F` cargo arriving 13 min inside the 45-min SLA. If the technician is late or not reefer certified, it says the load is at risk instead.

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

1. **Unit 418 (`?demo=1`, PIN `4812`, 60-min SLA):** Marco Ruiz reports a blown steer tire at I-80 MP 142 EB, then barges in speaking Spanish to move to MP 146 and add a reefer fault (Rev 2 vendor swap + map relocation) before compressor smoke triggers the Supervisor Whisper Brief.
2. **Unit 205 (`?demo=2`, PIN `7390`, 45-min cold-chain SLA):** Elena Morales calls in Spanish from I-80 MP 184 WB near Gothenburg, NE with a `+38°F` reefer compressor alarm on Fresh Dairy & Produce. A mid-sentence barge-in escalates cargo temperature to `+42°F` (above the `40°F` threshold), swapping from `Sandhills Road & Tire` to certified **`Platte Valley ThermoKing Mobile`** (`PO-8422-2`) with live SLA margin tracking.
3. **Dispatch Work Order & 4-Step Ribbon:** Click **Work order** in the top bar at any time to open the A4-printable physical ticket (with tilted keypad PIN stamp, PO authorization, SLA margin, impact summary, revision log, and side-by-side English + Spanish call summary) or **Copy brief** for Slack/SMS handoff.
4. **Audit log:** Open **Protocol** and click **Export Audit Log (.json)** to download the redacted record of the call.
5. **Shift brief:** Run both demos, click **Shift brief**, then **Export Shift Brief (.md)**.

**Stop demo** ends it. Ring, keypad tones and chime play only after you have clicked or pressed a key, so a `?demo=1` page load is silent until then; the bell button mutes them. The browser's OS voice stays off. A server that enforces Twilio signatures rejects the simulator, so the button is disabled there.

To drive the call yourself:

1. Click **Answer Line**.
2. Click the cue under the driver line. It dials PIN `4812` and reports a blowout at milepost 142.
3. Run the next cue, or the Spanish one. Press **B** while the dispatcher is speaking to barge in.
4. Run the last cue to escalate.

For frontend development, keep the server on 8092 and run `cd web && npm run dev` (port 5175).

Demo drivers: PIN `4812` is UNIT-418 (Marco Ruiz, Volvo VNL 860, cold-chain pharmaceuticals `-4°F`, 60-min critical SLA, I-80 MP 120–170). PIN `7390` is UNIT-205 (Elena Morales, Freightliner Cascadia, perishable dairy & produce `+38°F` reefer alarm, 45-min critical SLA, Spanish-first, I-80 MP 171–200).

## Twilio setup

Copy `.env.example` to `.env`, fill in what you use, and replace or blank `PUBLIC_BASE_URL`. Full instructions are in [docs/DEPLOY_TWILIO.md](docs/DEPLOY_TWILIO.md).

| Channel | Setup |
| --- | --- |
| PSTN | Set `PUBLIC_BASE_URL` and `TWILIO_AUTH_TOKEN`. Point the number's voice webhook (`POST`) to `/twiml/voice?sessionId=YL-DEMO01` |
| SMS | Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` |
| WebRTC | Set the API key and TwiML App SID, then click **Twilio** in the console. Tokens are same-origin and rate-limited per IP |
| Warm handoff | Set `SUPERVISOR_TRANSFER_NUMBER` |

Once `TWILIO_AUTH_TOKEN` is set, signature checks are on and the browser simulator is rejected.

## Deploy

`Dockerfile`, `fly.toml` and `render.yaml` are included. Run exactly one instance, with a volume at `/data`.

## Tests

371 tests: 193 pytest and 178 Vitest.

```sh
.venv/bin/pytest -q
(cd web && npm test)
```

## Limits

- Fleet, vendors and PINs are demo data, and vendors are not contacted.
- The PIN lockout (5 tries, then 60 seconds) is in memory and per caller number.
- With `CONSOLE_API_KEY` unset, session state and the audit log are readable by anyone who knows the session ID, and the shift brief by anyone who can reach the server. Set it and enter it under **Protocol → Operator console key**.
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
