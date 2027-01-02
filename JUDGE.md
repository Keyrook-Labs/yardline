# Yardline v2.14.0 · 30-second judge walkthrough

**Twilio Voice AI Hackathon · Track 1 · The Voice AI Agent** · `489/489` automated tests PASS (`283` pytest + `206` Vitest)

Start Yardline with the [no-keys Quickstart](README.md#quickstart-no-keys), then open [the Unit 418 guided replay](http://localhost:8092/?demo=1). All four stages run automatically in the Industrial I-80 Dispatch Console over the same ConversationRelay turn handler used on live phone calls.

| Replay step | Watch for |
| --- | --- |
| PIN and first dispatch | The driver keys in the PIN, reports a tire blowout at MP 142, and Miller accepts Rev 1. Mixed EN/ES PINs and plates are redacted before broadcast or storage. |
| Bilingual barge-in | The driver cuts in and switches to Spanish. **Transcript** keeps only the words already heard. The **Voice Latency & Barge-In Telemetry** strip records exact cutover latency alongside TTFT, tool time, and session p50/p95. |
| Rev 2 re-dispatch | The correction moves the truck to MP 146 and adds a reefer fault. Miller's Rev 1 acceptance is voided, Prairie Rapid accepts Rev 2, and **Void / re-dispatch** reaches `1`. |
| Emergency whisper & `speaker-events` | Compressor smoke triggers the non-interruptible 911/supervisor warm handoff (`end` state is immutable once sent). On live Twilio calls, `events="speaker-events"` waits for `agentSpeaking="off"` (with bounded fallback) before returning the call to `/twiml/handoff` for the private **Supervisor Whisper Brief**. |
| Line glitch & silence recovery | Open **Protocol** during a live simulated call and click **Test Line Glitch** (`{"type":"error","code":64101}`) to verify credential redaction, calm bilingual recovery with keypad fallback, and anti-storm throttling. Live calls gate silence check-ins on real `agentSpeaking`/`clientSpeaking` events. |

**Check turn-taking, live preflight & offline `SHA-256` seal.** Open **Protocol** to inspect the live **Twilio Preflight (`/api/preflight`)** card (`DEMO MODE` / `LIVE READY`, HMAC, `/ws/relay`, SQLite WAL, Voice SDK, Vendor SMS, and `anthropic` / `openai` / `gemini-2.5-flash` LLM parity) with **Re-check**. Click **Test Live Caption** (`#sim-partial-caption`) to verify redacted `Driver speaking…` interim captions without a mic, or **Test Silence Nudge** to verify stage-aware check-ins. Click **Export Audit Log (.json)** to see live in-browser WebCrypto `SHA-256` verification (`SHA-256 … ✓`), or click **Verify Seal** to check any downloaded or tampered `.json` file offline.

**Open the evidence.** Click **Work order → Print work order** → **Save as PDF** for the single-page A4 dispatch sheet with revision history and latency p50/p95 footer.

**Check the cold-chain rule.** Open [the Unit 205 replay](http://localhost:8092/?demo=2). At `+42°F` with a flat tire, Rev 2 routes strictly to certified Platte Valley ThermoKing Mobile while flagging the tire for a second unit — never failing open to an uncertified shop.

**Check live-call readiness.** Open [`/api/preflight`](http://localhost:8092/api/preflight). In no-keys mode, SQLite reports ready and LLM reports `mock`. With `GEMINI_API_KEY` (or `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`) and Twilio HTTPS credentials configured, `liveReady` flips to `true` without exposing any secret, and **Watch Live Calls** follows real phone calls live.
