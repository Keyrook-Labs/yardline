# Demo video script (2:50)

Two real phone calls with the web console on screen, then what the fleet gets afterward. The Devpost limit is under 3 minutes.

1. **Unit 418:** tire blowout at MP 142, Spanish barge-in to MP 146, smoke, supervisor handoff.
2. **Unit 205:** reefer alarm at MP 184, ThermoKing swap at +42°F.
3. **Shift brief** ($308,000 protected), **audit log** and **A4 work order**.

## Before recording

- [ ] Deployed per [DEPLOY_TWILIO.md](DEPLOY_TWILIO.md), SMS configured. The number's webhook ends in `?sessionId=YL-DEMO01`.
- [ ] Console open with `localStorage` session `YL-DEMO01`; `CONSOLE_API_KEY` unset.
- [ ] **Two driver phones,** A (Marco) and B (Elena), on speaker. From one number, call B takes over call A's ticket and the shift brief shows $68,000. The console's **Via Twilio** button can stand in for phone B.
- [ ] A third phone as `SUPERVISOR_TRANSFER_NUMBER`, on speaker, within reach of the mic.
- [ ] **Empty database for every take:** restart the server with a new `YARDLINE_DB_PATH` (on Fly or Render, for example `/data/take2.sqlite`). Reset clears only the latest caller, so it leaves phone A's ticket behind.
- [ ] Rehearse Marco's Spanish line. It is transcribed by the English model until the switch. If it is misheard, say "Hola" alone, wait for the reply, then say the rest (this uses up the "you cut me off" acknowledgement, so barge in again).
- [ ] Rehearse the handoff and confirm you hear the whole 911 sentence before the transfer.
- [ ] Screen-record the console and one SMS thread. Blur real phone numbers in the edit.

## Script

| Time | Say or do | Agent and screen | Caption / voiceover |
| --- | --- | --- | --- |
| 0:00 | Call A is already dialing. It answers. | "Yardline fleet dispatch. Say or enter your four-digit driver PIN…" | "A truck is down on I-80. This is a live phone call." |
| 0:05 | Press **4 8 1 2** over the greeting. | "Unit 418 verified. What happened on the road?" Marco Ruiz, Volvo VNL 860, pharma at **-4°F**, CRITICAL. | "Keypad PIN. The PIN is never stored." |
| 0:12 | Marco: "Steer tire blowout, milepost 142 eastbound. Miller did our last tire, send them." | "Dispatch DSP-8421, revision 1. Miller Heavy Wrecker, estimated arrival in 59 minutes…" | "Ticket Rev 1." |
| 0:22 | **Cut in mid-sentence:** "Hola, cambia a milla 146 y el refrigerador falló." | Agent stops. EN flips to ES. "Me interrumpió. Ajusto el reporte. Reporte DSP-8421, revisión 2. Prairie Rapid Tire & Reefer…" | "Barge-in plus a switch to Spanish." |
| 0:38 | Stay quiet. Zoom on the console. | Truck moves from MP 142 to 146. Diff: `milepost: 142 -> 146`, `issueType: tire -> reefer_and_tire`, `vendor: Miller -> Prairie Rapid`. Impact strip: **40 min saved**, ETA 59 → 19 min. | "One ticket, amended. Miller can't fix a reefer. Prairie Rapid can, 40 minutes sooner in our synthetic fleet model." |
| 0:48 | Marco: "¡Sale humo del compresor!" | "Si hay peligro inmediato, llame al 911. Voy a pasar el reporte al supervisor." Severity EMERGENCY. | "Smoke from the compressor." |
| 0:56 | Answer the supervisor phone. | Supervisor alone hears: "Yardline handoff briefing. EMERGENCY: Reported fire or smoke. Unit 418, driver Marco Ruiz, I-80 milepost 146 EB…" | "A private briefing before the bridge. The driver repeats nothing." |
| 1:12 | Supervisor: "Marco, are you clear of the trailer?" Marco: "Yes." Hang up both. | Both legs connected. | "Warm handoff complete." |
| 1:18 | Call B. Press **7 3 9 0**. | Console follows to Unit 205 and Spanish. "Unidad 205 verificada. La telemetría marca una alarma del refrigerador a 38 grados…" | "A second driver, Spanish-first, with dairy on board." |
| 1:28 | Elena: "Sonó la alarma del compresor del refrigerador. La temperatura está en 38 grados. Voy hacia el oeste en la milla 184, cerca de Gothenburg." | "Reporte DSP-8422, revisión 1. Sandhills Road & Tire…" | "Reefer alarm at milepost 184." |
| 1:40 | **Cut in after "Sandhills Road & Tire":** "¡Espere! La temperatura ya subió a 42 grados. Mande un técnico de ThermoKing." | "…La carga llegó a 42 grados y el límite es 40. Envío un técnico certificado… Platte Valley ThermoKing Mobile…" Rev 2. | "Over 40°F, only a certified reefer technician goes." |
| 2:00 | Hang up. Open **Shift brief**. | **$308,000** load value protected, **38** SLA minutes saved, 2 dispatches, 2 EN↔ES handoffs. | "The fleet VP's morning view. Modeled figures on synthetic data." |
| 2:12 | Click **Export Shift Brief (.md)** and open the file. | `yardline-shift-brief-<date>.md`: totals, follow-ups, one section per unit, callers as `•••• ` and four digits. | "One Markdown file for the handoff." |
| 2:20 | Close the brief. Open **Protocol**, click **Export Audit Log (.json)** and open the file. | `Saved yardline-audit-DSP-8422.json · PINs redacted`. `dtmf` frames read `•`, vendor phones `•••• 0177`, `revisions[1].diff` shows `reeferTempF` 38 → 42. | "Every frame and decision from the call, redacted on the server." |
| 2:32 | Close the drawer. Click **Work order**, then **Print work order**. | One A4 page for Unit 205: PIN stamp, `PO-8422-2`, SLA margin, revision log, English and Spanish summary. | "And a work order you can print." |
| 2:42 | Show the architecture diagram. | [architecture.svg](architecture.svg) | "ConversationRelay, FastAPI, six audited tools, SQLite. Yardline." |
| 2:50 | End. | | |

- The timings assume you trim dialing and dead air. The Spanish confirmations are long: if you run over, cut each one after the ETA.
- Book each ticket within a minute of answering. Minutes saved are measured from answer to booking, so a slower take shows less than 38.
- The console's **Barge-In** button only controls the browser simulator. On a phone call, talk over the agent.

## Without a phone

The browser replays run the same two breakdowns and need no Twilio account. After the [README quickstart](../README.md#quickstart-no-keys) build, start from an empty database:

```sh
YARDLINE_DB_PATH=.cache/take1.sqlite .venv/bin/uvicorn server.app:app --port 8092
```

1. Open <http://localhost:8092/?demo=1> and wait for **Guided replay complete**.
2. Click **Unit 205**, then **Demo Call**, and wait again.
3. Continue from the shift brief at 2:00.

The brief shows the same $308,000 and 38 minutes, with 1 EN↔ES handoff because Elena's replay is Spanish from the first word. Callers read `browser simulator`, and the audit file is still `yardline-audit-DSP-8422.json`.
