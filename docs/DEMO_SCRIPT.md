# Demo video script (2:48)

One real phone call, with the web console on screen. Keep the Devpost limit of under 3 minutes.

## Before recording

- [ ] Deployed per [DEPLOY_TWILIO.md](DEPLOY_TWILIO.md). Number webhook ends in `?sessionId=YL-DEMO01`.
- [ ] Console open with `localStorage` session `YL-DEMO01`; `CONSOLE_API_KEY` unset.
- [ ] `SUPERVISOR_TRANSFER_NUMBER` is a second phone, on speaker, within reach of the mic.
- [ ] Driver phone on speaker, keypad ready. Screen-record the console and the SMS thread.
- [ ] Ticket is clean. After a take, run `curl -X POST https://<host>/api/session/YL-DEMO01/reset` before restarting the server. Ticket numbers keep counting (8422, 8423); use a fresh database if you want `DSP-8421`.
- [ ] Rehearse the Spanish line. It is transcribed by the English model until the switch. If it is misheard, say "Hola" alone, wait for the reply, then say the rest (this uses up the "you cut me off" acknowledgement, so barge in again).
- [ ] Rehearse the handoff and confirm you hear the whole 911 sentence before the transfer.
- [ ] Blur real phone numbers in the edit.

## Script

| Time | Say or do | Agent and screen | Caption / voiceover |
| --- | --- | --- | --- |
| 0:00 | Call is already dialing. It answers. | "Yardline fleet dispatch. Say or enter your four-digit driver PIN…" | "A truck is down on I-80. This is a live phone call." |
| 0:07 | Press **4 8 1 2** over the greeting. | "Unit 418 verified. What happened on the road?" Plate: Marco Ruiz, Volvo VNL 860, reefer **-4°F**, SLA CRITICAL. | "Keypad PIN. The PIN is never stored." |
| 0:22 | "Steer tire blowout, milepost 142 eastbound. Miller did our last tire, send them." | Tools: `find_nearest_vendors`, `create_or_update_dispatch`, `send_sms_dispatch_card`. "Dispatch DSP-8421, revision 1. Miller Heavy Wrecker, estimated arrival in 59 minutes…" | "Ticket Rev 1." |
| 0:40 | **Cut in mid-sentence:** "Hola, cambia a milla 146 y el refrigerador falló." | Agent stops. Badge flips to ES-US. "Me interrumpió. Ajusto el reporte. Reporte DSP-8421, revisión 2…" | "Barge-in plus a switch to Spanish." |
| 1:00 | Stay quiet. Zoom on the console. | Map moves the truck from MP 142 to 146 and redraws the route. Diff: `milepost: 142 -> 146`, `issueType: tire -> reefer_and_tire`, `vendor: Miller -> Prairie Rapid`. **Cold-Chain & SLA Impact** strip: **40 min saved**, ETA 59 → 19 min. | "One ticket, amended. Miller can't fix a reefer, so Prairie Rapid takes it: 40 minutes sooner in our synthetic fleet model." |
| 1:15 | Show the driver's SMS. | `YARDLINE DSP-8421 Rev 2 \| UNIT-418 \| I-80 MP 146 EB \| reefer and tire \| Prairie Rapid Tire & Reefer \| ETA 19 min \| CRITICAL` | "The driver has it in writing." |
| 1:30 | Open the transcript, tool audit, and **Work order** sheet. | Heard text kept, unspoken tail marked; A4 physical work order shows PIN stamp, PO authorization, SLA margin, impact summary and bilingual EN/ES summary; click **Copy brief** or switch to **Unit 205** (`?demo=2`, MP 184 reefer alarm `+38°F → +42°F`, ThermoKing specialist swap, 13 min inside the 45-min SLA). | "Audited transcript plus a printable bilingual work order." |
| 1:45 | "¡Sale humo del compresor!" | "Si hay peligro inmediato, llame al 911. Voy a pasar el reporte al supervisor." `escalate_warm_handoff`, severity EMERGENCY. | "Driver: smoke from the compressor." |
| 2:00 | Answer the supervisor phone. | Supervisor alone hears: "Yardline handoff briefing. EMERGENCY: Reported fire or smoke. Unit 418, driver Marco Ruiz, I-80 milepost 146 EB…" | "A private briefing before the bridge. The driver doesn't repeat anything." |
| 2:18 | Supervisor: "Marco, I have revision 2. Are you clear of the trailer?" Driver: "Yes." | Both legs connected. | "Warm handoff complete." |
| 2:27 | Open **Protocol** and click **Export Audit Log (.json)**. Open the downloaded file. | `Saved yardline-audit-DSP-8421.json · PINs redacted`. In the file: `dtmf` frames read `•`, vendor phones read `•••• 0198`, and `revisions[1].diff` shows `etaMin` 59 → 19. | "Every frame and decision, exported with PINs redacted on the server." |
| 2:37 | Show the architecture diagram. | [architecture.svg](architecture.svg) | "ConversationRelay, FastAPI, six audited tools, SQLite. Yardline." |
| 2:48 | End. | | |

Say "compresor", not "refrigerador", in the smoke line. Naming the reefer again would replace the handoff packet's issue with `reefer` alone.

The console's **Barge-In** button only controls the browser simulator. On a phone call, talk over the agent.
