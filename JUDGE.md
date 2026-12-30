# Yardline v2.10.0 · 30-second judge walkthrough

**Twilio Voice AI Hackathon · Track 1 · The Voice AI Agent**

Start Yardline with the [no-keys Quickstart](README.md#quickstart-no-keys), then open [the Unit 418 guided replay](http://localhost:8092/?demo=1). The four steps run automatically in the console, with the same relay turn handler used for phone calls.

| Replay step | Watch for |
| --- | --- |
| PIN and first dispatch | The driver keys in the PIN, reports a tire blowout at MP 142, and Miller accepts Rev 1. |
| Bilingual barge-in | The driver cuts in and switches to Spanish. The **Transcript** keeps only the words already heard. The **Voice Latency & Barge-In Telemetry** strip records the cutover and shows TTFT, tool time and total turn time alongside p50/p95. This covers real-time speech, interruptions and latency (criterion 1) and clear turn-taking (criterion 2). |
| Rev 2 re-dispatch | The correction moves the truck to MP 146 and adds a reefer fault. Miller’s Rev 1 acceptance is voided, Prairie Rapid accepts Rev 2, and **Void / re-dispatch** reaches `1`. |
| Supervisor whisper | Compressor smoke triggers the warm handoff. Read the **Supervisor Whisper Brief** in the console. On a configured live transfer, the supervisor hears this briefing privately before the caller is bridged. |
| Line glitch recovery | During a live simulated call, open **Protocol** and click **Test Line Glitch** to send an authentic ConversationRelay `error` frame (`64101`): Yardline cancels broken playback, speaks a natural bilingual EN/ES recovery prompt with keypad PIN fallback, throttles rapid error storms, and logs `errorRecoveryCount` in the telemetry strip and audit JSON. |

**Check turn-taking & live preflight.** On a live Twilio call, open **Transcript** to see the redacted “Driver speaking…” preview while the caller talks. On an open simulator call, open **Protocol** to inspect the live **Twilio Preflight (`/api/preflight`)** card (`DEMO MODE` / `LIVE READY`, HMAC, `/ws/relay`, SQLite WAL, Voice SDK, Vendor SMS) with **Re-check**, click **Test Live Caption** (`#sim-partial-caption`) to verify redacted `Driver speaking…` interim captions without a microphone, or click **Test Silence Nudge** before entering a PIN or after booking a ticket to hear the stage-aware check-in and watch the telemetry strip count increment.

**Open the evidence.** Click **Work order → Print work order**, then **Save as PDF** in the print dialog. The single A4 page includes revision history and the latency p50/p95 footer. Open **Protocol → Export Audit Log (.json)** for the per-turn timing, cutover samples and session summary under `voiceTelemetry`.

**Check the cold-chain rule.** Open [the Unit 205 replay](http://localhost:8092/?demo=2). At +42°F with a flat tire, Rev 2 goes to certified Platte Valley ThermoKing Mobile. The console flags the tire for a second unit and keeps the refrigerated load with the specialist.

**Check live-call readiness.** Open [`/api/preflight`](http://localhost:8092/api/preflight). In the no-keys replay, SQLite should be ready and the LLM should show `mock`. On a configured HTTPS deployment, review each check for signed Twilio webhooks, the `/ws/relay` WSS route, Voice SDK token signing, inbound SMS `ACCEPT`, the LLM and SQLite. The JSON reports local readiness without revealing credentials. On that deployment, use **Watch Live Calls** and dial the Twilio number to see real phone-call telemetry and the supervisor bridge.
