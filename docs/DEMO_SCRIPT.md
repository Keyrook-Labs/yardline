# Demo video script (2:50)

Two real phone calls with the web console on screen. The first 12 seconds carry the live call's audio. The Devpost limit is under 3 minutes.

1. **Unit 418:** tire blowout at MP 142, the vendor accepts by text, a Spanish barge-in moves the truck to MP 146 and voids that acceptance, the new vendor accepts, then smoke and a supervisor handoff.
2. **Unit 205:** reefer alarm at MP 184, only the certified technician is offered, then +42°F and a flat tire.
3. **Audit log**, **A4 work order** and **shift brief** ($308,000 protected).

## Before recording

- [ ] Deployed per [DEPLOY_TWILIO.md](DEPLOY_TWILIO.md) with SMS, the voice **and** messaging webhooks, `PUBLIC_BASE_URL`, `SUPERVISOR_TRANSFER_NUMBER` and `VENDOR_SMS_NUMBER`. `CONSOLE_API_KEY` unset.
- [ ] Four phones: **A** (Marco) and **B** (Elena) as drivers, **V** as the vendor (`VENDOR_SMS_NUMBER`) and **S** as the supervisor. A and S on speaker. Calling from two numbers keeps both units in the shift brief.
- [ ] Console open, **Watch Live Calls** clicked. It shows `Listening for live Twilio PSTN calls...`. No browser console setup is needed.
- [ ] **Empty database for every take:** restart the server with a new `YARDLINE_DB_PATH` (on Fly or Render, for example `/data/take2.sqlite`).
- [ ] Record phone A's speaker and the screen from the first ring, and check the level before the take.
- [ ] On phone V, open the thread from a test run so `ACCEPT 42` and `ACCEPT` are quick to send.
- [ ] Rehearse Marco's Spanish line. It is transcribed by the English model until the switch. If it is misheard, say "Hola" alone, wait for the reply, then say the rest.
- [ ] Rehearse the handoff and confirm you hear the whole 911 sentence before the transfer.
- [ ] Blur real phone numbers in the edit. The console already shows only the last four digits.

## Script

| Time | Say or do | Agent and screen | Caption / voiceover |
| --- | --- | --- | --- |
| 0:00 | Phone A calls. Its audio is on the track from the first ring. | "Yardline fleet dispatch. Say or enter your four-digit driver PIN…" The console switches to `Live PSTN call •••• 1234`. | "A truck is down on I-80. This is a live phone call." |
| 0:07 | Press **4 8 1 2** over the greeting. | "Unit 418 verified. What happened on the road?" PIN cells fill with dots, then Marco Ruiz, pharma at **-4°F**. | "The console only sees how many digits." |
| 0:12 | Marco: "Steer tire blowout, milepost 142 eastbound. Miller did our last tire, send them." | "Dispatch DSP-8421, revision 1. Miller Heavy Wrecker, estimated arrival in 59 minutes… pending their acceptance. I'm texting you the dispatch card." **Dispatched · Awaiting Vendor Acceptance**, dashed route. | "A booking isn't confirmed until the vendor says so." |
| 0:28 | Phone V gets the offer. Reply **`ACCEPT 42`**. | **Vendor Accepted · ETA Confirmed**, 42 ✓ on the map. Phone A gets "Miller Heavy Wrecker accepted. ETA 42 min." | "Miller confirms by text, with its own ETA." |
| 0:36 | Marco: "Actually, hang on." | "What should I change on the dispatch?" | |
| 0:40 | **Cut in mid-question:** "Hola, cambia a milla 146 y el refrigerador falló." | Agent stops and switches to Spanish. "Me interrumpió. Ajusto el reporte. Reporte DSP-8421, revisión 2. Prairie Rapid Tire & Reefer… pendiente de su confirmación. La revisión 1 de Miller queda cancelada." | "Barge-in, in Spanish. Miller's yes no longer counts." |
| 0:52 | Stay quiet. Zoom on the dock and map. | **Rev 1 · Superseded / Invalidated (Rev 2 Re-Dispatched)**, Miller struck through, truck at MP 146, **23 min saved** against the 42 Miller confirmed. Phone V gets `Rev 1 CANCELLED` and the Rev 2 offer. | "Miller can't fix a reefer. Rev 1 is voided and Rev 2 is offered." |
| 1:00 | Phone V: **`ACCEPT`**. | Rev 2 **Vendor Accepted**, 19 ✓. | "Rev 2 needs its own yes." |
| 1:06 | Marco: "¡Sale humo del compresor!" | "Si hay peligro inmediato, llame al 911. Voy a pasar el reporte al supervisor." `Speaking safety notice…`, then `Bridging to Supervisor…` | "The safety line plays in full before the transfer." |
| 1:16 | Answer phone S. | Supervisor alone hears: "Yardline handoff briefing. EMERGENCY: Reported fire or smoke. Unit 418…" Then **Warm Transfer · Connected**. | "A private briefing first. The driver repeats nothing." |
| 1:28 | Supervisor: "Marco, are you clear of the trailer?" Marco: "Yes." Hang up both. | **Supervisor Answered · Call completed**. | |
| 1:34 | Phone B calls. Press **7 3 9 0**. | The console follows the new call. "Unidad 205 verificada. La telemetría marca una alarma del refrigerador a 38 grados…" | "A second driver, Spanish-first, with dairy on board." |
| 1:42 | Elena: "Sonó la alarma del compresor del refrigerador. La temperatura está en 38 grados. Voy hacia el oeste en la milla 184, cerca de Gothenburg." | "Alarma del refrigerador activa: envío un técnico certificado. Reporte DSP-8422, revisión 1. Platte Valley ThermoKing Mobile…" Sandhills is closer and isn't offered. | "Closest isn't enough for a cold chain." |
| 1:56 | **Cut in after "ThermoKing Mobile":** "¡Espere! Ya subió a 42 grados y se ponchó una llanta." | "…La carga llegó a 42 grados y el límite es 40… Falta otra unidad para la llanta, aún sin reservar." | "A second unit is flagged for the tire. Never an uncertified shortcut." |
| 2:12 | Phone V: **`ACCEPT`**. Elena hangs up. | ThermoKing accepted, 31 ✓. | |
| 2:18 | Open **Protocol**, click **Export Audit Log (.json)** and open the file. | `yardline-audit-DSP-8422.json`: `dtmf` frames read `•`, the call SID reads `CA••••`, `vendorOffers` shows Rev 1 superseded and Rev 2 accepted. | "Every frame and decision, redacted on the server." |
| 2:28 | Close the drawer. Click **Work order**, then **Print work order**. | One A4 page: PIN stamp, "Accepted by the vendor", second unit, SLA margin, English and Spanish summary. | "A work order you can print." |
| 2:36 | Close the sheet. Open **Shift brief**. | **$308,000** load value protected, **38** SLA minutes saved, 2 dispatches, 2 EN↔ES handoffs. | "The fleet VP's morning view. Modeled figures on synthetic data." |
| 2:44 | Show the architecture diagram. | [architecture.svg](architecture.svg) | "ConversationRelay, FastAPI, seven audited tools, SQLite. Yardline." |
| 2:50 | End. | | |

- The timings assume you trim dialing and dead air. The Spanish confirmations are long: if you run over, cut each one after the ETA.
- Book each ticket within a minute of answering. Minutes saved are measured from answer to booking, so a slower take shows less than 38.
- The console's **Barge-in** button only controls the browser simulator. On a phone call, talk over the agent.
- Without `VENDOR_SMS_NUMBER`, text the code shown on the console instead: `ACCEPT KMTQ 42`.

## Without a phone

The browser replays run the same two breakdowns and need no Twilio account. Each one includes the vendor's replies. After the [README quickstart](../README.md#quickstart-no-keys) build, start from an empty database:

```sh
YARDLINE_DB_PATH=.cache/take1.sqlite .venv/bin/uvicorn server.app:app --port 8092
```

1. Open <http://localhost:8092/?demo=1> and wait for **Guided replay complete**. Rev 1 is accepted, voided by the barge-in, and Rev 2 accepted.
2. Click **Unit 205**, then **Demo Call**, and wait again.
3. Continue from the audit log at 2:18.

To click the vendor replies yourself, click **Answer line**, run the first cue, then **Vendor texts “ACCEPT 22”**, then the second cue.

The brief shows the same $308,000 and 38 minutes, with 1 EN↔ES handoff because Elena's replay is Spanish from the first word. Callers read `browser simulator`, and the audit file is still `yardline-audit-DSP-8422.json`. **Watch Live Calls** shows phone calls only, so it stays on `Listening…` during a replay.
