"""YARDLINE's FastAPI entry point."""

import asyncio
import json
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4
from xml.etree.ElementTree import Element, SubElement, tostring

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from fastapi.routing import APIWebSocketRoute
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from requests import RequestException
from starlette.datastructures import FormData
from twilio.base.exceptions import TwilioException

from .acceptance import find_offers, parse_reply, vendor_number
from .audit import audit_filename
from .db import Database
from .fleet import SMS_TABLES, fleet_shifts, record_sms_status, whisper_briefing
from .llm import PROVIDERS
from .relay import GREETINGS, LiveCallProtected, Relay
from .twilio_security import (
    authorized_twilio, check_key, env_enabled, mint_voice_token, public_url, signature_required, twilio_client,
    valid_e164, valid_session_id,
)

ROOT = Path(__file__).resolve().parents[1]
VERSION = "2.14.0"
LOOPBACK_ORIGIN = r"https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?"


class OutboundCall(BaseModel):
    to: str
    sessionId: str = "demo"


class SimulatedReply(BaseModel):
    decision: Literal["accept", "decline"]
    etaMin: int | None = Field(None, ge=1, le=240)
    # An older revision can be answered to show that a voided offer is refused.
    rev: int | None = Field(None, ge=1)


def dial_fallback(language, emergency):
    """Spoken only when the supervisor did not answer."""
    number = os.getenv("BACKUP_DISPATCH_NUMBER", "").strip()
    digits = " ".join(number.lstrip("+")) if valid_e164(number) else None
    if language == "es-US":
        backup = f"la línea de despacho de respaldo al {digits}" if digits else "la línea de despacho de respaldo de su flota"
        if emergency:
            return ("El supervisor no contestó. Si hay peligro inmediato, cuelgue y llame al 911 ahora. "
                    f"Después llame a {backup}. Su reporte quedó guardado.")
        return (f"El supervisor no contestó. Por favor llame a {backup}. Su reporte quedó guardado. "
                "Si esto se vuelve una emergencia, llame al 911.")
    backup = f"the backup dispatch line at {digits}" if digits else "your fleet's backup dispatch line"
    if emergency:
        return ("The supervisor did not answer. If anyone is in immediate danger, hang up and call 911 now. "
                f"Then call {backup}. Your report is saved.")
    return (f"The supervisor did not answer. Please call {backup}. Your report is saved. "
            "If this becomes an emergency, call 911.")


def vendor_answer(outcome, offer):
    """The text sent back to the vendor."""
    job = f"{offer['ticket_id']} Rev {offer['rev']}" if offer else "That job"
    if outcome == "accepted":
        return f"Confirmed: {job} accepted, ETA {offer['eta_min']} min."
    if outcome == "declined":
        return f"Noted: {job} declined."
    if outcome == "superseded":
        newer = offer.get("superseded_by_rev")
        return f"Not accepted: {job} was replaced{f' by Rev {newer}' if newer else ''}. Do not roll."
    if outcome in ("already_accepted", "already_declined"):
        return f"{job} was {outcome.replace('_', ' ')}."
    return f"{job} can no longer be answered."


async def twilio_form(request):
    # Twilio Voice webhooks use application/x-www-form-urlencoded.
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 64 * 1024:
            raise HTTPException(413, "Webhook payload too large")
    try:
        form = FormData(parse_qsl(body.decode("utf-8"), keep_blank_values=True, max_num_fields=256))
    except (UnicodeError, ValueError):
        raise HTTPException(400, "Invalid Twilio form") from None
    if not authorized_twilio(request, form):
        raise HTTPException(403, "Invalid Twilio signature")
    return form


def voice_sdk_ready():
    names = ("TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "TWILIO_TWIML_APP_SID")
    return all(os.getenv(name) for name in names)


def twiml(root):
    return Response(tostring(root, encoding="utf-8", xml_declaration=True), media_type="application/xml")


def create_app(db_path=None):
    @asynccontextmanager
    async def lifespan(app):
        app.state.relay = Relay(Database(db_path))
        yield
        await app.state.relay.drain()

    app = FastAPI(title="YARDLINE", version=VERSION, lifespan=lifespan)
    external = urlsplit(os.getenv("PUBLIC_BASE_URL", ""))
    origins = [f"{external.scheme}://{external.netloc}"] if external.netloc else []
    app.add_middleware(
        CORSMiddleware, allow_origins=origins, allow_origin_regex=LOOPBACK_ORIGIN,
        allow_methods=["GET", "POST"], allow_headers=["Authorization", "Content-Type", "X-Console-Api-Key", "X-Outbound-Api-Key"],
    )

    @app.middleware("http")
    async def cache_control(request, call_next):
        response = await call_next(request)
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    def console_access(connection):
        return check_key(connection, "CONSOLE_API_KEY", "X-Console-Api-Key")

    def trusted_origin(connection):
        origin = connection.headers.get("origin")
        secure = connection.url.scheme in {"https", "wss"}
        same_origin = f"{'https' if secure else 'http'}://{connection.url.netloc}"
        if origin:
            return origin == same_origin or origin in origins or re.fullmatch(LOOPBACK_ORIGIN, origin) is not None
        # Browsers omit Origin on same-origin GETs; Fetch Metadata still identifies cross-site requests.
        return connection.headers.get("sec-fetch-site", "same-origin") in {"same-origin", "none"}

    def require_console_for_export(request):
        # A download without a valid key answers 401.
        if not console_access(request):
            raise HTTPException(401, "Operator console key required",
                                headers={"WWW-Authenticate": 'Bearer realm="yardline-console"'})

    def check_session(request, session_id):
        if not console_access(request):
            raise HTTPException(403, "Invalid console API key")
        if not valid_session_id(session_id):
            raise HTTPException(400, "Invalid session ID")

    @app.get("/api/health")
    async def health():
        twilio_ready = bool(os.getenv("TWILIO_ACCOUNT_SID") and os.getenv("TWILIO_AUTH_TOKEN") and os.getenv("TWILIO_PHONE_NUMBER"))
        active_calls = sum(1 for c in app.state.relay.connections.values() if c.active)
        return {
            "status": "ok",
            "version": app.version,
            "llmProvider": app.state.relay.llm.provider,
            "twilioConfigured": twilio_ready,
            "voiceSdkConfigured": voice_sdk_ready(),
            "outboundEnabled": env_enabled("OUTBOUND_CALL_ENABLED"),
            "smsEnabled": twilio_ready,
            "signatureEnforced": signature_required(),
            "phoneNumber": os.getenv("TWILIO_PHONE_NUMBER") or None,
            "activeCalls": active_calls,
        }

    @app.get("/api/preflight")
    async def preflight(request: Request):
        # Report local wiring and configuration only. Values from environment variables,
        # request headers and SDK exceptions never enter the response.
        relay = app.state.relay
        enforced = signature_required()
        signature_ready = enforced and bool(os.getenv("TWILIO_AUTH_TOKEN"))
        relay_registered = any(isinstance(route, APIWebSocketRoute) and route.path == "/ws/relay"
                               for route in app.routes)
        voice_registered = any(route.path == "/twiml/voice" and "POST" in getattr(route, "methods", ())
                               for route in app.routes)
        sms_registered = any(route.path == "/twilio/vendor-reply" and "POST" in getattr(route, "methods", ())
                             for route in app.routes)
        try:
            base = os.getenv("PUBLIC_BASE_URL", "").strip()
            target = urlsplit(base or str(request.base_url))
            https_configured = target.scheme == "https" and bool(target.hostname) and target.username is None
        except ValueError:
            https_configured = False
        sdk_configured = voice_sdk_ready()
        sdk_ready = False
        if sdk_configured:
            try:
                sdk_ready = bool(mint_voice_token("yardline-preflight"))
            except Exception:
                # The SDK can raise exceptions containing credential material.
                pass
        provider = relay.llm.provider if relay.llm.provider in PROVIDERS else "mock"
        provider_ready = provider in PROVIDERS and bool(os.getenv(PROVIDERS[provider][0]))
        checks = {
            "twilioWebhookSignature": {"enforced": enforced, "ready": signature_ready},
            "conversationRelayWss": {
                "path": "/ws/relay", "registered": relay_registered, "voiceWebhookRegistered": voice_registered,
                "httpsConfigured": https_configured,
                "ready": relay_registered and voice_registered and https_configured and signature_ready,
            },
            "voiceSdkBrowserToken": {"path": "/api/twilio/token", "configured": sdk_configured, "ready": sdk_ready},
            "smsVendorAcceptWebhook": {
                "path": "/twilio/vendor-reply", "registered": sms_registered,
                "ready": sms_registered and https_configured and signature_ready,
            },
            "llmProvider": {"provider": provider, "mode": "live" if provider_ready else "mock", "ready": provider_ready},
            "sqliteWrite": {"ready": await asyncio.to_thread(relay.db.write_healthy)},
        }
        return {"version": app.version, "liveReady": all(check["ready"] for check in checks.values()), "checks": checks}

    @app.post("/twiml/voice")
    async def voice(request: Request):
        form = await twilio_form(request)
        root = Element("Response")
        callback = public_url(request, path="/twiml/handoff") if external.netloc else "/twiml/handoff"
        connect = SubElement(root, "Connect", action=callback, method="POST")
        ws_url = urlsplit(public_url(request, websocket=True, path="/ws/relay"))
        # ?lang=es-US starts a Spanish-speaking driver's call in Spanish.
        requested = request.query_params.get("lang")
        language = requested if requested in GREETINGS else "en-US"
        relay = SubElement(connect, "ConversationRelay", {
            "url": urlunsplit(ws_url._replace(scheme="wss")),
            "dtmfDetection": "true", "interruptible": "true", "partialPrompts": "true",
            "partialPromptOnHangup": "false", "events": "speaker-events",
            "reportInputDuringAgentSpeech": "any", "welcomeGreeting": "",
            "language": language, "ttsLanguage": language, "transcriptionLanguage": language,
        })
        tts_provider = os.getenv("TTS_PROVIDER", "").strip() or "Google"
        stt_provider = os.getenv("TRANSCRIPTION_PROVIDER", "").strip() or "Google"
        speech_model = os.getenv("SPEECH_MODEL", "").strip() or "telephony"
        voice_en = os.getenv("TTS_VOICE_EN", "").strip() or "en-US-Neural2-F"
        voice_es = os.getenv("TTS_VOICE_ES", "").strip() or "es-US-Neural2-A"
        for code, voice_id in (("en-US", voice_en), ("es-US", voice_es)):
            SubElement(relay, "Language", code=code, ttsProvider=tts_provider, voice=voice_id,
                       transcriptionProvider=stt_provider, speechModel=speech_model)
        session_id = request.query_params.get("sessionId") or form.get("sessionId") or form.get("SessionId")
        if valid_session_id(session_id):
            SubElement(relay, "Parameter", name="sessionId", value=session_id)
        if requested in GREETINGS:
            SubElement(relay, "Parameter", name="language", value=language)
        if str(form.get("Direction", "")).startswith("outbound"):
            SubElement(relay, "Parameter", name="outbound", value="true")
        return twiml(root)

    @app.post("/twiml/handoff")
    async def handoff(request: Request):
        form = await twilio_form(request)
        try:
            packet = json.loads(form.get("HandoffData", "null"))
        except (ValueError, RecursionError):
            packet = None
        root = Element("Response")
        if not isinstance(packet, dict) or not packet:
            if form.get("SessionStatus") in {"failed", "error"} or form.get("ErrorCode") or form.get("ErrorMessage"):
                SubElement(root, "Say").text = (
                    "The dispatch connection ended unexpectedly. If anyone is in immediate danger, hang up and call 911 now, "
                    "or call back."
                )
            return twiml(root)
        briefing = whisper_briefing(packet.get("summary") or packet.get("reason") or "A supervisor was requested.")
        number = os.getenv("SUPERVISOR_TRANSFER_NUMBER")
        if valid_e164(number):
            reference = app.state.relay.db.save_briefing(briefing)
            url = public_url(request, path=f"/twiml/handoff/briefing/{reference}")
            action = public_url(request, path="/twilio/dial-status") if external.netloc else "/twilio/dial-status"
            dial = SubElement(root, "Dial", answerOnBridge="true", action=action, method="POST")
            SubElement(dial, "Number", url=url, method="POST").text = number
            app.state.relay.set_handoff_status(form.get("CallSid"), "bridging")
        else:
            SubElement(root, "Say").text = briefing
            app.state.relay.set_handoff_status(form.get("CallSid"), "no_number")
        return twiml(root)

    @app.post("/twiml/handoff/briefing/{reference}")
    async def supervisor_briefing(request: Request, reference: str):
        form = await twilio_form(request)
        summary = app.state.relay.db.handoff_briefing(reference)
        if not summary:
            raise HTTPException(404, "Handoff briefing expired or unavailable")
        # Twilio fetches this once the supervisor's leg picks up.
        app.state.relay.set_handoff_status(form.get("ParentCallSid"), "answered")
        root = Element("Response")
        SubElement(root, "Say").text = summary
        return twiml(root)

    @app.post("/twilio/dial-status")
    async def dial_status(request: Request):
        """Twilio's <Dial action>: what became of the supervisor leg."""
        form = await twilio_form(request)
        root = Element("Response")
        if form.get("DialCallStatus") in {"completed", "answered"} and form.get("DialBridged") != "false":
            app.state.relay.set_handoff_status(form.get("CallSid"), "completed")
            return twiml(root)
        call = app.state.relay.set_handoff_status(form.get("CallSid"), "unavailable")
        # After a restart the call is unknown, so assume the most urgent case.
        language = call.state.language if call else "en-US"
        emergency = not call or not call.handoff or call.handoff["severity"] == "EMERGENCY"
        voice = "Google.es-US-Neural2-A" if language == "es-US" else "Google.en-US-Neural2-F"
        SubElement(root, "Say", language=language, voice=voice).text = dial_fallback(language, emergency)
        SubElement(root, "Hangup")
        return twiml(root)

    @app.post("/twilio/vendor-reply")
    async def vendor_reply(request: Request):
        """Inbound SMS from a vendor: ACCEPT or DECLINE."""
        form = await twilio_form(request)
        relay = app.state.relay
        root = Element("Response")

        def answer(text):
            SubElement(root, "Message").text = text
            return twiml(root)

        sender = str(form.get("From", ""))
        registered = vendor_number()
        if registered and sender != registered:
            return answer("This number is not registered as the Yardline vendor phone.")
        # Without a registered phone the code is the only proof, so guesses are limited.
        if not registered and not relay.db.allow_outbound(sender, None, 30, scope="vendor-reply"):
            return answer("Too many replies from this number. Try again in an hour.")
        reply = parse_reply(str(form.get("Body", ""))[:320])
        if not reply:
            return answer("Reply ACCEPT <code> <minutes> or DECLINE <code>.")
        offers = find_offers(relay.db, reply, registered=bool(registered))
        if not offers:
            return answer("No job matches that reply. Check the code on the Yardline console.")
        if len(offers) > 1:
            codes = " or ".join(f"ACCEPT {offer['code']}" for offer in offers[:4])
            return answer(f"{len(offers)} jobs are waiting. Add the code: {codes}.")
        outcome, offer = await relay.vendor_reply(offers[0]["id"], reply.decision, reply.eta_min, "sms")
        return answer(vendor_answer(outcome, offer))

    @app.post("/twilio/sms-status")
    async def sms_status(request: Request, kind: str, id: int):
        """Twilio's delivery report for a text Yardline sent."""
        form = await twilio_form(request)
        status = {"delivered": "delivered", "sent": "sent", "undelivered": "sms_failed", "failed": "sms_failed"}.get(
            form.get("MessageStatus"))
        if status and kind in SMS_TABLES:
            record_sms_status(app.state.relay.db, kind, id, status)
            app.state.relay.publish_caller(app.state.relay.db.sms_owner(SMS_TABLES[kind], id))
        return Response(status_code=204)

    @app.websocket("/ws/relay")
    async def relay_socket(ws: WebSocket):
        if not authorized_twilio(ws, websocket=True):
            await ws.close(code=1008)
            return
        # Past the check above, the signature was verified only if one was required.
        await app.state.relay.handle(ws, hmac_verified=signature_required())

    @app.websocket("/ws/sim")
    async def sim_socket(ws: WebSocket):
        # The browser simulator sends unsigned frames, so a server that demands signatures has none.
        # Like the console socket it takes this origin only, and the console key when one is set.
        if signature_required() or not trusted_origin(ws) or not console_access(ws):
            await ws.close(code=1008)
            return
        await app.state.relay.handle(ws, simulated=True)

    @app.websocket("/ws/console/{session_id}")
    async def console_socket(ws: WebSocket, session_id: str):
        if not trusted_origin(ws) or not valid_session_id(session_id) or not console_access(ws):
            await ws.close(code=1008)
            return
        await app.state.relay.console(ws, session_id)

    @app.websocket("/ws/live")
    async def live_socket(ws: WebSocket):
        # "Watch Live Calls". Phone calls only, under the same rules as the session console.
        if not trusted_origin(ws) or not console_access(ws):
            await ws.close(code=1008)
            return
        await app.state.relay.watch(ws)

    @app.get("/api/shifts")
    async def shifts(request: Request):
        if not console_access(request):
            raise HTTPException(403, "Invalid console API key")
        return {"shifts": fleet_shifts()}

    @app.get("/api/state/{session_id}")
    async def state(request: Request, session_id: str):
        check_session(request, session_id)
        return app.state.relay.snapshot(session_id)

    @app.post("/api/session/{session_id}/vendor-reply")
    async def simulated_vendor_reply(request: Request, session_id: str, data: SimulatedReply):
        """The console's stand-in for the vendor's text, for simulator calls (or the operator)."""
        check_session(request, session_id)
        relay = app.state.relay
        call = relay.hub.sessions.get(session_id)
        operator = check_key(request, "CONSOLE_API_KEY", "X-Console-Api-Key", required=True)
        if call and not call.simulated and not operator:
            raise HTTPException(403, "Protected: a live call's vendor answers by text message.")
        snapshot = relay.snapshot(session_id)
        ticket = snapshot["activeTicket"]
        rev = data.rev or (ticket and ticket["rev"])
        offer_id = ticket and relay.db.offer_id(ticket["ticketId"], rev)
        if not offer_id:
            raise HTTPException(409, "No dispatch is waiting for a vendor")
        outcome, _ = await relay.vendor_reply(offer_id, data.decision, data.etaMin, "console")
        return {"outcome": outcome, "snapshot": relay.snapshot(session_id)}

    @app.post("/api/session/{session_id}/reset")
    async def reset(request: Request, session_id: str):
        check_session(request, session_id)
        # Without a configured key nobody is the operator, and only simulator calls can be reset.
        operator = check_key(request, "CONSOLE_API_KEY", "X-Console-Api-Key", required=True)
        try:
            return await app.state.relay.reset(session_id, operator=operator)
        except LiveCallProtected:
            raise HTTPException(403, "Protected: a live Twilio call and its records can only be reset with the "
                                     "operator console key (CONSOLE_API_KEY).") from None

    @app.get("/api/session/{session_id}/audit")
    async def audit(request: Request, session_id: str):
        # The same key and session rules as above.
        require_console_for_export(request)
        check_session(request, session_id)
        document = app.state.relay.audit(session_id, version=app.version)
        body = json.dumps(document, ensure_ascii=False, indent=2).encode("utf-8", "replace")
        return Response(body, media_type="application/json", headers={
            "Content-Disposition": f'attachment; filename="{audit_filename(document, session_id)}"',
        })

    @app.get("/api/shift/summary")
    async def shift_summary(request: Request):
        # Lists every incident on the shift, so set CONSOLE_API_KEY wherever the data is real.
        require_console_for_export(request)
        return app.state.relay.shift_summary(version=app.version)

    @app.get("/api/twilio/token")
    async def voice_token(request: Request, identity: str | None = None):
        # CONSOLE_API_KEY, when set, gates tokens. Without it, same-origin browsers may mint
        # short-lived tokens under a per-IP hourly limit.
        if not console_access(request):
            raise HTTPException(403, "Invalid console API key")
        if not trusted_origin(request):
            raise HTTPException(403, "Voice SDK tokens are issued to the console origin only")
        if identity is None:
            identity = "yardline-" + uuid4().hex
        if not valid_session_id(identity):
            raise HTTPException(400, "Invalid Voice SDK identity")
        if not voice_sdk_ready():
            return {"available": False, "configured": False, "identity": identity, "token": None}
        try:
            limit = int(os.getenv("VOICE_TOKEN_RATE_LIMIT_PER_HOUR", "10"))
        except ValueError:
            raise HTTPException(503, "Invalid Voice SDK token rate limit configuration") from None
        if not app.state.relay.db.allow_voice_token(request.client.host if request.client else "", limit):
            raise HTTPException(429, "Voice SDK token rate limit exceeded", headers={"Retry-After": "3600"})
        ttl = 900
        return {"available": True, "configured": True, "identity": identity,
                "token": mint_voice_token(identity, ttl), "expiresIn": ttl}

    @app.post("/api/call/outbound")
    async def outbound(request: Request, data: OutboundCall):
        if not env_enabled("OUTBOUND_CALL_ENABLED"):
            raise HTTPException(503, "Outbound calls are disabled")
        if not check_key(request, "OUTBOUND_API_KEY", "X-Outbound-Api-Key", required=True):
            raise HTTPException(403, "Invalid outbound API key")
        if not valid_e164(data.to) or not valid_session_id(data.sessionId):
            raise HTTPException(422, "Provide an E.164 destination and valid session ID")
        try:
            limit = int(os.getenv("OUTBOUND_RATE_LIMIT_PER_HOUR", "3"))
        except ValueError:
            raise HTTPException(503, "Invalid outbound rate limit configuration") from None
        if not app.state.relay.db.allow_outbound(request.client.host if request.client else "", data.to, limit):
            raise HTTPException(429, "Outbound call rate limit exceeded", headers={"Retry-After": "3600"})
        client, from_number = twilio_client()
        if not client:
            return {"status": "simulated_call", "callSid": None, "sessionId": data.sessionId}
        callback = public_url(request, path="/twiml/voice")
        try:
            call = await asyncio.to_thread(
                client.calls.create, to=data.to, from_=from_number,
                url=callback + "?" + urlencode({"sessionId": data.sessionId}), method="POST",
            )
        except (TwilioException, RequestException):
            raise HTTPException(502, "Twilio could not start the outbound call") from None
        return {"status": call.status, "callSid": call.sid, "sessionId": data.sessionId}

    dist = ROOT / "web" / "dist"
    if dist.is_dir():
        app.mount("/", StaticFiles(directory=dist, html=True), name="web")
    return app


load_dotenv(ROOT / ".env")
app = create_app()
