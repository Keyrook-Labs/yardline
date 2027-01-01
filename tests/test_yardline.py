import asyncio
import base64
import hashlib
import hmac
import json
import re
import sys
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY as ANY_IDENTITY
from xml.etree import ElementTree

import httpx
import jwt
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from twilio.base.exceptions import TwilioRestException

from server.acceptance import parse_reply
from server.app import create_app
from server.audit import INVISIBLE, redact_text, redact_value, wire_record
from server.db import Database
from server.fleet import (
    SEGMENTS, DispatchState, create_or_update_dispatch, find_nearest_vendors, lookup_unit_telemetry,
    plan_turn, protect_transcript, send_sms_dispatch_card, verify_driver,
)
from server.llm import PROVIDERS, StreamingLLM, select_provider
from server.redaction import visible
from server.shift_summary import build_shift_summary
from server.telemetry import TurnTiming, percentiles
from server.twilio_security import valid_e164

PHONE = "+13085550123"
OTHER = "+13085550124"
BASE = "https://dispatch.example"
SECRET = "test-twilio-secret"


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for name in (
        "PUBLIC_BASE_URL", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER",
        "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "TWILIO_TWIML_APP_SID",
        "SUPERVISOR_TRANSFER_NUMBER", "ENFORCE_TWILIO_SIGNATURE", "OUTBOUND_CALL_ENABLED",
        "OUTBOUND_API_KEY", "OUTBOUND_RATE_LIMIT_PER_HOUR", "CONSOLE_API_KEY", "VOICE_TOKEN_RATE_LIMIT_PER_HOUR",
        "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "VENDOR_SMS_NUMBER", "BACKUP_DISPATCH_NUMBER",
        "YARDLINE_SILENCE_REPROMPT_SEC",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("LLM_PROVIDER", "auto")
    # The handoff waits for its notice to play before `end`; test_end_waits_for_the_notice covers that wait.
    monkeypatch.setattr("server.relay.playback_seconds", lambda text: 0)


@pytest.fixture
def db_path(tmp_path):
    return tmp_path / "test.sqlite"


@pytest.fixture
def client(db_path):
    with TestClient(create_app(db_path)) as connection:
        yield connection


def sign(url, params=None):
    message = url + "".join(key + value for key, value in sorted((params or {}).items()))
    return base64.b64encode(hmac.digest(SECRET.encode(), message.encode(), hashlib.sha1)).decode()


def without_clocks(text):
    """Epoch timestamps can contain any four digits, so PIN-leak checks look past them."""
    return re.sub(r'(openedAt|dispatchedAt|verifiedAt)\\?":\s*[0-9]+', "", text)


def operator_reset(client, monkeypatch, session="test"):
    """Reset as the operator: the only way to reset a call that came in on a Twilio socket."""
    monkeypatch.setenv("CONSOLE_API_KEY", "test-console")
    response = client.post(f"/api/session/{session}/reset", headers={"X-Console-Api-Key": "test-console"})
    monkeypatch.delenv("CONSOLE_API_KEY")
    assert response.status_code == 200
    return response


def speech(ws):
    parts = []
    while True:
        frame = ws.receive_json()
        assert frame["type"] == "text", frame
        parts.append(frame["token"])
        if frame["last"]:
            return "".join(parts)


def prompt(ws, text):
    ws.send_json({"type": "prompt", "voicePrompt": text, "last": True})


@contextmanager
def call(client, *, sid="CA-test", session="test", number=PHONE, headers=None, path="/ws/relay"):
    with client.websocket_connect(path, headers=headers or {}) as ws:
        ws.send_json({
            "type": "setup", "from": number, "to": "+13085550100", "callSid": sid,
            "sessionId": "VX-test", "customParameters": {"sessionId": session},
        })
        assert "Yardline" in speech(ws)
        yield ws


def state(client, session="test"):
    return client.get(f"/api/state/{session}").json()


def verify(ws, speech_pin="My PIN is 4812"):
    prompt(ws, speech_pin)
    return speech(ws)


def dispatch(ws, text="My tire blew out at milepost 142 eastbound"):
    prompt(ws, text)
    return speech(ws)


def test_health_and_default_snapshot(client):
    assert client.get("/api/health").json() == {
        "status": "ok",
        "version": "2.10.0",
        "llmProvider": "mock",
        "twilioConfigured": False,
        "voiceSdkConfigured": False,
        "outboundEnabled": False,
        "smsEnabled": False,
        "signatureEnforced": False,
        "phoneNumber": None,
        "activeCalls": 0,
    }
    response = client.get("/api/state/demo")
    assert response.headers["Cache-Control"] == "no-store"
    snapshot = response.json()
    assert set(snapshot) == {
        "sessionId", "active", "state", "unit", "vendors", "activeTicket", "revisions", "smsLog",
        "toolCalls", "transcripts", "protocolEvents", "handoffPacket", "latency", "hmacVerified",
        "vendorOffers", "vendorMessages", "handoffStatus", "vendorPhoneRegistered", "voiceTelemetry", "partialPrompt",
    }
    assert snapshot["state"]["milepost"] == 142
    assert not snapshot["active"]
    assert snapshot["partialPrompt"] is None
    assert snapshot["voiceTelemetry"] == {
        "source": None, "turns": [], "bargeIns": [], "revisionVoidRedispatchCount": 0,
        "errorRecoveryCount": 0, "errorRecoveries": [],
        "silenceRepromptCount": 0, "silenceReprompts": [],
        "summary": {metric: {"samples": 0, "p50Ms": None, "p95Ms": None} for metric in (
            "speechEndToFirstTokenMs", "toolExecMs", "totalTurnMs", "bargeInCutoverMs",
        )},
    }
    assert {row["vendorId"]: (row["distanceMiles"], row["liveEtaMin"]) for row in snapshot["vendors"]} == {
        "VND-PRAIRIE": (2, 19), "VND-APEX": (10, 36), "VND-MILLER": (12, 59),
    }


def test_cors(client):
    assert client.get("/api/health", headers={"Origin": "http://localhost:5173"}).headers[
        "access-control-allow-origin"
    ] == "http://localhost:5173"
    assert "access-control-allow-origin" not in client.get(
        "/api/health", headers={"Origin": "https://elsewhere.example"}
    ).headers


def test_twiml_voice(client):
    xml = ElementTree.fromstring(client.post("/twiml/voice", data={"From": PHONE}).text)
    connect = xml.find("Connect")
    assert connect.attrib == {"action": "/twiml/handoff", "method": "POST"}
    relay = connect.find("ConversationRelay")
    assert relay.get("url") == "wss://testserver/ws/relay"
    assert relay.get("dtmfDetection") == relay.get("interruptible") == "true"
    assert relay.get("partialPrompts") == "true"
    assert relay.get("welcomeGreeting") == ""
    assert {language.get("code") for language in relay.findall("Language")} == {"en-US", "es-US"}


def test_twiml_public_url_and_http_signature(monkeypatch, db_path):
    monkeypatch.setenv("PUBLIC_BASE_URL", BASE)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    payload = {"From": PHONE, "Direction": "outbound-api"}
    url = f"{BASE}/twiml/voice?sessionId=room_2"
    with TestClient(create_app(db_path)) as client:
        response = client.post("/twiml/voice?sessionId=room_2", data=payload, headers={
            "X-Twilio-Signature": sign(url, payload), "Origin": BASE,
        })
        assert response.status_code == 200
        assert response.headers["access-control-allow-origin"] == BASE
        connect = ElementTree.fromstring(response.text).find("Connect")
        relay = connect.find("ConversationRelay")
        assert connect.get("action") == BASE + "/twiml/handoff"
        assert relay.get("url") == "wss://dispatch.example/ws/relay"
        assert {p.get("name"): p.get("value") for p in relay.findall("Parameter")} == {
            "sessionId": "room_2", "outbound": "true",
        }
        assert client.post("/twiml/voice?sessionId=room_3", data=payload, headers={
            "X-Twilio-Signature": sign(url, payload),
        }).status_code == 403
        assert client.post("/twiml/voice", data=payload).status_code == 403


def test_signature_validates_duplicate_form_parameters(monkeypatch, client):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    url = "http://testserver/twiml/voice"
    signature = base64.b64encode(hmac.digest(SECRET.encode(), f"{url}From{PHONE}From{OTHER}".encode(), "sha1")).decode()
    response = client.post("/twiml/voice", content=f"From=%2B{OTHER[1:]}&From=%2B{PHONE[1:]}&From=%2B{PHONE[1:]}", headers={
        "content-type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature,
    })
    assert response.status_code == 200


@pytest.mark.parametrize("suffix", ["", "/"])
def test_ws_signature_accepts_only_signed_handshake(monkeypatch, db_path, suffix):
    monkeypatch.setenv("PUBLIC_BASE_URL", BASE)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    with TestClient(create_app(db_path)) as client:
        for signature in ("invalid", sign("wss://dispatch.example/ws/relay?x=wrong")):
            with pytest.raises(WebSocketDisconnect) as failure, client.websocket_connect(
                "/ws/relay?x=ok", headers={"x-twilio-signature": signature},
            ):
                pytest.fail("Unauthorized WebSocket accepted")
            assert failure.value.code == 1008
        with call(client, headers={
            "x-twilio-signature": sign(f"wss://dispatch.example/ws/relay{suffix}?x=ok"),
        }, path="/ws/relay?x=ok"):
            assert state(client)["active"]


def test_signature_enforcement_fails_closed_without_token(monkeypatch, client):
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "true")
    assert client.post("/twiml/voice").status_code == 403
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws/relay"):
        pytest.fail("Unsigned connection accepted")


def test_handoff_twiml_validates_signature_and_escapes_briefing(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    payload = {"HandoffData": json.dumps({"summary": "DSP-8421, Marco & supervisor <urgent>"})}
    uri = "http://testserver/twiml/handoff"
    assert client.post("/twiml/handoff", data=payload).status_code == 403
    response = client.post("/twiml/handoff", data=payload, headers={"X-Twilio-Signature": sign(uri, payload)})
    assert ElementTree.fromstring(response.text).findtext("Say") == (
        "Yardline handoff briefing. DSP-8421, Marco & supervisor <urgent>"
    )


def test_handoff_twiml_dials_only_with_packet(client, monkeypatch):
    monkeypatch.setenv("SUPERVISOR_TRANSFER_NUMBER", OTHER)
    assert ElementTree.fromstring(client.post("/twiml/handoff", data={"HandoffData": "not-json"}).text).find("Dial") is None
    response = client.post("/twiml/handoff", data={"HandoffData": '{"reason":"Supervisor requested"}'})
    assert ElementTree.fromstring(response.text).findtext("Dial/Number") == OTHER


@pytest.mark.parametrize(("pin", "unit", "name"), [
    ("4812", "UNIT-418", "Marco Ruiz"), ("7390", "UNIT-205", "Elena Morales"),
])
def test_pin_and_telemetry(pin, unit, name):
    result = verify_driver(pin)
    assert result["verified"] and result["piiRedacted"]
    assert result["unitId"] == unit and result["driverName"] == name
    assert not verify_driver(pin, "UNIT-000")["verified"]
    telemetry = lookup_unit_telemetry(unit)
    assert "SLA" in telemetry["slaAlert"] and telemetry["slaPriority"] == "CRITICAL"
    assert telemetry["reeferTempF"] == (-4 if unit == "UNIT-418" else 38)
    assert telemetry["slaMinutes"] == (60 if unit == "UNIT-418" else 45)


def test_dtmf_clear_and_verification(client):
    with call(client) as ws:
        for digit in "739*4812#":
            ws.send_json({"type": "dtmf", "digit": digit})
        spoken = speech(ws)
        assert "Unit 418 verified" in spoken and "UNIT-" not in spoken
        snap = state(client)
        assert snap["state"]["verified"] and snap["state"]["piiRedacted"]
        assert snap["unit"]["driverName"] == "Marco Ruiz"
        assert [item["name"] for item in snap["toolCalls"]] == ["verify_driver", "lookup_unit_telemetry"]
        assert snap["toolCalls"][0]["args"]["pin"] == "[redacted]"
        assert "4812" not in without_clocks(json.dumps(snap))


def test_dtmf_hash_submits_partial_invalid_pin(client):
    with call(client) as ws:
        for digit in "48#":
            ws.send_json({"type": "dtmf", "digit": digit})
        assert "didn't verify" in speech(ws)
        assert not state(client)["state"]["verified"]


def test_unit_hint_does_not_bypass_pin_and_pending_report_survives(client):
    with call(client) as ws:
        assert "four-digit" in dispatch(ws, "Unit 418, flat tire at milepost 146 westbound")
        assert state(client)["activeTicket"] is None
        assert "DSP-8421" in verify(ws, "four eight one two")
        ticket = state(client)["activeTicket"]
        assert (ticket["milepost"], ticket["direction"], ticket["issueType"]) == (146, "WB", "tire")


def test_license_disclosure_does_not_verify_or_persist(client):
    with call(client) as ws:
        prompt(ws, "My CDL number is 4812 TX84A-6152")
        speech(ws)
        snap = state(client)
        assert not snap["state"]["verified"]
        assert not snap["toolCalls"]
        assert "4812" not in json.dumps(snap)
        assert "TX84A" not in json.dumps(snap)


@pytest.mark.parametrize("spoken", ["4 eight 1 two", "48 12", "48 one two"])
def test_recognized_pin_stays_out_of_live_and_persisted_speech(client, spoken):
    with call(client) as ws:
        assert "418" in verify(ws, spoken)
        snap = state(client)
        assert snap["state"]["verified"]
        assert spoken not in json.dumps(snap)
        assert spoken not in json.dumps(audit(client))
        logs = client.app.state.relay.db
        stored = logs.dashboard(logs.caller_hash(PHONE), "CA-test")
        assert spoken not in json.dumps(stored)


@pytest.mark.parametrize("label", ["plate", "pl\u200bate", "placa", "matrícula"])
def test_plate_disclosure_is_neither_a_pin_nor_public_speech(client, label):
    with call(client) as ws:
        text = f"My {label} is 4812 ZTR-123"
        ws.send_json({"type": "prompt", "voicePrompt": text, "last": False})
        preview = until(lambda: state(client)["partialPrompt"])
        prompt(ws, text)
        speech(ws)
        snap = state(client)
        assert not snap["state"]["verified"] and not snap["toolCalls"]
        assert "ZTR" not in preview
        assert "ZTR" not in json.dumps([snap, audit(client)])


def test_nearest_vendor_prefers_full_capability_then_eta():
    vendors = find_nearest_vendors(146, "reefer_and_tire")["vendors"]
    assert vendors[0]["vendorId"] == "VND-PRAIRIE"
    assert (vendors[0]["distanceMiles"], vendors[0]["liveEtaMin"], vendors[0]["fullMatch"]) == (2, 19, True)
    assert all(not v["fullMatch"] for v in vendors[1:])
    assert [v["vendorId"] for v in find_nearest_vendors(142, "tow")["vendors"]] == ["VND-MILLER"]


def test_breakdown_dispatch_and_simulated_sms(client):
    with call(client) as ws:
        assert "Unit 418 verified" in verify(ws)
        assert "Prairie Rapid" in dispatch(ws)
        snap = state(client)
        assert snap["activeTicket"]["ticketId"] == "DSP-8421"
        assert snap["activeTicket"]["rev"] == 1
        assert snap["activeTicket"]["vendorId"] == "VND-PRAIRIE"
        assert snap["activeTicket"]["priority"] == "CRITICAL"
        assert snap["smsLog"][0]["status"] == "simulated_sms"
        assert snap["smsLog"][0]["body"] == (
            "YARDLINE DSP-8421 Rev 1 | UNIT-418 | I-80 MP 142 EB | tire | "
            "Prairie Rapid Tire & Reefer | ETA 19 min | CRITICAL | Awaiting vendor accept"
        )
        assert [item["name"] for item in snap["toolCalls"]][-3:] == [
            "find_nearest_vendors", "create_or_update_dispatch", "send_sms_dispatch_card",
        ]
        assert all(isinstance(tool["latencyMs"], int) for tool in snap["toolCalls"])


def test_amend_exact_diff_resend_and_noop(client):
    with call(client) as ws:
        verify(ws)
        dispatch(ws, "Flat at milepost 142, use Miller")
        assert "revision 2" in dispatch(ws, "Actually it's milepost 146, reefer too, get someone faster")
        snap = state(client)
        assert snap["revisions"][1]["changes"] == [
            "milepost: 142 -> 146", "issueType: tire -> reefer_and_tire", "vendor: Miller -> Prairie Rapid",
        ]
        assert [item["rev"] for item in snap["smsLog"]] == [1, 2]
        assert "MP 146" in snap["smsLog"][-1]["body"]
        assert "revision 3" in dispatch(ws, "Wait, milepost 149 westbound")
        assert state(client)["revisions"][-1]["changes"] == ["milepost: 146 -> 149", "direction: EB -> WB"]
        assert "unchanged" in dispatch(ws, "westbound milepost 149")
        assert len(state(client)["smsLog"]) == 3


def test_switch_to_alternative_vendor(client):
    with call(client) as ws:
        verify(ws)
        dispatch(ws, "My reefer compressor is out")
        assert "Apex" in dispatch(ws, "Switch vendor")
        assert state(client)["revisions"][-1]["changes"] == ["vendor: Prairie Rapid -> Apex"]


def test_language_frames_and_spanish_amendment(client):
    with call(client) as ws:
        prompt(ws, "Hola, mi PIN es cuatro ocho uno dos")
        assert ws.receive_json() == {"type": "language", "ttsLanguage": "es-US", "transcriptionLanguage": "es-US"}
        assert "verificada" in speech(ws)
        assert "revisión 1" in dispatch(ws, "Tengo una llanta dañada en la milla 142")
        assert "revisión 2" in dispatch(ws, "Cambiar a la milla 146")
        prompt(ws, "Back to English")
        assert ws.receive_json() == {"type": "language", "ttsLanguage": "en-US", "transcriptionLanguage": "en-US"}
        speech(ws)
        snap = state(client)
        assert snap["activeTicket"]["milepost"] == 146
        assert snap["state"]["language"] == "en-US"


def test_interrupt_rolls_back_exact_text_and_acknowledges_correction(client, db_path):
    with call(client) as ws:
        verify(ws)
        original = dispatch(ws)
        heard = original[:24]
        ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": heard, "durationUntilInterruptMs": 100})
        corrected = dispatch(ws, "Scratch that, milepost 146")
        assert corrected.startswith("You cut me off.")
        with Database(db_path).connection() as conn:
            row = conn.execute("SELECT text, interrupted_tail FROM transcripts WHERE interrupted_tail != ''").fetchone()
        assert tuple(row) == (heard, original[len(heard):])
        rollback = next(event for event in state(client)["protocolEvents"] if event["type"] == "rollback")
        assert rollback["data"] == {"utteranceUntilInterrupt": heard, "interruptedTail": original[len(heard):]}


def test_barge_in_cancels_active_provider_stream(client):
    closed = threading.Event()

    class SlowLLM:
        async def stream(self, response, language, *, deterministic=False):
            if deterministic:
                yield response
                return
            try:
                yield "First part "
                yield "second part"
                await asyncio.Event().wait()
            finally:
                closed.set()

    client.app.state.relay.llm = SlowLLM()
    with call(client) as ws:
        prompt(ws, "hello")
        assert ws.receive_json() == {"type": "text", "token": "First part ", "last": False}
        ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": "First"})
        assert closed.wait(2)
        assert dispatch(ws, "Actually, milepost 146").startswith("You cut me off.")
        row = next(row for row in state(client)["transcripts"] if row["interruptedTail"])
        assert (row["text"], row["interruptedTail"]) == ("First", " part ")


def test_warm_handoff_packet(client):
    with call(client) as ws:
        verify(ws)
        dispatch(ws)
        prompt(ws, "Get me a supervisor")
        assert "supervisor" in speech(ws)
        end = ws.receive_json()
        assert end["type"] == "end"
        packet = json.loads(end["handoffData"])
        snap = state(client)
        assert packet == snap["handoffPacket"]
        assert packet.items() >= {
            "ticketId": "DSP-8421", "rev": 1, "unitId": "UNIT-418", "driverName": "Marco Ruiz",
            "corridor": "I-80", "milepost": 142, "direction": "EB", "issueType": "tire",
            "vendorName": "Prairie Rapid Tire & Reefer", "etaMin": 19, "severity": "URGENT",
            "reason": "Requested a human dispatcher", "toolCount": 6,
        }.items()
        assert not snap["active"]


def test_unverified_emergency_handoff(client):
    with call(client) as ws:
        prompt(ws, "Hay fuego y una fuga")
        assert ws.receive_json()["ttsLanguage"] == "es-US"
        assert "911" in speech(ws)
        packet = json.loads(ws.receive_json()["handoffData"])
        assert packet["severity"] == "EMERGENCY"
        assert packet["ticketId"] is None and packet["unitId"] is None
        assert "location unconfirmed" in packet["summary"]


def test_returning_caller_persistence_across_instances(db_path):
    with TestClient(create_app(db_path)) as client, call(client) as ws:
        verify(ws)
        dispatch(ws)
    with TestClient(create_app(db_path)) as client, call(client, sid="CA-return") as ws:
        assert "DSP-8421" in verify(ws)
        assert "revision 2" in dispatch(ws, "Actually milepost 146")
        snap = state(client)
        assert len(snap["smsLog"]) == 2 and len(snap["revisions"]) == 2
    with Database(db_path).connection() as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        assert conn.execute("SELECT COUNT(*) FROM callers").fetchone()[0] == 1
        assert PHONE not in "\n".join(conn.iterdump())
        assert "4812" not in without_clocks("\n".join(conn.iterdump()))


def test_console_live_fanout_and_reset(client, monkeypatch):
    with client.websocket_connect("/ws/console/test") as first, client.websocket_connect("/ws/console/test") as second:
        assert not first.receive_json()["active"] and not second.receive_json()["active"]
        with call(client) as ws:
            assert first.receive_json()["active"] and second.receive_json()["active"]
            verify(ws)
            dispatch(ws)
            for console in (first, second):
                for _ in range(100):
                    snap = console.receive_json()
                    if snap["activeTicket"]:
                        assert snap["activeTicket"]["rev"] == 1
                        break
                else:
                    pytest.fail("Ticket never reached console")
            response = operator_reset(client, monkeypatch)
            assert response.json()["activeTicket"] is None
            assert ws.receive()["type"] == "websocket.close"
        for console in (first, second):
            while True:
                snap = console.receive_json()
                if not snap["active"]:
                    assert snap["activeTicket"] is None and not snap["toolCalls"]
                    break


def test_console_permissions(client, monkeypatch):
    monkeypatch.setenv("CONSOLE_API_KEY", "test-console")
    assert client.get("/api/state/test").status_code == 403
    assert client.post("/api/session/test/reset").status_code == 403
    assert client.get("/api/state/test", headers={"Authorization": "Bearer test-console"}).status_code == 200
    with client.websocket_connect("/ws/console/test", subprotocols=["yardkey.test-console"]) as console:
        assert console.receive_json()["sessionId"] == "test"
    with pytest.raises(WebSocketDisconnect), client.websocket_connect(
        "/ws/console/test", subprotocols=["yardkey.test-console"], headers={"origin": "https://evil.example"},
    ):
        pytest.fail("Untrusted origin accepted")


def test_outbound_gate_and_rate_limit(client, monkeypatch):
    assert client.post("/api/call/outbound", json={"to": PHONE}).status_code == 503
    monkeypatch.setenv("OUTBOUND_CALL_ENABLED", "true")
    monkeypatch.setenv("OUTBOUND_API_KEY", "out-test")
    monkeypatch.setenv("OUTBOUND_RATE_LIMIT_PER_HOUR", "1")
    assert client.post("/api/call/outbound", json={"to": PHONE}).status_code == 403
    headers = {"X-Outbound-Api-Key": "out-test"}
    assert client.post("/api/call/outbound", json={"to": "3085550123"}, headers=headers).status_code == 422
    assert client.post("/api/call/outbound", json={"to": PHONE}, headers=headers).json()["status"] == "simulated_call"
    response = client.post("/api/call/outbound", json={"to": OTHER}, headers=headers)
    assert response.status_code == 429 and response.headers["Retry-After"] == "3600"


def test_rate_limit_atomic_across_ips_and_does_not_store_destination(db_path):
    db = Database(db_path)
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda index: db.allow_outbound(f"ip-{index}", PHONE, 2), range(24)))
    assert sum(results) == 2
    assert db.allow_outbound("another-ip", OTHER, 2)
    with db.connection() as conn:
        assert PHONE not in "\n".join(conn.iterdump())


def test_ticket_ids_and_revisions_are_atomic(db_path):
    db = Database(db_path)
    with ThreadPoolExecutor(max_workers=8) as pool:
        tickets = list(pool.map(lambda milepost: create_or_update_dispatch(
            db, db.caller_hash(PHONE), "UNIT-418", milepost, "EB", "tire", "VND-PRAIRIE", "CRITICAL",
        ), range(140, 148)))
    assert sorted(ticket["rev"] for ticket in tickets) == list(range(1, 9))
    assert {ticket["ticketId"] for ticket in tickets} == {"DSP-8421"}


@pytest.mark.parametrize("failure", [False, True])
def test_sms_twilio_rest_attempt_and_deduplication(db_path, monkeypatch, failure):
    db = Database(db_path)
    caller = db.caller_hash(PHONE)
    ticket = create_or_update_dispatch(db, caller, "UNIT-418", 142, "EB", "tire", "VND-PRAIRIE", "CRITICAL")
    attempts = []

    def send(**kwargs):
        attempts.append(kwargs)
        if failure:
            raise TwilioRestException(400, "/Messages.json")

    fake = SimpleNamespace(messages=SimpleNamespace(create=send))
    monkeypatch.setattr("server.fleet.twilio_client", lambda: (fake, OTHER))
    result = send_sms_dispatch_card(db, caller, ticket, PHONE)
    expected = "sms_failed" if failure else "sent"
    assert result["status"] == expected
    assert send_sms_dispatch_card(db, caller, ticket, PHONE)["status"] == expected
    assert attempts == [{"to": PHONE, "from_": OTHER, "body": result["body"]}]
    assert db.dashboard(caller, "")["smsLog"][0]["body"] == result["body"]


def test_live_outbound_rest_contract(client, monkeypatch):
    params = {}
    monkeypatch.setenv("OUTBOUND_CALL_ENABLED", "true")
    monkeypatch.setenv("OUTBOUND_API_KEY", "out-test")

    def create(**kwargs):
        params.update(kwargs)
        return SimpleNamespace(sid="CA-outbound", status="queued")

    monkeypatch.setattr("server.app.twilio_client", lambda: (
        SimpleNamespace(calls=SimpleNamespace(create=create)), OTHER,
    ))
    response = client.post("/api/call/outbound", json={"to": PHONE, "sessionId": "test"}, headers={
        "Authorization": "Bearer out-test",
    })
    assert response.json() == {"callSid": "CA-outbound", "sessionId": "test", "status": "queued"}
    assert params == {"to": PHONE, "from_": OTHER, "url": "http://testserver/twiml/voice?sessionId=test", "method": "POST"}


VOICE_SDK_ENV = {
    "TWILIO_ACCOUNT_SID": "AC" + "1" * 32, "TWILIO_API_KEY_SID": "SK" + "2" * 32,
    "TWILIO_API_KEY_SECRET": "test-secret-for-authentication-only", "TWILIO_TWIML_APP_SID": "AP" + "3" * 32,
}


def test_preflight_defaults_and_probe_leaves_no_rows(client):
    response = client.get("/api/preflight")
    assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
    assert response.json() == {"version": "2.10.0", "liveReady": False, "checks": {
        "twilioWebhookSignature": {"enforced": False, "ready": False},
        "conversationRelayWss": {"path": "/ws/relay", "registered": True, "voiceWebhookRegistered": True,
                                 "httpsConfigured": False, "ready": False},
        "voiceSdkBrowserToken": {"path": "/api/twilio/token", "configured": False, "ready": False},
        "smsVendorAcceptWebhook": {"path": "/twilio/vendor-reply", "registered": True, "ready": False},
        "llmProvider": {"provider": "mock", "mode": "mock", "ready": False},
        "sqliteWrite": {"ready": True},
    }}
    with client.app.state.relay.db.connection() as conn:
        assert conn.execute("SELECT name FROM settings").fetchall()[0]["name"] == "caller_salt"
        assert conn.execute("SELECT COUNT(*) FROM settings").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM rate_limits").fetchone()[0] == 0


@pytest.mark.parametrize("provider", PROVIDERS)
def test_preflight_ready_is_deterministic_and_secret_free(db_path, monkeypatch, provider):
    secrets = {**VOICE_SDK_ENV, "TWILIO_AUTH_TOKEN": SECRET, "CONSOLE_API_KEY": "operator-secret-preflight",
               "OUTBOUND_API_KEY": "outbound-secret-preflight", "TWILIO_PHONE_NUMBER": PHONE,
               "VENDOR_SMS_NUMBER": OTHER, PROVIDERS[provider][0]: f"llm-{provider}-secret-preflight",
               f"{provider.upper()}_MODEL": "private-model-preflight"}
    for name, value in {**secrets, "PUBLIC_BASE_URL": BASE, "LLM_PROVIDER": provider}.items():
        monkeypatch.setenv(name, value)
    with TestClient(create_app(db_path)) as client:
        response = client.get("/api/preflight?identity=query-secret-preflight", headers={"X-Console-Api-Key": "header-secret-preflight"})
        assert response.content == client.get("/api/preflight").content
        assert response.json()["liveReady"] is True
        checks = response.json()["checks"]
        assert all(check["ready"] for check in checks.values())
        assert checks["llmProvider"] == {"provider": provider, "mode": "live", "ready": True}
        for value in (*secrets.values(), BASE, "query-secret-preflight", "header-secret-preflight", "eyJ"):
            assert value not in response.text
        for path in ("/twiml/voice", "/twilio/vendor-reply"):
            assert client.post(path, data={}).status_code == 403
        with pytest.raises(WebSocketDisconnect) as failure:
            with client.websocket_connect("/ws/relay"):
                pass
        assert failure.value.code == 1008


def test_preflight_reports_failed_writes_and_token_signing_without_error_details(client, monkeypatch):
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "true")
    monkeypatch.setenv("PUBLIC_BASE_URL", "http://dispatch.example")
    for name, value in VOICE_SDK_ENV.items():
        monkeypatch.setenv(name, value)

    def fail_token(*args):
        raise ValueError(VOICE_SDK_ENV["TWILIO_API_KEY_SECRET"])

    monkeypatch.setattr("server.app.mint_voice_token", fail_token)
    db = client.app.state.relay.db
    with db.connection(write=True):
        response = client.get("/api/preflight")
    result = response.json()
    assert result["liveReady"] is False
    checks = result["checks"]
    assert checks["twilioWebhookSignature"] == {"enforced": True, "ready": False}
    assert checks["conversationRelayWss"]["httpsConfigured"] is False
    assert checks["voiceSdkBrowserToken"]["configured"] is True
    assert checks["voiceSdkBrowserToken"]["ready"] is False
    assert checks["sqliteWrite"]["ready"] is False
    assert VOICE_SDK_ENV["TWILIO_API_KEY_SECRET"] not in response.text
    assert client.get("/api/preflight").json()["checks"]["sqliteWrite"]["ready"] is True


def test_voice_sdk_token_has_voice_grant(client, monkeypatch):
    assert client.get("/api/twilio/token").json()["token"] is None
    for env, value in {
        "TWILIO_ACCOUNT_SID": "AC" + "1" * 32, "TWILIO_API_KEY_SID": "SK" + "2" * 32,
        "TWILIO_API_KEY_SECRET": "test-secret-for-authentication-only",
        "TWILIO_TWIML_APP_SID": "AP" + "3" * 32, "CONSOLE_API_KEY": "test-console",
    }.items():
        monkeypatch.setenv(env, value)
    assert client.get("/api/twilio/token").status_code == 403
    result = client.get("/api/twilio/token?identity=browser_1", headers={
        "X-Console-Api-Key": "test-console",
    }).json()
    claims = jwt.decode(result["token"], "test-secret-for-authentication-only", algorithms=["HS256"])
    assert claims["grants"]["identity"] == "browser_1"
    assert claims["grants"]["voice"]["outgoing"]["application_sid"] == "AP" + "3" * 32
    assert claims["exp"] - claims["nbf"] == result["expiresIn"] == 900


@pytest.mark.parametrize(("number", "outcome"), [
    (PHONE, True), ("+1-308-555-0123", False), ("+013085550123", False), ("+1", False),
    ("+1234567890123456", False), ("+１３０８５５５０１２３", False),
])
def test_e164(number, outcome):
    assert valid_e164(number) is outcome


@pytest.mark.parametrize(("provider", "event"), [
    ("openai", {"choices": [{"delta": {"content": "Hello"}}]}),
    ("anthropic", {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "Hello"}}),
    ("gemini", {"candidates": [{"content": {"parts": [{"text": "Hello"}]}}]}),
])
@pytest.mark.asyncio
async def test_provider_stream_and_auto_selection(monkeypatch, provider, event):
    monkeypatch.setenv(PROVIDERS[provider][0], "not-a-real-key")
    assert select_provider() == provider

    def respond(request):
        assert b"server-authored prompt" in request.content
        return httpx.Response(200, text=f"data: {json.dumps(event)}\n\ndata: [DONE]\n")

    llm = StreamingLLM(transport=httpx.MockTransport(respond))
    assert [part async for part in llm.stream("server-authored prompt", "en-US")] == ["Hello"]


@pytest.mark.asyncio
async def test_provider_unavailable_falls_back_to_mock(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "openai")
    assert select_provider() == "mock"
    monkeypatch.setenv("OPENAI_API_KEY", "invalid")
    llm = StreamingLLM(transport=httpx.MockTransport(lambda _: httpx.Response(500)))
    assert "".join([chunk async for chunk in llm.stream("Local fallback.", "en-US")]) == "Local fallback."


def test_unit_205_planner_recognizes_messy_english():
    plan = plan_turn("Uh, unit 205, seven three nine zero, we're west bound, tow at MP 156", DispatchState())
    assert (plan.pin, plan.unit_hint, plan.issue, plan.direction, plan.milepost) == (
        "7390", "UNIT-205", "tow", "WB", 156,
    )


def test_supervisor_hears_private_briefing_before_bridge(client, monkeypatch):
    monkeypatch.setenv("SUPERVISOR_TRANSFER_NUMBER", OTHER)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    payload = {"HandoffData": json.dumps({"summary": "DSP-8421. Driver Marco Ruiz at milepost 146."})}
    response = client.post("/twiml/handoff", data=payload, headers={
        "X-Twilio-Signature": sign("http://testserver/twiml/handoff", payload),
    })
    root = ElementTree.fromstring(response.text)
    dial = root.find("Dial")
    assert dial.get("answerOnBridge") == "true"
    number = dial.find("Number")
    assert number.text == OTHER
    callback = number.get("url")
    assert "Marco" not in callback and "8421" not in callback
    assert client.post(callback).status_code == 403
    briefing = client.post(callback, headers={"X-Twilio-Signature": sign(callback)})
    assert ElementTree.fromstring(briefing.text).findtext("Say") == (
        "Yardline handoff briefing. DSP-8421. Driver Marco Ruiz at milepost 146."
    )


def test_outbound_relay_uses_driver_destination_as_identity(client):
    with client.websocket_connect("/ws/relay") as ws:
        ws.send_json({"type": "setup", "from": OTHER, "to": PHONE, "callSid": "CA-out", "direction": "outbound-api"})
        speech(ws)
        verify(ws)
        dispatch(ws)
    with call(client, sid="CA-return", number=PHONE) as ws:
        assert "DSP-8421" in verify(ws)


def test_bilingual_pin_with_pauses_and_last_milepost_correction():
    result = plan_turn("Hola mi PIN es cuatro, ocho, uno, dos. Milla 142, no, milla 146", DispatchState())
    assert (result.pin, result.language, result.milepost) == ("4812", "es-US", 146)


def handoff_packet(ws, text):
    prompt(ws, text)
    spoken = speech(ws)
    assert "911" in spoken or "supervisor" in spoken
    end = ws.receive_json()
    assert end["type"] == "end"
    return json.loads(end["handoffData"])


def test_spoken_unit_never_doubles_unit_prefix(client):
    with call(client) as ws:
        english = verify(ws)
        assert english.startswith("Unit 418 verified") and "UNIT-" not in english
        dispatch(ws)
        packet = handoff_packet(ws, "Get me a supervisor")
        assert "Unit 418, driver Marco Ruiz" in packet["summary"] and "Unit UNIT" not in packet["summary"]
    with call(client, sid="CA-es", number=OTHER, session="es") as ws:
        prompt(ws, "Hola, mi PIN es siete tres nueve cero")
        assert ws.receive_json()["type"] == "language"
        spanish = speech(ws)
        assert spanish.startswith("Unidad 205 verificada") and "UNIT-" not in spanish


@pytest.mark.parametrize(("fault", "emergency", "expected"), [
    ("My tire blew out at milepost 142 eastbound", "Smoke is coming off the reefer compressor", "reefer_and_tire"),
    ("Flat tire at milepost 142", "Actually milepost 146, reefer too", "reefer_and_tire"),
])
def test_emergency_handoff_preserves_existing_fault(client, fault, emergency, expected):
    with call(client) as ws:
        verify(ws)
        dispatch(ws, fault)
        if "reefer too" in emergency:
            dispatch(ws, emergency)
            emergency = "I've got smoke coming off the reefer compressor, could be hazmat. Get me a supervisor now."
        before = state(client)["activeTicket"]
        packet = handoff_packet(ws, emergency)
        snap = state(client)
    assert packet["severity"] == "EMERGENCY"
    assert packet["issueType"] == snap["state"]["issueType"] == expected
    assert "Issue: reefer and tire." in packet["summary"]
    assert "Reported fire or smoke" in packet["reason"]
    if "hazmat" in emergency:
        assert packet["reason"] == "Hazmat incident; Reported fire or smoke"
    assert (packet["ticketId"], packet["rev"]) == (before["ticketId"], before["rev"])
    assert snap["activeTicket"] == before


def test_pin_lockout_after_five_failures(client):
    relay = client.app.state.relay
    now = [1_000_000.0]
    relay.clock = lambda: now[0]
    with call(client) as ws:
        assert "4 attempts left" in verify(ws, "My PIN is 1111")
        for digit in "0000":
            ws.send_json({"type": "dtmf", "digit": digit})
        assert "3 attempts left" in speech(ws)
        assert "2 attempts left" in verify(ws, "2222")
        assert "1 attempt left" in verify(ws, "3333")
        assert state(client)["state"]["pinAttemptsRemaining"] == 1
        locked = verify(ws, "5555")
        assert locked.startswith("That PIN didn't verify. PIN entry is locked for 60 seconds")
        snap = state(client)["state"]
        assert snap["pinLockedUntil"] == now[0] + 60 and snap["pinAttemptsRemaining"] == 0
        now[0] += 30
        assert "locked for 30 seconds" in verify(ws, "My PIN is 4812")
        snap = state(client)
        assert not snap["state"]["verified"]
        assert [tool["name"] for tool in snap["toolCalls"]].count("verify_driver") == 5
        assert [event["data"] for event in snap["protocolEvents"] if event["type"] == "pin_locked"][-1] == {
            "retryAfterSec": 30,
        }
    # Redialing from the same number does not clear the lockout.
    with call(client, sid="CA-redial") as ws:
        assert "locked for 30 seconds" in verify(ws)
        now[0] += 31
        assert "Unit 418 verified" in verify(ws)
        snap = state(client)["state"]
        assert (snap["pinAttemptsRemaining"], snap["pinLockedUntil"], snap["verified"]) == (5, None, True)


def test_valid_pin_and_reset_clear_failed_attempts(client, monkeypatch):
    with call(client) as ws:
        verify(ws, "1111")
        verify(ws, "2222")
        assert state(client)["state"]["pinAttemptsRemaining"] == 3
        verify(ws)
        assert state(client)["state"]["pinAttemptsRemaining"] == 5
        for pin in ("1111", "2222", "3333", "4444", "5555"):
            verify(ws, pin)
        assert state(client)["state"]["pinLockedUntil"] is not None
        operator_reset(client, monkeypatch)
    with call(client, sid="CA-after-reset") as ws:
        assert state(client)["state"]["pinLockedUntil"] is None
        assert "Unit 418 verified" in verify(ws)


def test_locked_out_caller_can_still_escalate_emergency(client):
    with call(client) as ws:
        for pin in ("1111", "2222", "3333", "4444"):
            verify(ws, pin)
        prompt(ws, "Hola, mi PIN es cinco cinco cinco cinco")
        assert ws.receive_json()["type"] == "language"
        assert "bloqueada por 60 segundos" in speech(ws)
        packet = handoff_packet(ws, "Hay humo, emergencia")
        assert packet["severity"] == "EMERGENCY" and packet["unitId"] is None


def test_voice_sdk_token_without_console_key_is_same_origin_and_rate_limited(client, monkeypatch):
    for env, value in VOICE_SDK_ENV.items():
        monkeypatch.setenv(env, value)
    monkeypatch.setenv("VOICE_TOKEN_RATE_LIMIT_PER_HOUR", "10")
    assert client.get("/api/twilio/token", headers={"Origin": "https://evil.example"}).status_code == 403
    assert client.get("/api/twilio/token", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
    same_origin = [
        {}, {"Sec-Fetch-Site": "same-origin"}, {"Origin": "http://testserver"}, {"Origin": "http://localhost:5175"},
    ]
    for index in range(10):
        response = client.get("/api/twilio/token", headers=same_origin[index % len(same_origin)])
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["available"] and body["expiresIn"] == 900
        assert jwt.decode(body["token"], VOICE_SDK_ENV["TWILIO_API_KEY_SECRET"], algorithms=["HS256"])
    limited = client.get("/api/twilio/token")
    assert limited.status_code == 429 and limited.headers["Retry-After"] == "3600"
    # Token minting draws from its own budget, not the outbound-call limit.
    monkeypatch.setenv("OUTBOUND_CALL_ENABLED", "true")
    monkeypatch.setenv("OUTBOUND_API_KEY", "out-test")
    assert client.post("/api/call/outbound", json={"to": PHONE}, headers={
        "X-Outbound-Api-Key": "out-test",
    }).json()["status"] == "simulated_call"


def test_voice_sdk_token_unconfigured_does_not_consume_limit(client, monkeypatch):
    monkeypatch.setenv("VOICE_TOKEN_RATE_LIMIT_PER_HOUR", "1")
    for _ in range(3):
        assert client.get("/api/twilio/token").json() == {
            "available": False, "configured": False, "identity": ANY_IDENTITY, "token": None,
        }
    for env, value in VOICE_SDK_ENV.items():
        monkeypatch.setenv(env, value)
    assert client.get("/api/twilio/token").status_code == 200
    assert client.get("/api/twilio/token").status_code == 429


def test_console_key_still_gates_voice_sdk_token_and_auth_subprotocol(client, monkeypatch):
    for env, value in VOICE_SDK_ENV.items():
        monkeypatch.setenv(env, value)
    monkeypatch.setenv("CONSOLE_API_KEY", "test-console")
    assert client.get("/api/twilio/token").status_code == 403
    assert client.get("/api/twilio/token", headers={"X-Console-Api-Key": "wrong"}).status_code == 403
    assert client.get("/api/twilio/token", headers={"X-Console-Api-Key": "test-console"}).json()["available"]
    with client.websocket_connect("/ws/console/test", subprotocols=["yardline", "auth.test-console"]) as console:
        assert console.accepted_subprotocol == "yardline"
        assert console.receive_json()["sessionId"] == "test"
    for offered in (["yardline"], ["yardline", "auth.wrong"]):
        with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws/console/test", subprotocols=offered):
            pytest.fail("Console socket accepted without a valid key")


DEMO = json.loads((Path(__file__).resolve().parents[1] / "web" / "src" / "lib" / "demoScript.json").read_text())


@contextmanager
def demo_call(client, session, sid):
    """The browser replay's setup frame: a fresh session ID and no caller number."""
    with client.websocket_connect("/ws/sim") as ws:
        ws.send_json({"type": "setup", "callSid": sid, "customParameters": {"sessionId": session}})
        assert "Yardline" in speech(ws)
        yield ws


def play_demo(client, session, sid):
    """Sends the frames of the guided replay, in order, and checks the server's side of each step."""
    fresh = state(client, session)
    assert not fresh["active"] and fresh["activeTicket"] is None and not fresh["transcripts"]
    with demo_call(client, session, sid) as ws:
        for digit in DEMO["digits"]:
            ws.send_json({"type": "dtmf", "digit": digit})
        assert speech(ws) == "Unit 418 verified. What happened on the road?"

        rev1 = dispatch(ws, DEMO["report"]["text"])
        first = state(client, session)
        ticket = first["activeTicket"]
        assert (ticket["rev"], ticket["milepost"], ticket["issueType"], ticket["vendorId"]) == (1, 142, "tire", "VND-MILLER")
        assert first["unit"]["reeferTempF"] == -4 and first["unit"]["slaPriority"] == "CRITICAL"
        assert [sms["rev"] for sms in first["smsLog"]] == [1]

        heard = rev1[:rev1.index(DEMO["bargeInAfter"]) + len(DEMO["bargeInAfter"])]
        ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": heard, "durationUntilInterruptMs": 3400})
        prompt(ws, DEMO["correction"]["text"])
        assert ws.receive_json() == {"type": "language", "ttsLanguage": "es-US", "transcriptionLanguage": "es-US"}
        rev2 = speech(ws)
        assert rev2.startswith("Me interrumpió.") and "revisión 2" in rev2
        second = state(client, session)
        assert second["revisions"][-1]["changes"] == [
            "milepost: 142 -> 146", "issueType: tire -> reefer_and_tire", "vendor: Miller -> Prairie Rapid",
        ]
        assert "reefer" in next(v for v in second["vendors"] if v["vendorId"] == second["activeTicket"]["vendorId"])["services"]
        assert [sms["rev"] for sms in second["smsLog"]] == [1, 2]
        cut = next(row for row in second["transcripts"] if row["interruptedTail"])
        assert (cut["text"], cut["interruptedTail"]) == (heard, rev1[len(heard):])
        assert [e["type"] for e in second["protocolEvents"]].count("rollback") == 1

        packet = handoff_packet(ws, DEMO["escalation"]["text"])
        assert (packet["severity"], packet["issueType"], packet["rev"], packet["milepost"]) == (
            "EMERGENCY", "reefer_and_tire", 2, 146,
        )
    final = state(client, session)
    assert final["handoffPacket"] == packet and final["hmacVerified"] is False
    return packet["ticketId"]


def test_demo_replay_sequence_on_relay_uses_clean_sessions(client):
    first = play_demo(client, "SIM-DEMO-AAAAAAAA", "SIM-DEMOAAAAAA")
    second = play_demo(client, "SIM-DEMO-BBBBBBBB", "SIM-DEMOBBBBBB")
    assert first != second
    assert state(client, "SIM-DEMO-AAAAAAAA")["activeTicket"]["ticketId"] == first


@pytest.mark.parametrize(("mode", "token", "enforced"), [
    ("auto", "", False), ("auto", SECRET, True), ("false", SECRET, False), ("true", "", True),
])
def test_demo_simulator_is_gated_by_signature_enforcement(client, monkeypatch, mode, token, enforced):
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", mode)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", token)
    assert client.get("/api/health").json()["signatureEnforced"] is enforced
    if enforced:
        # The unsigned browser replay is refused before any session state exists, on either socket.
        for path in ("/ws/sim", "/ws/relay"):
            with pytest.raises(WebSocketDisconnect) as failure, client.websocket_connect(path):
                pytest.fail("Unsigned demo connection accepted")
            assert failure.value.code == 1008
        assert not state(client, "SIM-DEMO-AAAAAAAA")["active"]
    else:
        with demo_call(client, "SIM-DEMO-AAAAAAAA", "SIM-DEMOAAAAAA"):
            assert state(client, "SIM-DEMO-AAAAAAAA")["active"]


def test_hmac_verified_only_for_a_signed_upgrade(monkeypatch, db_path):
    monkeypatch.setenv("PUBLIC_BASE_URL", BASE)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    signature = {"x-twilio-signature": sign("wss://dispatch.example/ws/relay")}
    with TestClient(create_app(db_path)) as client:
        assert state(client)["hmacVerified"] is False
        with call(client, headers=signature):
            assert state(client)["hmacVerified"] is True
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "false")
    with TestClient(create_app(db_path)) as client, call(client, sid="CA-unsigned", headers=signature):
        assert state(client)["hmacVerified"] is False


# UNIT-205: Spanish-first cold-chain reefer scenario on I-80 MP 184.

REEFER_DEMO = json.loads(
    (Path(__file__).resolve().parents[1] / "web" / "src" / "lib" / "demoScript205.json").read_text()
)


@contextmanager
def reefer_call(client, session="SIM-reefer", sid="SIM-REEFER", language="es-US"):
    """The browser's setup frame for the Unit 205 shift: it names the driver's language."""
    with client.websocket_connect("/ws/sim") as ws:
        custom = {"sessionId": session, "language": language}
        ws.send_json({"type": "setup", "callSid": sid, "customParameters": custom})
        if language != "en-US":
            assert ws.receive_json() == {"type": "language", "ttsLanguage": language, "transcriptionLanguage": language}
        assert "Yardline" in speech(ws)
        yield ws


def keypad(ws, pin):
    for digit in pin:
        ws.send_json({"type": "dtmf", "digit": digit})


def test_unit_205_telemetry_raises_the_reefer_alarm():
    telemetry = lookup_unit_telemetry("UNIT-205")
    assert (telemetry["driverName"], telemetry["milepost"], telemetry["direction"]) == ("Elena Morales", 184, "WB")
    assert telemetry["reeferAlarm"] and telemetry["language"] == "es-US"
    assert telemetry["slaAlert"] == (
        "Reefer compressor alarm at +38°F. Perishable cargo, 45-minute cold-chain SLA."
    )
    assert not lookup_unit_telemetry("UNIT-418")["reeferAlarm"]


def test_shift_roster_lists_both_scenarios_without_pins(client, monkeypatch):
    shifts = client.get("/api/shifts").json()["shifts"]
    assert [(s["unitId"], s["driverName"], s["milepost"], s["slaMinutes"]) for s in shifts] == [
        ("UNIT-418", "Marco Ruiz", 142, 60), ("UNIT-205", "Elena Morales", 184, 45),
    ]
    assert {v["vendorId"] for v in shifts[0]["vendors"]} == {"VND-MILLER", "VND-PRAIRIE", "VND-APEX"}
    assert {v["vendorId"] for v in shifts[1]["vendors"]} == {"VND-SANDHILLS", "VND-OVERLAND", "VND-THERMOKING"}
    assert "4812" not in json.dumps(shifts) and "7390" not in json.dumps(shifts)
    monkeypatch.setenv("CONSOLE_API_KEY", "test-console")
    assert client.get("/api/shifts").status_code == 403
    assert client.get("/api/shifts", headers={"X-Console-Api-Key": "test-console"}).status_code == 200


def test_vendors_are_scoped_to_their_corridor_segment():
    def ids(milepost, issue=None):
        return {v["vendorId"] for v in find_nearest_vendors(milepost, issue)["vendors"]}

    assert ids(170) == ids(120) == {"VND-MILLER", "VND-PRAIRIE", "VND-APEX"}
    assert ids(171) == ids(200) == {"VND-SANDHILLS", "VND-OVERLAND", "VND-THERMOKING"}
    ranked = find_nearest_vendors(184, "reefer")["vendors"]
    assert [(v["vendorId"], v["liveEtaMin"]) for v in ranked] == [("VND-SANDHILLS", 23), ("VND-THERMOKING", 31)]


@pytest.mark.parametrize(("text", "temperature", "milepost"), [
    ("La temperatura está en 38 grados, voy en la milla 184", 38, 184),
    ("The reefer reads +42°F", 42, None),
    ("Subió de 38 a 42 grados", 42, None),
    ("It is minus 4 degrees in the box", -4, None),
    ("Engine temp is 150 degrees", 150, None),
    ("I am at milepost 184", None, 184),
])
def test_planner_reads_reefer_temperatures(text, temperature, milepost):
    plan = plan_turn(text, DispatchState())
    assert (plan.reefer_temp, plan.milepost, plan.pin) == (temperature, milepost, None)


def test_reefer_demo_replay_escalates_to_a_thermoking_technician(client, db_path):
    demo = REEFER_DEMO
    with reefer_call(client) as ws:
        keypad(ws, demo["digits"])
        assert speech(ws) == (
            "Unidad 205 verificada. La telemetría marca una alarma del refrigerador a 38 grados. "
            "¿Qué pasó y en qué milla está?"
        )
        rev1 = dispatch(ws, demo["report"]["text"])
        first = state(client, "SIM-reefer")
        opened = first["activeTicket"]
        # An active reefer alarm: only a certified technician, even below the temperature limit.
        assert (opened["rev"], opened["vendorId"], opened["etaMin"], opened["reeferTempF"]) == (
            1, "VND-THERMOKING", 31, 38,
        )
        assert "envío un técnico certificado" in rev1 and "pendiente de su confirmación" in rev1
        assert client.post("/api/session/SIM-reefer/vendor-reply", json={"decision": "accept"}).status_code == 200
        assert opened["vendorStatus"] == "awaiting_acceptance" and opened["secondaryServices"] == []
        assert (opened["milepost"], opened["direction"], opened["priority"], opened["slaMinutes"]) == (
            184, "WB", "CRITICAL", 45,
        )
        assert opened["poNumber"] == "PO-8421-1" and first["state"]["language"] == "es-US"
        assert first["state"]["pinMethod"] == "keypad"

        heard = rev1[:rev1.index(demo["bargeInAfter"]) + len(demo["bargeInAfter"])]
        ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": heard, "durationUntilInterruptMs": 3000})
        rev2 = dispatch(ws, demo["correction"]["text"])
        assert rev2.startswith("Me interrumpió. Ajusto el reporte. La carga llegó a 42 grados y el límite es 40.")
        # The same vendor said yes to Rev 1, so Rev 2 is asked for again.
        assert "pendiente de nueva confirmación" in rev2
        assert "Platte Valley ThermoKing Mobile" in rev2 and "revisión 2" in rev2
        second = state(client, "SIM-reefer")
        ticket = second["activeTicket"]
        assert second["revisions"][-1]["changes"] == [
            "issueType: reefer -> reefer_and_tire", "secondUnit: none -> tire", "reeferTemp: +38°F -> +42°F",
        ]
        assert (ticket["vendorId"], ticket["etaMin"], ticket["poNumber"]) == ("VND-THERMOKING", 31, "PO-8421-1")
        assert ticket["secondaryServices"] == ["tire"] and "Sandhills" not in rev2
        assert "Falta otra unidad para la llanta, aún sin reservar." in rev2
        assert ticket["openedAt"] == opened["openedAt"] and ticket["dispatchedAt"] >= opened["dispatchedAt"]
        assert ticket["etaMin"] < ticket["slaMinutes"]
        assert [sms["body"] for sms in second["smsLog"]][-1] == (
            "YARDLINE DSP-8421 Rev 2 | UNIT-205 | I-80 MP 184 WB | reefer and tire (cargo +42F) | "
            "Platte Valley ThermoKing Mobile | ETA 31 min | CRITICAL | Awaiting vendor accept | 2nd unit still needed: tire"
        )

        packet = handoff_packet(ws, demo["escalation"]["text"])
    assert (packet["severity"], packet["unitId"], packet["rev"], packet["reeferTempF"]) == (
        "URGENT", "UNIT-205", 2, 42,
    )
    assert "Reefer at +42°F (cold-chain limit 40°F)." in packet["summary"]
    frames = [event["type"] for event in state(client, "SIM-reefer")["protocolEvents"]]
    assert frames[:3] == ["setup", "language", "text"] and frames.count("dtmf") == 4
    assert frames.count("prompt") == 3 and {"interrupt", "rollback", "end"} <= set(frames)
    with Database(db_path).connection() as conn:
        rows = conn.execute(
            "SELECT text FROM transcripts UNION ALL SELECT args_json || result_json FROM tool_calls"
            " UNION ALL SELECT data_json FROM protocol_events"
        ).fetchall()
    assert demo["digits"] not in without_clocks(" ".join(row[0] for row in rows))


def test_first_report_above_the_limit_goes_straight_to_a_certified_technician(client):
    with call(client) as ws:
        assert verify(ws, "My PIN is 7390") == (
            "Unit 205 verified. Telemetry shows a reefer alarm at 38 degrees. What happened, and at which milepost?"
        )
        reply = dispatch(ws, "The reefer quit and it's reading 41 degrees at milepost 184")
        assert reply.startswith("Cargo is at 41 degrees and the limit is 40. Sending a certified technician.")
        assert state(client)["activeTicket"]["vendorId"] == "VND-THERMOKING"
        refused = dispatch(ws, "Switch to Sandhills")
        assert refused == "With cargo at 40 degrees or more I only send a certified reefer technician."
        assert state(client)["activeTicket"]["rev"] == 1


def test_telemetry_greeting_quotes_telematics_and_keeps_the_spoken_reading(client):
    with call(client) as ws:
        assert verify(ws, "My PIN is 7390 and it reads 44 degrees").startswith(
            "Unit 205 verified. Telemetry shows a reefer alarm at 38 degrees."
        )
        assert state(client)["state"]["reeferTempF"] == 44
        dispatch(ws, "Reefer is down at milepost 184")
        assert state(client)["activeTicket"]["reeferTempF"] == 44


def test_keypad_pin_applies_the_driver_language_until_the_caller_speaks(client):
    with call(client) as ws:
        keypad(ws, "7390")
        assert ws.receive_json()["ttsLanguage"] == "es-US"
        assert speech(ws).startswith("Unidad 205 verificada.")
    with call(client, sid="CA-spoke", session="spoke", number=OTHER) as ws:
        prompt(ws, "This is unit 205, my reefer is warm")
        speech(ws)
        keypad(ws, "7390")
        assert "Dispatch DSP-" in speech(ws)
        assert state(client, "spoke")["state"]["language"] == "en-US"


def test_twiml_can_start_a_call_in_spanish(client):
    def relay(query):
        xml = ElementTree.fromstring(client.post(f"/twiml/voice{query}", data={"From": PHONE}).text)
        element = xml.find("Connect/ConversationRelay")
        parameters = {p.get("name"): p.get("value") for p in element.findall("Parameter")}
        return element.get("ttsLanguage"), element.get("transcriptionLanguage"), parameters.get("language")

    assert relay("?lang=es-US") == ("es-US", "es-US", "es-US")
    assert relay("") == ("en-US", "en-US", None)
    assert relay("?lang=fr-FR") == ("en-US", "en-US", None)


def test_sla_clock_holds_and_purchase_orders_follow_the_vendor(db_path):
    db = Database(db_path)
    caller = db.caller_hash(PHONE)

    def book(milepost, vendor, **kwargs):
        return create_or_update_dispatch(
            db, caller, "UNIT-205", milepost, "WB", "reefer", vendor, "CRITICAL", **kwargs
        )

    first = book(184, "VND-SANDHILLS", reefer_temp=38)
    moved = book(185, "VND-SANDHILLS")
    swapped = book(185, "VND-THERMOKING", reefer_temp=42)
    assert [t["poNumber"] for t in (first, moved, swapped)] == ["PO-8421-1", "PO-8421-1", "PO-8421-2"]
    assert moved["reeferTempF"] == 38 and moved["changes"] == ["milepost: 184 -> 185"]
    assert first["openedAt"] == moved["openedAt"] == swapped["openedAt"]
    assert book(185, "VND-THERMOKING")["changed"] is False


def test_temperature_readings_never_count_as_pin_attempts():
    for text in ("Subió 38 42 grados", "it went 38 42 degrees"):
        assert plan_turn(text, DispatchState()).pin is None
    assert plan_turn("My PIN is 7390 and it's 42 degrees", DispatchState()).pin == "7390"


@pytest.mark.parametrize("language", [{}, [], 7, "fr-FR"])
def test_relay_ignores_malformed_language_values(client, language):
    with client.websocket_connect("/ws/relay") as ws:
        ws.send_json({"type": "setup", "callSid": "SIM-ODD", "customParameters": {"language": language}})
        assert speech(ws).startswith("Yardline fleet dispatch.")
        ws.send_json({"type": "prompt", "voicePrompt": "hello", "lang": language, "last": True})
        assert "four-digit" in speech(ws)


def test_unit_418_ticket_stays_free_of_temperature_readings(client):
    with call(client) as ws:
        verify(ws)
        dispatch(ws)
        snap = state(client)
    assert "reeferTempF" not in snap["activeTicket"] and snap["state"]["reeferTempF"] is None
    assert "cargo" not in snap["smsLog"][0]["body"] and snap["activeTicket"]["slaMinutes"] == 60


# v2.3: the redacted audit export.

TWILIO_ACCOUNT = "AC" + "0123456789abcdef" * 2
TWILIO_KEY = "SK" + "fedcba9876543210" * 2
LLM_KEY = "sk-proj-Ab12Cd34Ef56Gh78Ij90"
JWT = "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJTSzEyMyJ9.c2lnbmF0dXJl"


def leaves(value):
    """Every key and scalar in a JSON document."""
    if isinstance(value, dict):
        for key, item in value.items():
            yield key
            yield from leaves(item)
    elif isinstance(value, list):
        for item in value:
            yield from leaves(item)
    else:
        yield value


def leaked(document, *secrets):
    """Secrets found in any string, or as a whole number. Epoch stamps may contain any four digits."""
    values = list(leaves(document))
    return [s for s in secrets if any(s in v if isinstance(v, str) else str(v) == s for v in values)]


def audit(client, session="test"):
    response = client.get(f"/api/session/{session}/audit")
    assert response.status_code == 200
    return response.json()


@pytest.mark.parametrize("text", [
    "My PIN is 4812", "4 8 1 2", "4-8-1-2", "4.8.1.2", "4, 8, 1, 2", "48 12", "7390.", "PIN7390", "it's 1111",
    "four eight one two", "Four, eight, one, two.", "cuatro ocho uno dos", "siete tres nueve cero",
    "4 eight 1 two", "four uh eight one two", "four dash eight dash one dash two", "cuatro y ocho y uno y dos",
    "three zero eight five five five zero one two three",
])
def test_audit_masks_typed_and_spoken_pins(text):
    for speech_text in (True, False):
        masked = redact_text(text, speech=speech_text)
        assert "••••" in masked or masked == "[redacted]"
        assert not re.search(r"\d|\b(four|eight|one|two|cuatro|ocho|uno|dos|siete|tres|nueve|cero)\b", masked, re.I)
        assert redact_text(masked, speech=speech_text) == masked


def test_audit_masks_a_pin_beside_other_numbers_and_at_the_length_limit():
    assert redact_text("PIN 4812 1") == "PIN •••• 1"
    assert redact_text("code 1111 2") == "code •••• 2"
    # Truncation happens after masking, so a number cut at the limit is already hidden.
    assert "308" not in redact_text("x" * 8185 + " 308-555-0123", speech=True)


@pytest.mark.parametrize(("text", "expected"), [
    ("+13085550123", "•••• 0123"), ("+1-308-555-0142", "•••• 0142"), ("(308) 555-0123", "•••• 0123"),
    ("+1 (308) 555-0123", "•••• 0123"), ("Call 308.555.0123 now", "Call •••• 0123 now"),
    ("3085550123", "•••• 0123"), ("555-0123", "•••• 0123"), ("+84 912 345 678", "•••• 5678"),
    ("+13085554812", "•••• ••••"),
])
def test_audit_keeps_only_the_last_four_phone_digits(text, expected):
    assert redact_text(text) == expected
    assert redact_text(expected) == expected


@pytest.mark.parametrize(("text", "expected"), [
    (TWILIO_ACCOUNT, "AC••••"), (TWILIO_KEY, "SK••••"), (LLM_KEY, "sk-••••"),
    ("sk-ant-api03-abcdefghij", "sk-••••"), ("AIzaSyA1234567890abcdefghijklmnopqrstu", "AIza••••"),
    ("Bearer abcdefgh12345678", "Bearer [redacted]"), (JWT, "[redacted token]"),
])
def test_audit_masks_twilio_and_llm_credentials(text, expected):
    assert redact_text(f"token {text} end") == f"token {expected} end"
    assert redact_text(f"token {expected} end") == f"token {expected} end"


def test_audit_masks_configured_secrets_by_value(monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "9f8e7d6c5b4a39281706f5e4d3c2b1a0")
    monkeypatch.setenv("CONSOLE_API_KEY", "a")
    assert redact_text("auth 9f8e7d6c5b4a39281706f5e4d3c2b1a0") == "auth [redacted secret]"
    # A key too short to be a secret must not shred ordinary words.
    assert redact_text("banana") == "banana"


def test_audit_redaction_keeps_dispatch_facts():
    for text in (
        "Dispatch DSP-8421, revision 2.", "PO-8421-2", "I-80 MP 146 EB · ETA 19 min · +42°F over 40°F",
        "Reefer at -4°F, Unit 418", "2026-12-28 21:55:00", "2026-12-28T21:55:00Z", "VND-THERMOKING",
    ):
        assert redact_text(text) == text
    # A number that only looks like a ticket is not exempt: not in caller speech, not when it is a PIN.
    assert redact_text("DSP-8421", speech=True) == "DSP-••••"
    assert redact_text("DSP-4812") == "DSP-••••"
    assert redact_text("DSP-3085550123") == "DSP-•••• 0123"
    assert redact_text("My license is NE1234567") == "My [redacted]"


def test_audit_redacts_structures_by_key():
    assert redact_value({
        "pin": 4812, "digits": "73", "digit": "4", "pinMethod": "keypad", "value": 7390,
        "verifiedAt": 1796484812, "latencyMs": 4812, "offsetMs": 7390, "bad": float("nan"),
    }) == {
        "pin": "••••", "digits": "••••", "digit": "•", "pinMethod": "keypad", "value": "••••",
        "verifiedAt": 1796484812, "latencyMs": 4812, "offsetMs": 7390, "bad": None,
    }
    packet = json.dumps({"summary": "PIN 4812, call 308-555-0123", "ticketId": "DSP-8421", "etaMin": 19})
    assert json.loads(redact_value({"handoffData": packet})["handoffData"]) == {
        "summary": "PIN ••••, call •••• 0123", "ticketId": "DSP-8421", "etaMin": 19,
    }


def test_audit_wire_records_withhold_partial_and_oversized_frames():
    partial = wire_record(1, 0.25, "in", {"type": "prompt", "voicePrompt": "my pin is 48 one", "last": False})
    assert partial == {
        "seq": 1, "offsetMs": 250, "direction": "in", "type": "prompt",
        "data": {"voicePrompt": "my pin is •• •", "last": False},
    }
    assert wire_record(2, 1, "in", {"type": "custom", "blob": "x" * 70_000})["data"] == {"truncated": True}
    # The ID allowance covers well-formed IDs only.
    odd = wire_record(3, 1, "in", {"type": "setup", "sessionId": "my pin is 4812", "callSid": "SIM-AB4812CD"})
    assert odd["data"] == {"sessionId": "my pin is ••••", "callSid": "SIM-AB4812CD"}
    nested = "[" * 5000 + "]" * 5000
    assert wire_record(4, 1, "in", {"type": "custom", "handoffData": nested})["data"]["handoffData"]


def test_audit_export_of_the_unit_418_replay(client, monkeypatch):
    play_demo(client, "SIM-DEMO-AAAAAAAA", "SIM-DEMOAAAAAA")
    response = client.get("/api/session/SIM-DEMO-AAAAAAAA/audit")
    assert response.status_code == 200
    assert response.headers["Content-Disposition"] == 'attachment; filename="yardline-audit-DSP-8421.json"'
    assert response.headers["Content-Type"] == "application/json"
    assert response.headers["Cache-Control"] == "no-store"
    doc = response.json()
    assert doc["schema"] == "yardline.audit/v1" and doc["server"]["version"] == "2.10.0"
    assert doc["session"]["pinMethod"] == "keypad" and doc["session"]["unitId"] == "UNIT-418"

    frames = doc["frames"]
    assert doc["droppedFrames"] == 0
    assert [f["seq"] for f in frames] == list(range(1, len(frames) + 1))
    assert [f["offsetMs"] for f in frames] == sorted(f["offsetMs"] for f in frames)
    assert (frames[0]["direction"], frames[0]["type"], frames[0]["offsetMs"]) == ("in", "setup", 0)
    assert {(f["direction"], f["type"]) for f in frames} == {
        ("in", "setup"), ("in", "dtmf"), ("in", "prompt"), ("in", "interrupt"),
        ("out", "text"), ("out", "language"), ("out", "end"),
    }
    assert [f["data"]["digit"] for f in frames if f["type"] == "dtmf"] == ["•"] * 4
    # Every outbound token is there, not a per-reply summary.
    tokens = [f["data"]["token"] for f in frames if f["type"] == "text"]
    events = state(client, "SIM-DEMO-AAAAAAAA")["protocolEvents"]
    assert len(tokens) == sum(e["data"]["frames"] for e in events if e["type"] == "text")
    assert "Dispatch DSP-8421, revision 1. Miller Heavy Wrecker," in "".join(tokens)

    calls = doc["toolCalls"]
    assert {c["name"] for c in calls} == {
        "verify_driver", "lookup_unit_telemetry", "find_nearest_vendors", "create_or_update_dispatch",
        "send_sms_dispatch_card", "escalate_warm_handoff",
    }
    assert all(isinstance(c["latencyMs"], int) and c["createdAt"].endswith("Z") for c in calls)
    assert calls[0]["args"]["pin"] == "••••"

    first, second = doc["revisions"]
    assert (first["rev"], first["diff"], second["rev"]) == (1, {}, 2)
    assert second["diff"]["etaMin"] == {"from": 59, "to": 19}
    assert second["diff"]["milepost"] == {"from": 142, "to": 146}
    assert second["diff"]["poNumber"] == {"from": "PO-8421-1", "to": "PO-8421-2"}
    assert [card["rev"] for card in doc["smsDispatchCards"]] == [1, 2]

    briefing = doc["supervisorBriefing"]
    assert briefing["severity"] == "EMERGENCY"
    twiml = client.post("/twiml/handoff", data={"HandoffData": json.dumps(briefing["handoffPacket"])})
    assert briefing["script"] == ElementTree.fromstring(twiml.text).findtext("Say")
    assert briefing["script"].startswith("Yardline handoff briefing. EMERGENCY: Reported fire or smoke.")

    assert leaked(doc, "4812", "7390", "555-0") == []
    assert "•••• 0198" in set(leaves(doc))


def test_audit_export_strips_spoken_pins_phones_and_tokens(client):
    spoken = (
        f"My PIN is seven three nine zero, call 308-555-0123. Keys {LLM_KEY} {TWILIO_KEY} "
        "and my CDL number is NE7654321"
    )
    with client.websocket_connect("/ws/relay") as ws:
        ws.send_json({
            "type": "setup", "accountSid": TWILIO_ACCOUNT, "callSid": "CA" + "1" * 32, "from": PHONE,
            "to": "+13085550100", "customParameters": {"sessionId": "test", "token": JWT},
        })
        speech(ws)
        prompt(ws, spoken)
        speech(ws)
        prompt(ws, "The reefer is at 42 degrees at milepost 184. My number is +1 (308) 555-0144, PIN 7 3 9 0")
        speech(ws)
    doc = audit(client)
    assert leaked(
        doc, "7390", "seven three", "7 3 9 0", PHONE, "555-01", TWILIO_ACCOUNT, TWILIO_KEY, LLM_KEY, JWT, "NE765",
        "CA" + "1" * 32,
    ) == []
    setup = doc["frames"][0]["data"]
    assert (setup["from"], setup["to"], setup["accountSid"]) == ("•••• 0123", "•••• 0100", "AC••••")
    assert setup["callSid"] == "CA••••"
    said = [f["data"]["voicePrompt"] for f in doc["frames"] if f["type"] == "prompt"]
    assert said[0] == "My PIN is ••••, call •••• 0123. Keys sk-•••• SK•••• and my [redacted]"
    assert said[1] == "The reefer is at 42 degrees at milepost 184. My number is •••• 0144, PIN ••••"
    assert doc["ticket"]["reeferTempF"] == 42 and doc["ticket"]["milepost"] == 184


def test_audit_export_requires_the_console_key(client, monkeypatch):
    monkeypatch.setenv("CONSOLE_API_KEY", "test-console")
    for headers in ({}, {"X-Console-Api-Key": "wrong"}, {"Authorization": "Bearer wrong"}):
        response = client.get("/api/session/test/audit", headers=headers)
        assert response.status_code == 401
        assert response.headers["WWW-Authenticate"].startswith("Bearer")
        assert "Content-Disposition" not in response.headers and "frames" not in response.text
    for headers in ({"X-Console-Api-Key": "test-console"}, {"Authorization": "Bearer test-console"}):
        assert client.get("/api/session/test/audit", headers=headers).status_code == 200
    assert client.get("/api/session/bad%20id/audit").status_code == 401
    assert client.get("/api/session/bad%20id/audit", headers={"X-Console-Api-Key": "test-console"}).status_code == 400


def test_audit_export_is_empty_for_an_unknown_or_reset_session(client, monkeypatch):
    def empty(session):
        response = client.get(f"/api/session/{session}/audit")
        assert response.headers["Content-Disposition"] == f'attachment; filename="yardline-audit-{session}.json"'
        doc = response.json()
        assert (doc["frames"], doc["toolCalls"], doc["revisions"], doc["smsDispatchCards"]) == ([], [], [], [])
        assert doc["ticket"] is None and doc["supervisorBriefing"] is None

    empty("never-called")
    with call(client) as ws:
        verify(ws)
        dispatch(ws)
        assert audit(client)["ticket"]["ticketId"] == "DSP-8421"
        operator_reset(client, monkeypatch)
    empty("test")


def test_audit_reports_frames_dropped_past_the_limit(client, monkeypatch):
    monkeypatch.setattr("server.relay.WIRE_LIMIT", 5)
    with call(client) as ws:
        verify(ws)
    doc = audit(client)
    assert len(doc["frames"]) == 5 and doc["droppedFrames"] == doc["frames"][0]["seq"] - 1 > 0


# v2.5: an invisible character cannot carry a number or key past redaction.

ZWSP = "\u200b"
SPANISH_TEXT = "¡Espere! Soy la señora Muñoz; el camión está aquí en México, rápido, según último aviso."


@pytest.mark.parametrize(("text", "expected"), [
    (ZWSP.join(["+1", "402", "555", "0123"]), "•••• 0123"),
    ("\ufeff308\u00ad-555\u00ad-0123", "•••• 0123"),
    ("(4\u200d02) 55\u20605-01\u202e23", "•••• 0123"),
    ("+1\x004025550123\U000e0041", "•••• 0123"),
    # A no-break space is not invisible, but it reads as a space, so it separates digits like one.
    ("+1\u00a0402\u202f555\u20070123", "•••• 0123"),
    ("AC" + ZWSP + "0123456789abcdef" * 2, "AC••••"),
    (TWILIO_KEY[:9] + "\u00ad" + TWILIO_KEY[9:], "SK••••"),
    ("sk" + ZWSP + LLM_KEY[2:], "sk-••••"),
    ("AI\u2060za" + "Ab3d" * 8, "AIza••••"),
    ("Bear\ufeffer abcdefgh\u200b12345678", "Bearer [redacted]"),
    (JWT.replace(".", "\u200c."), "[redacted token]"),
    ("4\u200b8\u200b1\u200b2", "••••"),
    ("fo\u200bur eight o\u00adne two", "••••"),
])
def test_audit_redacts_across_invisible_characters(text, expected):
    for speech_text in (True, False):
        assert redact_text(f"dato: {text}, fin", speech=speech_text) == f"dato: {expected}, fin"


@pytest.mark.parametrize(("text", "expected"), [
    # Dropping the invisible character must not weld the number or key onto a neighbor and let it through.
    ("Marco\u200b+14025550123", "Marco•••• 0123"),
    ("al\u200b4025550123", "al•••• 0123"),
    ("4025550123\u200bext", "•••• 0123ext"),
    ("4025550123\u200b4025550144", "•••• 0144"),
    ("x\u200b" + TWILIO_ACCOUNT, "xAC••••"),
    ("x\u200bBearer abcdefgh12345678", "xBearer [redacted]"),
    ("pin\u200b1111", "pin••••"),
    # A license mention still drops everything after it, split or welded.
    ("my C\u200bDL is NE1234567", "my [redacted]"),
    ("my\u200bCDL is NE1234567", "my[redacted]"),
    # Nor may a split number pass for one of the server's ticket IDs.
    ("DSP-4025\u200b550123", "DSP-•••• 0123"),
])
def test_audit_invisible_characters_cannot_weld_a_number_out_of_reach(text, expected):
    assert redact_text(text) == expected
    assert redact_text(expected) == expected


def test_audit_redaction_keeps_spanish_driver_text_and_dispatch_facts():
    said = f"{SPANISH_TEXT} Mi número es +1{ZWSP}402{ZWSP}555{ZWSP}0123."
    assert redact_text(said, speech=True) == f"{SPANISH_TEXT} Mi número es •••• 0123."
    # A decomposed accent (n followed by U+0303) is part of a letter, not an invisible character.
    decomposed = unicodedata.normalize("NFD", SPANISH_TEXT)
    assert redact_text(decomposed, speech=True) == decomposed != SPANISH_TEXT
    assert redact_text(f"DSP-8421 {ZWSP} PO-8421-2{ZWSP}, ETA 19 min") == "DSP-8421  PO-8421-2, ETA 19 min"
    assert redact_text("2026-12-28T21:55:00Z\ufeff") == "2026-12-28T21:55:00Z"


def test_audit_masks_a_split_secret_and_a_split_partial_transcript(monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "9f8e7d6c5b4a39281706f5e4d3c2b1a0")
    assert redact_text("auth 9f8e7d6c5b4a3928\u200b1706f5e4d3c2b1a0") == "auth [redacted secret]"
    partial = wire_record(1, 0, "in", {"type": "prompt", "voicePrompt": "mi pin es cua\u200btro och\u00ado", "last": False})
    assert partial["data"]["voicePrompt"] == "mi pin es • •"


def test_audit_invisible_class_covers_every_unicode_format_character():
    formats = (chr(code) for code in range(sys.maxunicode + 1) if unicodedata.category(chr(code)) == "Cf")
    assert [hex(ord(char)) for char in formats if not INVISIBLE.match(char)] == []


def test_audit_export_redacts_split_numbers_and_keys_from_a_live_call(client):
    number = ZWSP.join(["+1", "402", "555", "0199"])
    spoken = f"{SPANISH_TEXT} Llame al {number}, clave AC{ZWSP}{TWILIO_ACCOUNT[2:]}"
    with demo_call(client, "SIM-split-test", "SIM-SPLIT") as ws:
        prompt(ws, spoken)
        speech(ws)
    doc = audit(client, "SIM-split-test")
    said = next(f["data"]["voicePrompt"] for f in doc["frames"] if f["type"] == "prompt")
    assert said == f"{SPANISH_TEXT} Llame al •••• 0199, clave AC••••"
    assert ZWSP not in json.dumps(doc, ensure_ascii=False)
    assert leaked(doc, "402555", TWILIO_ACCOUNT[2:]) == []


# v2.4: the browser simulator's own socket, walled off from phone and WebRTC calls.

CALL_SID = "CA" + "a" * 32


def sim_refused(client, frame, **kwargs):
    """Sends one setup frame to /ws/sim and checks that the server closes with 1008."""
    with pytest.raises(WebSocketDisconnect) as failure, client.websocket_connect("/ws/sim", **kwargs) as ws:
        ws.send_json(frame)
        ws.receive_json()
    assert failure.value.code == 1008


def relay_footprint(client):
    """Everything a setup frame could have claimed or written."""
    relay = client.app.state.relay
    with relay.db.connection() as conn:
        events = conn.execute("SELECT COUNT(*) FROM protocol_events").fetchone()[0]
    return (
        {alias: id(call) for alias, call in relay.hub.sessions.items()},
        {sid: id(call) for sid, call in relay.connections.items()},
        events,
    )


@pytest.mark.parametrize("frame", [
    {"type": "setup"},
    {"type": "setup", "callSid": "", "sessionId": "", "customParameters": {"sessionId": ""}},
    {"type": "setup", "callSid": None, "customParameters": "not-an-object"},
])
def test_sim_socket_generates_sim_ids_when_none_are_given(client, frame):
    with client.websocket_connect("/ws/sim") as ws:
        ws.send_json(frame)
        assert speech(ws).startswith("Yardline fleet dispatch.")
        relay = client.app.state.relay
        (call_sid,) = relay.connections
        assert re.fullmatch(r"SIM-[0-9a-f]{32}", call_sid)
        # No "demo" alias: that one belongs to phone calls that name no session.
        assert set(relay.hub.sessions) == {call_sid}


@pytest.mark.parametrize(("frame", "session"), [
    ({"callSid": "SIM-abc", "customParameters": {"sessionId": "SIM-console"}}, "SIM-console"),
    ({"callSid": "SIM-abc", "sessionId": "SIM-top_level"}, "SIM-top_level"),
    ({"customParameters": {"sessionId": "SIM-only-session"}}, "SIM-only-session"),
])
def test_sim_socket_accepts_sim_ids(client, frame, session):
    with client.websocket_connect("/ws/sim") as ws:
        ws.send_json({"type": "setup", **frame})
        speech(ws)
        snap = state(client, session)
        assert snap["active"] and not snap["hmacVerified"]
        assert snap["protocolEvents"][0]["data"]["sessionId"] == session
        assert all(alias.startswith("SIM-") for alias in client.app.state.relay.hub.sessions)


@pytest.mark.parametrize("frame", [
    {"callSid": CALL_SID},
    {"callSid": "sim-lowercase"},
    {"callSid": "SIM-"},
    {"callSid": "SIM-has space"},
    {"callSid": "SIM-" + "x" * 61},
    {"callSid": 4},
    {"sessionId": "VX" + "b" * 32},
    {"customParameters": {"sessionId": "demo"}},
    {"customParameters": {"sessionId": "YL-DEMO01"}},
    {"customParameters": {"sessionId": CALL_SID}},
    {"customParameters": {"sessionId": {"nested": "SIM-x"}}},
    {"callSid": "SIM-fine", "customParameters": {"sessionId": "demo"}},
    {"callSid": CALL_SID, "customParameters": {"sessionId": "SIM-fine"}},
])
def test_sim_socket_refuses_ids_outside_its_namespace(client, frame):
    sim_refused(client, {"type": "setup", **frame})
    assert relay_footprint(client) == ({}, {}, 0)


def test_sim_socket_must_open_with_a_setup_frame(client):
    sim_refused(client, {"type": "prompt", "voicePrompt": "My PIN is 4812", "last": True})
    assert relay_footprint(client) == ({}, {}, 0)


@pytest.mark.parametrize("session", ["demo", "YL-DEMO01"])
def test_sim_socket_cannot_claim_or_hijack_a_live_phone_call(client, session):
    custom = {} if session == "demo" else {"sessionId": session}
    with client.websocket_connect("/ws/relay") as phone:
        phone.send_json({"type": "setup", "callSid": CALL_SID, "from": PHONE, "customParameters": custom})
        speech(phone)
        verify(phone)
        dispatch(phone)
        before_state, before = state(client, session), relay_footprint(client)
        assert before_state["active"] and before_state["activeTicket"]["rev"] == 1

        for frame in (
            {"callSid": CALL_SID},
            {"callSid": CALL_SID, "from": PHONE},
            {"callSid": "SIM-attacker", "customParameters": {"sessionId": session}},
            {"callSid": "SIM-attacker", "customParameters": {"sessionId": CALL_SID}},
            {"sessionId": session},
        ):
            sim_refused(client, {"type": "setup", **frame})

        assert relay_footprint(client) == before and state(client, session) == before_state
        # The driver's socket still owns the call.
        assert "revision 2" in dispatch(phone, "Actually I'm at milepost 146")
        assert state(client, session)["activeTicket"]["milepost"] == 146


def test_sim_socket_cannot_take_a_session_a_webrtc_call_holds(client):
    """A real call may be watched under any ID, even a SIM- one. It still is not the simulator's."""
    with client.websocket_connect("/ws/relay") as browser:
        browser.send_json({
            "type": "setup", "callSid": CALL_SID, "from": "client:yardline-abc",
            "customParameters": {"sessionId": "SIM-SHARED01"},
        })
        speech(browser)
        before = relay_footprint(client)
        sim_refused(client, {"type": "setup", "customParameters": {"sessionId": "SIM-SHARED01"}})
        assert relay_footprint(client) == before
    # Still held after the call ends, so its record cannot be replaced.
    before = relay_footprint(client)
    sim_refused(client, {"type": "setup", "customParameters": {"sessionId": "SIM-SHARED01"}})
    assert relay_footprint(client) == before


def test_sim_caller_fields_are_ignored(client, monkeypatch):
    """A simulator naming a real driver's number gets neither their ticket nor an SMS to them."""
    with call(client, sid=CALL_SID) as ws:
        verify(ws)
        dispatch(ws)
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "false")
    sent = []
    fake = SimpleNamespace(messages=SimpleNamespace(create=lambda **message: sent.append(message)))
    monkeypatch.setattr("server.fleet.twilio_client", lambda: (fake, "+13085550100"))
    with client.websocket_connect("/ws/sim") as ws:
        ws.send_json({
            "type": "setup", "callSid": "SIM-poser", "from": PHONE, "to": PHONE, "direction": "outbound-api",
            "customParameters": {"sessionId": "SIM-poser", "outbound": "true"},
        })
        speech(ws)
        assert verify(ws) == "Unit 418 verified. What happened on the road?"
        assert "The dispatch card is in the console." in dispatch(ws)
        poser = client.app.state.relay.connections["SIM-poser"]
        assert poser.number is None and poser.caller is None and poser.simulated
    assert sent == []
    assert [sms["status"] for sms in state(client, "SIM-poser")["smsLog"]] == ["simulated_sms"]


def test_sim_socket_follows_the_console_rules(client, monkeypatch):
    sim_setup = {"type": "setup"}
    with pytest.raises(WebSocketDisconnect) as failure, client.websocket_connect(
        "/ws/sim", headers={"origin": "https://evil.example"},
    ):
        pytest.fail("A foreign page opened the simulator")
    assert failure.value.code == 1008
    monkeypatch.setenv("CONSOLE_API_KEY", "test-console")
    for offered in ([], ["yardline"], ["yardline", "auth.wrong"]):
        with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws/sim", subprotocols=offered):
            pytest.fail("Simulator opened without the console key")
    with client.websocket_connect("/ws/sim", subprotocols=["yardline", "auth.test-console"]) as ws:
        assert ws.accepted_subprotocol == "yardline"
        ws.send_json(sim_setup)
        speech(ws)


# v2.4: the shift operations and ROI rollup.


def shift(client, headers=None):
    response = client.get("/api/shift/summary", headers=headers or {})
    assert response.status_code == 200, response.text
    return response.json()


def incident(summary, unit):
    return next(item for item in summary["incidents"] if item["unitId"] == unit)


def sla_margin(ticket):
    """Whole minutes between the promised arrival and the SLA deadline, as the console computes them."""
    due = ticket["openedAt"] + ticket["slaMinutes"] * 60
    return (due - ticket["dispatchedAt"] - ticket["etaMin"] * 60) // 60


def play_reefer_demo(client, session="SIM-DEMO-REEFER", sid="SIM-DEMOREEFER"):
    """The frames of the Unit 205 guided replay, in order."""
    with reefer_call(client, session=session, sid=sid) as ws:
        keypad(ws, REEFER_DEMO["digits"])
        speech(ws)
        rev1 = dispatch(ws, REEFER_DEMO["report"]["text"])
        heard = rev1[:rev1.index(REEFER_DEMO["bargeInAfter"]) + len(REEFER_DEMO["bargeInAfter"])]
        ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": heard, "durationUntilInterruptMs": 3000})
        dispatch(ws, REEFER_DEMO["correction"]["text"])
        handoff_packet(ws, REEFER_DEMO["escalation"]["text"])


def test_shift_summary_of_a_quiet_shift(client):
    response = client.get("/api/shift/summary")
    assert response.headers["Cache-Control"] == "no-store"
    summary = response.json()
    assert summary["schema"] == "yardline.shift/v1" and summary["server"] == {"version": "2.10.0"}
    assert summary["window"] == {"hours": 12} and summary["assumptions"]
    assert set(summary["totals"].values()) == {0}
    assert [(i["unitId"], i["status"], i["dispatch"], i["loadValueUsd"]) for i in summary["incidents"]] == [
        ("UNIT-418", "no_dispatch", None, 240_000), ("UNIT-205", "no_dispatch", None, 68_000),
    ]


def test_shift_summary_rolls_up_both_demo_incidents(client):
    play_demo(client, "SIM-DEMO-AAAAAAAA", "SIM-DEMOAAAAAA")
    play_reefer_demo(client)
    summary = shift(client)
    assert summary["totals"] == {
        "dispatches": 2, "atRisk": 0, "bilingualHandoffs": 1, "slaMinutesSaved": 38,
        "loadValueProtectedUsd": 308_000, "loadValueAtRiskUsd": 0, "detentionAvoidedUsd": 48,
        "supervisorEscalations": 2, "unverifiedEscalations": 0,
    }
    tire, reefer = incident(summary, "UNIT-418"), incident(summary, "UNIT-205")
    assert (tire["status"], tire["live"], tire["simulated"], tire["caller"]) == ("within_sla", False, True, None)
    assert tire["escalation"] == {"severity": "EMERGENCY", "reason": "Reported fire or smoke"}
    booked = tire["dispatch"]
    assert booked.pop("bookedInSec") <= 5
    # The margin runs from the first booking to the latest promised arrival, so it moves with the clock.
    assert booked.pop("slaMarginMin") == sla_margin(state(client, "SIM-DEMO-AAAAAAAA")["activeTicket"]) in (40, 41)
    assert booked == {
        "ticketId": "DSP-8421", "rev": 2, "poNumber": "PO-8421-2", "corridor": "I-80", "mileposts": [142, 146],
        "direction": "EB", "fault": "reefer_and_tire", "reeferTempF": None,
        "vendorName": "Prairie Rapid Tire & Reefer", "certifiedTech": False, "etaMin": 19, "slaMinutes": 60,
        "vendorStatus": "awaiting_acceptance", "secondaryServices": [],
        "baselineMin": 20, "minutesSaved": 19, "languages": ["en-US", "es-US"],
        "languageSwitches": 1, "risk": "spoilage", "valueProtectedUsd": 240_000, "valueAtRiskUsd": 0,
        "detentionAvoidedUsd": 24,
    }
    assert (reefer["status"], reefer["escalation"]["severity"]) == ("within_sla", "URGENT")
    cold = reefer["dispatch"]
    assert (cold["mileposts"], cold["vendorName"], cold["certifiedTech"], cold["reeferTempF"]) == (
        [184], "Platte Valley ThermoKing Mobile", True, 42,
    )
    # Spanish from the first word, so there is no mid-call switch to count.
    assert cold["slaMarginMin"] == sla_margin(state(client, "SIM-DEMO-REEFER")["activeTicket"]) in (13, 14)
    assert (cold["languages"], cold["languageSwitches"], cold["valueProtectedUsd"]) == (["es-US"], 0, 68_000)
    # The brief is meant to be forwarded: no way into a session, and no PIN.
    text = json.dumps(summary)
    assert "SIM-" not in text and not re.search(r"[0-9a-f]{64}", text)
    assert leaked(summary, "4812", "7390") == []


def test_shift_summary_counts_each_unit_once(client):
    play_demo(client, "SIM-DEMO-AAAAAAAA", "SIM-DEMOAAAAAA")
    play_demo(client, "SIM-DEMO-BBBBBBBB", "SIM-DEMOBBBBBB")
    summary = shift(client)
    tire = incident(summary, "UNIT-418")
    assert (tire["supersededTickets"], tire["dispatch"]["ticketId"]) == (1, "DSP-8422")
    totals = summary["totals"]
    assert (totals["dispatches"], totals["loadValueProtectedUsd"], totals["slaMinutesSaved"]) == (1, 240_000, 19)
    assert (totals["bilingualHandoffs"], totals["supervisorEscalations"]) == (1, 1)


def test_shift_summary_masks_the_caller_number(client):
    with call(client, sid=CALL_SID) as ws:
        verify(ws)
        dispatch(ws)
        assert incident(shift(client), "UNIT-418")["live"]
    summary = shift(client)
    tire = incident(summary, "UNIT-418")
    # The number itself is dropped at disconnect; only the mask survives for the brief.
    assert (tire["caller"], tire["live"], tire["simulated"]) == ("•••• 0123", False, False)
    assert leaked(summary, PHONE, "3085550123", "555-0123", CALL_SID) == []


def test_shift_summary_redacts_every_string():
    ticket = {
        "ticketId": "DSP-8421", "rev": 1, "unitId": "UNIT-418", "corridor": "I-80", "milepost": 142,
        "direction": "EB", "issueType": "tire", "vendorId": "VND-MILLER", "poNumber": "PO-8421-1",
        "vendorName": f"Call +1 (308) 555-0199 key {LLM_KEY}", "etaMin": 59, "slaMinutes": 60,
        "openedAt": 1_800_000_000, "dispatchedAt": 1_800_000_000,
    }
    records = {
        "tickets": [{"callerHash": "h1", "updatedAt": "2027-01-15 08:00:00", "ticket": ticket,
                     "snapshots": [ticket], "events": [], "languages": ["en-US"]}],
        "escalations": [{"callerHash": "h1", "packet": {
            "unitId": "UNIT-418", "severity": "URGENT", "reason": f"Bearer abcdefgh12345678 {TWILIO_KEY} {OTHER}",
        }}],
    }
    caller = SimpleNamespace(caller_hash="h1", active=False, state=DispatchState(), caller=OTHER, simulated=False)
    summary = build_shift_summary(records, [caller], version="2.7.0", now=datetime(2027, 1, 15, 9, tzinfo=timezone.utc))
    tire = incident(summary, "UNIT-418")
    assert tire["dispatch"]["vendorName"] == "Call •••• 0199 key sk-••••"
    assert tire["escalation"]["reason"] == "Bearer [redacted] SK•••• •••• 0124"
    assert tire["caller"] == "•••• 0124"
    assert leaked(summary, LLM_KEY, TWILIO_KEY, OTHER, "555-0199", "abcdefgh12345678") == []
    assert summary["generatedAt"] == "2027-01-15T09:00:00Z"
    # Without a recorded answer time there is no booking time, so no minutes are claimed.
    assert (tire["dispatch"]["bookedInSec"], tire["dispatch"]["minutesSaved"]) == (None, 0)


def test_shift_summary_requires_the_console_key(client, monkeypatch):
    play_demo(client, "SIM-DEMO-AAAAAAAA", "SIM-DEMOAAAAAA")
    monkeypatch.setenv("CONSOLE_API_KEY", "test-console")
    for headers in ({}, {"X-Console-Api-Key": "wrong"}, {"Authorization": "Bearer wrong"}):
        response = client.get("/api/shift/summary", headers=headers)
        assert response.status_code == 401
        assert response.headers["WWW-Authenticate"].startswith("Bearer")
        assert "incidents" not in response.text and "Marco" not in response.text
    for headers in ({"X-Console-Api-Key": "test-console"}, {"Authorization": "Bearer test-console"}):
        assert shift(client, headers)["totals"]["dispatches"] == 1


@pytest.mark.parametrize(("unit", "milepost", "issue", "vendor", "temp", "expected"), [
    # ThermoKing from MP 196 is due in 49 minutes, past the 45-minute SLA.
    ("UNIT-205", 171, "reefer", "VND-THERMOKING", 42, ("at_risk", -4, "spoilage", 0, 68_000)),
    # In time, but over-limit cargo with a vendor that is not reefer certified.
    ("UNIT-205", 184, "tire", "VND-OVERLAND", 41, ("at_risk", 18, "spoilage", 0, 68_000)),
    # A tire on a dry, cold load is a detention problem: no load value is claimed.
    ("UNIT-418", 142, "tire", "VND-MILLER", None, ("within_sla", 1, "detention", 0, 0)),
])
def test_shift_summary_claims_value_only_for_a_covered_spoil_risk(
    client, unit, milepost, issue, vendor, temp, expected,
):
    db = client.app.state.relay.db
    create_or_update_dispatch(db, "caller", unit, milepost, "EB", issue, vendor, "CRITICAL", reefer_temp=temp)
    summary = shift(client)
    item = incident(summary, unit)
    booked = item["dispatch"]
    assert (
        item["status"], booked["slaMarginMin"], booked["risk"], booked["valueProtectedUsd"], booked["valueAtRiskUsd"],
    ) == expected
    assert summary["totals"]["loadValueAtRiskUsd"] == expected[-1]


def test_shift_summary_flags_what_needs_follow_up(client):
    with call(client, sid="CA-smoke", number=OTHER, session="smoke") as ws:
        verify(ws)
        handoff_packet(ws, "There is smoke, emergency")
    with call(client, sid="CA-unverified", number="+13085550125", session="unverified") as ws:
        handoff_packet(ws, "Emergency, help")
    with client.websocket_connect("/ws/sim") as ws:
        ws.send_json({"type": "setup", "callSid": "SIM-live"})
        speech(ws)
        keypad(ws, "7390")
        assert ws.receive_json()["type"] == "language"
        speech(ws)
        summary = shift(client)
    tire, reefer = incident(summary, "UNIT-418"), incident(summary, "UNIT-205")
    assert (tire["status"], tire["dispatch"], tire["escalation"]["severity"]) == ("escalated", None, "EMERGENCY")
    assert (reefer["status"], reefer["live"], reefer["escalation"]) == ("on_call", True, None)
    assert (summary["totals"]["supervisorEscalations"], summary["totals"]["unverifiedEscalations"]) == (2, 1)


def test_shift_summary_counts_a_profile_language_switch(client):
    """A keypad PIN moves an English greeting to the driver's Spanish: one mid-call switch."""
    with call(client) as ws:
        keypad(ws, "7390")
        assert ws.receive_json()["type"] == "language"
        speech(ws)
        dispatch(ws, "Falló el refrigerador en la milla 184")
    summary = shift(client)
    assert summary["totals"]["bilingualHandoffs"] == 1
    assert incident(summary, "UNIT-205")["dispatch"]["baselineMin"] == 20


def test_shift_summary_drops_reset_old_and_pre_sla_tickets(client, db_path, monkeypatch):
    with call(client) as ws:
        verify(ws)
        dispatch(ws)
    assert shift(client)["totals"]["dispatches"] == 1
    database = Database(db_path)
    with database.connection(write=True) as conn:
        conn.execute("UPDATE tickets SET updated_at=datetime('now', '-13 hours')")
    assert shift(client)["totals"]["dispatches"] == 0
    # A ticket stored before v2.2 has no SLA clock. It is left out rather than breaking the rollup.
    with database.connection(write=True) as conn:
        conn.execute("UPDATE tickets SET updated_at=datetime('now'),"
                     " data_json=json_remove(data_json, '$.openedAt', '$.dispatchedAt', '$.slaMinutes')")
    assert shift(client)["totals"]["dispatches"] == 0
    operator_reset(client, monkeypatch)
    assert incident(shift(client), "UNIT-418")["status"] == "no_dispatch"


# v2.6: PIN digits stay on the server, and only the operator resets a phone caller.

ZWJ, VS16, HANGUL_FILLER, TAG_A = "\u200d", "\ufe0f", "\u3164", "\U000e0041"
VENDOR = "+13085550188"


def until(check, timeout=5):
    deadline = time.monotonic() + timeout
    while not (value := check()):
        assert time.monotonic() < deadline, "condition never held"
        time.sleep(0.01)
    return value


def strings(document):
    return [value for value in leaves(document) if isinstance(value, str)]


def test_snapshot_reports_a_pin_digit_count_and_never_the_digits(client):
    with client.websocket_connect("/ws/console/test") as console:
        assert console.receive_json()["state"]["pin_digits_entered"] == 0
        with call(client) as ws:
            for digit in "937":
                ws.send_json({"type": "dtmf", "digit": digit})
            while (pushed := console.receive_json())["state"]["pin_digits_entered"] < 3:
                pass
            polled = state(client)
            exported = audit(client)
    for snapshot in (pushed, polled):
        assert snapshot["state"]["pin_digits_entered"] == 3 and "pinBuffer" not in snapshot["state"]
        assert not [text for text in strings(snapshot) if re.search(r"937|9\D?3\D?7", without_clocks(text))
                    and not re.match(r"\d{4}-\d\d-\d\d", text)]
        keys = [event["data"] for event in snapshot["protocolEvents"] if event["type"] == "dtmf"]
        assert keys == [{"digit": "•"}] * 3
    assert [frame["data"]["digit"] for frame in exported["frames"] if frame["type"] == "dtmf"] == ["•"] * 3


def test_public_reset_cannot_end_or_erase_a_live_phone_call(client, monkeypatch):
    with call(client) as ws:
        verify(ws)
        dispatch(ws)
        before = state(client)
        for session in ("test", "CA-test", "VX-test"):
            refused = client.post(f"/api/session/{session}/reset")
            assert refused.status_code == 403 and "live Twilio call" in refused.json()["detail"]
        assert client.post("/api/session/test/reset", headers={"X-Console-Api-Key": "guess"}).status_code == 403
        after = state(client)
        assert after["active"] and after["activeTicket"] == before["activeTicket"]
        assert after["transcripts"] == before["transcripts"]
        # The caller is still on the line.
        assert "revision 2" in dispatch(ws, "Actually I'm at milepost 146")
    # The records of a real caller stay protected after the hang-up.
    assert client.post("/api/session/test/reset").status_code == 403
    assert state(client)["activeTicket"]["rev"] == 2
    assert operator_reset(client, monkeypatch).json()["activeTicket"] is None


def test_public_reset_protects_a_webrtc_call_even_under_a_sim_session(client):
    with call(client, session="SIM-webrtc", number="client:yardline-browser") as ws:
        verify(ws)
        assert client.post("/api/session/SIM-webrtc/reset").status_code == 403
        assert state(client, "SIM-webrtc")["active"]


def test_public_reset_still_clears_a_simulator_call(client):
    with demo_call(client, "SIM-mine", "SIM-MINE") as ws:
        verify(ws)
        dispatch(ws)
        response = client.post("/api/session/SIM-mine/reset")
        assert response.status_code == 200 and response.json()["activeTicket"] is None
        assert ws.receive()["type"] == "websocket.close"


def test_invisible_unicode_splits_are_masked_in_live_snapshots_and_exports(client):
    call_sid = "CA" + "0f1e2d3c" * 4
    split_sid = f"C{ZWSP}A{call_sid[2:12]}{TAG_A}{call_sid[12:20]}{ZWJ}{call_sid[20:]}"
    said = [
        f"My number is 30{ZWSP}8-55{VS16}5-01{HANGUL_FILLER}99 and the call is {split_sid}",
        f"The code is 7{ZWSP}3{ZWJ}9{HANGUL_FILLER}0",
        f"Or in words, seven{VS16} three{TAG_A} nine zero. PIN is four{ZWJ}eight",
    ]
    with call(client, sid=call_sid) as ws:
        for text in said:
            prompt(ws, text)
            speech(ws)
        snapshot, exported = state(client), audit(client)
    # The vendor catalog's own demo phone numbers are not caller data.
    for document in ({**snapshot, "vendors": []}, exported):
        text = visible(" ".join(strings(document))).lower()
        for secret in (call_sid[2:], call_sid, "555-01", "308", "7390", "seven three", "four eight", "foureight"):
            assert secret.lower() not in text, secret
        assert not any(INVISIBLE.search(value) for value in strings(document))
    heard = [turn["text"] for turn in snapshot["transcripts"] if turn["role"] == "user"]
    assert heard == [
        "My number is [redacted] and the call is CA••••",
        "The code is [redacted]",
        "Or in words, [redacted]. PIN is [redacted]",
    ]
    prompts = [frame["data"]["voicePrompt"] for frame in exported["frames"] if frame["type"] == "prompt"]
    assert prompts[0] == "My number is •••• 0199 and the call is CA••••"
    assert exported["session"]["callSid"] == "CA••••" == exported["frames"][0]["data"]["callSid"]
    # A console that watches by CallSid gets no SID in the download's name either.
    named = client.get(f"/api/session/{call_sid}/audit").headers["Content-Disposition"]
    assert named == 'attachment; filename="yardline-audit-session.json"'


@pytest.mark.parametrize(("text", "expected"), [
    ("sid " + "CA" + ZWSP + "ab12" * 8, "sid CA••••"),
    ("my PIN is 481, unit 418 at milepost 142", "my PIN is [redacted], unit 418 at milepost 142"),
    ("mi clave es 4 8 1", "mi clave es [redacted]"),
    (f"call{ZWSP}3085550123", "call[redacted]"),
    ("Tire blew at milepost 142, DSP-8421, -4 degrees", "Tire blew at milepost 142, DSP-8421, -4 degrees"),
])
def test_live_filter(text, expected):
    assert protect_transcript(text) == expected


# v2.6: a cold-chain dispatch never fails open to an uncertified vendor.


def test_unit_205_reefer_and_tire_at_42_degrees_never_books_an_uncertified_vendor(client, db_path):
    with reefer_call(client, session="SIM-cold", sid="SIM-COLD", language="en-US") as ws:
        keypad(ws, "7390")
        speech(ws)
        reply = dispatch(ws, "My reefer quit and a tire blew at milepost 184 westbound, it is 42 degrees")
        assert "ThermoKing" in reply and "Sandhills" not in reply
        assert "A second unit is still needed for the tire; it isn't booked yet." in reply
        for text in ("Send Sandhills instead", "Send whoever is fastest", "Switch vendor", "Send Overland"):
            assert "Sandhills Road" not in dispatch(ws, text)
        ticket = state(client, "SIM-cold")["activeTicket"]
    assert (ticket["vendorId"], ticket["issueType"], ticket["secondaryServices"], ticket["reeferTempF"]) == (
        "VND-THERMOKING", "reefer_and_tire", ["tire"], 42,
    )
    with Database(db_path).connection() as conn:
        booked = {json.loads(row[0])["vendorId"] for row in conn.execute("SELECT snapshot_json FROM ticket_revisions")}
    assert booked == {"VND-THERMOKING"}


def test_warm_cargo_makes_the_reefer_a_fault_even_when_only_a_tire_is_reported(client):
    with demo_call(client, "SIM-warm", "SIM-WARM") as ws:
        verify(ws)
        dispatch(ws, "My tire blew at milepost 142 eastbound and the box reads 45 degrees")
        ticket = state(client, "SIM-warm")["activeTicket"]
    assert (ticket["vendorId"], ticket["issueType"], ticket["secondaryServices"]) == (
        "VND-APEX", "reefer_and_tire", ["tire"],
    )


def test_no_certified_technician_in_range_escalates_instead_of_booking(client, monkeypatch):
    uncertified = {"startMp": 171, "endMp": 200, "vendorIds": ("VND-SANDHILLS", "VND-OVERLAND")}
    monkeypatch.setattr("server.fleet.SEGMENTS", (SEGMENTS[0], uncertified))
    with reefer_call(client, session="SIM-none", sid="SIM-NONE", language="en-US") as ws:
        keypad(ws, "7390")
        speech(ws)
        packet = handoff_packet(ws, "Reefer and a flat tire at milepost 184, 42 degrees")
    assert packet["severity"] == "URGENT" and "no certified reefer technician" in packet["reason"]
    snapshot = state(client, "SIM-none")
    assert snapshot["activeTicket"] is None and not snapshot["vendorOffers"]
    assert "create_or_update_dispatch" not in [tool["name"] for tool in snapshot["toolCalls"]]


# v2.6: the safety notice plays out, and a fallback is spoken only when the supervisor does not answer.


def test_end_waits_for_the_notice_and_nothing_cuts_it_short(client, monkeypatch):
    monkeypatch.setattr("server.relay.playback_seconds", lambda text: 0.5)
    with demo_call(client, "SIM-hold", "SIM-HOLD") as ws:
        started = time.monotonic()
        prompt(ws, "There is smoke coming off my trailer")
        frames = []
        while not frames or not frames[-1]["last"]:
            frames.append(ws.receive_json())
        notice = "".join(frame["token"] for frame in frames)
        assert "call 911" in notice
        # The caller cannot interrupt or replace the safety notice.
        assert all(frame["interruptible"] is False and frame["preemptible"] is False for frame in frames)
        assert state(client, "SIM-hold")["handoffStatus"] == "announcing"
        prompt(ws, "Okay, okay")
        ws.send_json({"type": "dtmf", "digit": "1"})
        ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": "If there", "durationUntilInterruptMs": 200})
        end = ws.receive_json()
        assert end["type"] == "end" and time.monotonic() - started >= 0.5
        snapshot = state(client, "SIM-hold")
    assert snapshot["handoffStatus"] == "simulated"
    assert [event["type"] for event in snapshot["protocolEvents"]].count("end") == 1
    assert [turn["text"] for turn in snapshot["transcripts"] if turn["role"] == "assistant"][-1] == notice
    assert snapshot["voiceTelemetry"]["bargeIns"] == []
    assert len(snapshot["voiceTelemetry"]["turns"]) == 1


def transfer(client, monkeypatch, *, language="en-US", text="There is smoke coming off my trailer"):
    """A phone call up to the point where Twilio is dialing the supervisor."""
    monkeypatch.setenv("SUPERVISOR_TRANSFER_NUMBER", OTHER)
    with call(client, sid="CA-transfer", session="transfer") as ws:
        if language == "es-US":
            prompt(ws, "Hola, sale humo del tráiler")
            assert ws.receive_json()["type"] == "language"
        else:
            prompt(ws, text)
        speech(ws)
        end = ws.receive_json()
    assert state(client, "transfer")["handoffStatus"] == "bridging"
    response = client.post("/twiml/handoff", data={"CallSid": "CA-transfer", "HandoffData": end["handoffData"]})
    return ElementTree.fromstring(response.text).find("Dial")


def dialed(client, status):
    response = client.post("/twilio/dial-status", data={"CallSid": "CA-transfer", "DialCallStatus": status})
    assert response.status_code == 200
    return ElementTree.fromstring(response.text)


def test_dial_action_and_answered_supervisor_skip_the_fallback(client, monkeypatch):
    dial = transfer(client, monkeypatch)
    assert dial.attrib == {"answerOnBridge": "true", "action": "/twilio/dial-status", "method": "POST"}
    briefing = dial.find("Number").get("url")
    client.post(briefing, data={"CallSid": "CA-supervisor", "ParentCallSid": "CA-transfer"})
    assert state(client, "transfer")["handoffStatus"] == "answered"
    for status in ("completed", "answered"):
        reply = dialed(client, status)
        assert reply.find("Say") is None and "911" not in ElementTree.tostring(reply, encoding="unicode")
        assert state(client, "transfer")["handoffStatus"] == "completed"
    assert audit(client, "transfer")["supervisorBriefing"]["transferStatus"] == "completed"


@pytest.mark.parametrize("status", ["busy", "no-answer", "failed", "canceled"])
def test_unanswered_supervisor_gets_the_spoken_fallback(client, monkeypatch, status):
    monkeypatch.setenv("BACKUP_DISPATCH_NUMBER", "+18005550100")
    transfer(client, monkeypatch)
    said = dialed(client, status).findtext("Say")
    assert said.startswith("The supervisor did not answer.") and "call 911" in said and "1 8 0 0 5 5 5" in said
    assert state(client, "transfer")["handoffStatus"] == "unavailable"


def test_unanswered_transfer_fallback_speaks_the_call_language(client, monkeypatch):
    transfer(client, monkeypatch, language="es-US")
    say = dialed(client, "no-answer").find("Say")
    assert say.get("language") == "es-US" and "llame al 911" in say.text


def test_last_vendor_decline_after_end_preserves_emergency_on_dial_timeout(client, monkeypatch):
    monkeypatch.setenv("SUPERVISOR_TRANSFER_NUMBER", OTHER)
    monkeypatch.setenv("VENDOR_SMS_NUMBER", VENDOR)
    with call(client, sid="CA-transfer") as ws:
        verify(ws)
        dispatch(ws, "I need a tow at milepost 142")
        packet = handoff_packet(ws, "The truck is on fire")
    assert packet["severity"] == "EMERGENCY"
    assert "declined" in texted(client, "DECLINE")
    assert state(client)["activeTicket"]["vendorStatus"] == "declined"
    assert state(client)["handoffStatus"] == "bridging"
    assert "hang up and call 911 now" in dialed(client, "no-answer").findtext("Say")
    brief = audit(client)["supervisorBriefing"]
    assert brief["severity"] == "EMERGENCY" and brief["transferStatus"] == "unavailable"
    assert state(client)["handoffPacket"] == packet
    assert incident(shift(client), "UNIT-418")["escalation"]["severity"] == "EMERGENCY"


def test_emergency_priority_does_not_cross_ticket_revisions(client, monkeypatch):
    monkeypatch.setenv("VENDOR_SMS_NUMBER", VENDOR)
    with call(client, sid="CA-first") as ws:
        verify(ws)
        dispatch(ws, "I need a tow at milepost 142")
        handoff_packet(ws, "There is smoke")
    with call(client, sid="CA-next") as ws:
        verify(ws)
        dispatch(ws, "Correction, tow at milepost 147")
    assert "declined" in texted(client, "DECLINE")
    assert state(client)["handoffStatus"] == "follow_up"
    latest = incident(shift(client), "UNIT-418")
    assert latest["dispatch"]["rev"] == 2
    assert latest["escalation"]["severity"] == "URGENT"


@pytest.mark.parametrize(("outcome", "expected"), [("no-answer", "unavailable"), ("completed", "completed")])
def test_late_briefing_cannot_reopen_a_finished_transfer(client, monkeypatch, outcome, expected):
    dial = transfer(client, monkeypatch)
    dialed(client, outcome)
    client.post(dial.find("Number").get("url"), data={"ParentCallSid": "CA-transfer"})
    assert state(client, "transfer")["handoffStatus"] == expected
    assert audit(client, "transfer")["supervisorBriefing"]["transferStatus"] == expected


def test_urgent_fallback_keeps_911_for_an_emergency_only(client, monkeypatch):
    transfer(client, monkeypatch, text="I want to talk to a supervisor")
    said = dialed(client, "busy").findtext("Say")
    assert "If this becomes an emergency, call 911." in said and "hang up and call 911 now" not in said


def test_dial_status_and_vendor_reply_require_the_twilio_signature(client, monkeypatch):
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    assert client.post("/twilio/dial-status", data={"DialCallStatus": "busy"}).status_code == 403
    assert client.post("/twilio/vendor-reply", data={"From": VENDOR, "Body": "ACCEPT"}).status_code == 403
    assert client.post("/twilio/sms-status?kind=card&id=1", data={"MessageStatus": "sent"}).status_code == 403


def test_handoff_without_a_supervisor_number_says_so(client):
    with call(client, sid="CA-alone", session="alone") as ws:
        packet = handoff_packet(ws, "Get me a supervisor")
    client.post("/twiml/handoff", data={"CallSid": "CA-alone", "HandoffData": json.dumps(packet)})
    assert state(client, "alone")["handoffStatus"] == "no_number"


# v2.6: nobody waits on Twilio to hear the dispatch.


def slow_twilio(monkeypatch, *, failure=False):
    """A sender that stalls until released, then takes another half second."""
    release, sent = threading.Event(), []

    def create(**message):
        sent.append(message)
        assert release.wait(10)
        time.sleep(0.5)
        if failure:
            raise TwilioRestException(400, "/Messages.json")

    monkeypatch.setattr("server.fleet.twilio_client", lambda: (SimpleNamespace(messages=SimpleNamespace(create=create)), OTHER))
    return release, sent


@pytest.mark.parametrize(("failure", "final"), [(False, "sent"), (True, "sms_failed")])
def test_dispatch_is_spoken_without_waiting_for_a_slow_sms(client, monkeypatch, failure, final):
    monkeypatch.setenv("PUBLIC_BASE_URL", BASE)
    release, sent = slow_twilio(monkeypatch, failure=failure)
    with call(client) as ws:
        verify(ws)
        started = time.monotonic()
        reply = dispatch(ws)
        assert time.monotonic() - started < 2
        assert "pending their acceptance. I'm texting you the dispatch card." in reply
        assert state(client)["smsLog"][0]["status"] == "sending"
        release.set()
        until(lambda: state(client)["smsLog"][0]["status"] == final)
        snapshot = until(lambda: (snap := state(client)) and any(
            event["type"] == "sms_status" for event in snap["protocolEvents"]) and snap)
    assert [tool["status"] for tool in snapshot["toolCalls"] if tool["name"] == "send_sms_dispatch_card"] == [final]
    assert audit(client)["smsDispatchCards"][0]["status"] == final
    assert sent[0]["to"] == PHONE and sent[0]["status_callback"] == f"{BASE}/twilio/sms-status?kind=card&id=1"


def test_delivery_reports_move_a_text_forward_only(client, monkeypatch):
    monkeypatch.setattr("server.fleet.twilio_client", lambda: (
        SimpleNamespace(messages=SimpleNamespace(create=lambda **message: None)), OTHER))
    with call(client) as ws:
        verify(ws)
        dispatch(ws)
        until(lambda: state(client)["smsLog"][0]["status"] == "sent")
        for report, shown in (("delivered", "delivered"), ("sent", "delivered"), ("failed", "delivered")):
            assert client.post("/twilio/sms-status?kind=card&id=1", data={"MessageStatus": report}).status_code == 204
            assert state(client)["smsLog"][0]["status"] == shown


# v2.6: a booking is an offer until that vendor accepts that revision.


def vendor(client, session, decision, **data):
    response = client.post(f"/api/session/{session}/vendor-reply", json={"decision": decision, **data})
    assert response.status_code == 200, response.text
    return response.json()


def texted(client, body, sender=VENDOR):
    response = client.post("/twilio/vendor-reply", data={"From": sender, "Body": body})
    assert response.status_code == 200
    return ElementTree.fromstring(response.text).findtext("Message")


def test_barge_in_revision_voids_the_acceptance_and_asks_again(client):
    with demo_call(client, "SIM-accept", "SIM-ACCEPT") as ws:
        for digit in DEMO["digits"]:
            ws.send_json({"type": "dtmf", "digit": digit})
        speech(ws)
        rev1 = dispatch(ws, DEMO["report"]["text"])
        assert "pending their acceptance" in rev1
        snapshot = state(client, "SIM-accept")
        assert snapshot["activeTicket"]["vendorStatus"] == "awaiting_acceptance"
        assert snapshot["smsLog"][0]["body"].endswith("Awaiting vendor accept")
        offer = snapshot["vendorOffers"][0]
        assert (offer["rev"], offer["status"], offer["vendorId"]) == (1, "awaiting_acceptance", "VND-MILLER")
        assert re.fullmatch(r"[BCDFGHJKLMNPQRSTVWXZ]{4}", offer["replyCode"])

        accepted = vendor(client, "SIM-accept", "accept", etaMin=42)
        ticket = accepted["snapshot"]["activeTicket"]
        assert (accepted["outcome"], ticket["vendorStatus"], ticket["etaMin"]) == ("accepted", "accepted", 42)
        assert type(ticket["acceptedAt"]) is int
        assert accepted["snapshot"]["smsLog"][-1]["body"] == (
            "YARDLINE DSP-8421 Rev 1: Miller Heavy Wrecker accepted. ETA 42 min.")

        heard = rev1[:rev1.index(DEMO["bargeInAfter"]) + len(DEMO["bargeInAfter"])]
        ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": heard, "durationUntilInterruptMs": 2000})
        prompt(ws, DEMO["correction"]["text"])
        assert ws.receive_json()["ttsLanguage"] == "es-US"
        rev2 = speech(ws)
        assert "La revisión 1 de Miller queda cancelada." in rev2
        snapshot = state(client, "SIM-accept")
        first, second = snapshot["vendorOffers"]
        assert (first["status"], first["supersededByRev"]) == ("superseded", 2)
        assert (second["rev"], second["status"], second["vendorId"]) == (2, "awaiting_acceptance", "VND-PRAIRIE")
        assert snapshot["activeTicket"]["vendorStatus"] == "awaiting_acceptance"
        kinds = [(message["rev"], message["kind"]) for message in snapshot["vendorMessages"]]
        assert kinds == [(1, "offer"), (1, "cancel"), (2, "offer")]
        assert "Do not roll on Rev 1" in snapshot["vendorMessages"][1]["body"]

        # A late reply for Rev 1 changes nothing.
        stale = vendor(client, "SIM-accept", "accept", rev=1)
        assert stale["outcome"] == "superseded"
        assert stale["snapshot"]["activeTicket"]["vendorStatus"] == "awaiting_acceptance"
        fresh = vendor(client, "SIM-accept", "accept")
        assert fresh["outcome"] == "accepted" and fresh["snapshot"]["activeTicket"]["etaMin"] == 19
    exported = audit(client, "SIM-accept")
    assert [(item["rev"], item["status"]) for item in exported["vendorOffers"]] == [(1, "superseded"), (2, "accepted")]
    assert exported["vendorOffers"][1]["repliedAt"].endswith("Z")
    assert "replyCode" not in exported["vendorOffers"][0]
    assert offer["replyCode"] not in json.dumps(exported["vendorMessages"])
    assert [item.get("outcome") for item in exported["vendorLedger"] if item["type"] == "vendor_reply"] == [
        "accepted", "superseded", "accepted"]
    telemetry = exported["voiceTelemetry"]
    assert telemetry == fresh["snapshot"]["voiceTelemetry"]
    assert telemetry["source"] == "simulator"
    assert telemetry["revisionVoidRedispatchCount"] == 1
    pin, first, correction = telemetry["turns"]
    assert pin["input"] == "keypad" and pin["speechEndToFirstTokenMs"] is None
    assert first["input"] == correction["input"] == "speech"
    assert len(first["toolSpans"]) == len(correction["toolSpans"]) == 2
    assert telemetry["bargeIns"][0]["turnIndex"] == first["turnIndex"]
    assert telemetry["summary"]["speechEndToFirstTokenMs"]["samples"] == 2
    assert telemetry["summary"]["bargeInCutoverMs"]["samples"] == 1


@pytest.mark.parametrize(("values", "expected"), [
    ([], (0, None, None)), ([None, 0], (1, 0, 0)), ([12, 3, 3, None], (3, 3, 12)),
    (list(range(20, 0, -1)), (20, 10, 19)),
])
def test_voice_percentiles_keep_zero_and_use_nearest_rank(values, expected):
    assert percentiles(values) == dict(zip(("samples", "p50Ms", "p95Ms"), expected))


def test_turn_timing_samples_use_response_boundaries():
    turn = TurnTiming(10.0, "speech", turn_index=3, first_token_ms=43,
                      tool_spans=[{"offsetMs": 3, "durationMs": 10}, {"offsetMs": 20, "durationMs": 5}])
    assert turn.sample("completed", 88) == {
        "turnIndex": 3, "input": "speech", "outcome": "completed", "speechEndToFirstTokenMs": 43,
        "toolExecMs": 15, "totalTurnMs": 88, "toolSpans": turn.tool_spans,
    }


def test_voice_telemetry_console_and_print_contract():
    src = Path(__file__).resolve().parents[1] / "web" / "src"
    dock = (src / "components/DispatchDock.tsx").read_text()
    strip = (src / "components/VoiceTelemetryStrip.tsx").read_text()
    sheet = (src / "components/WorkOrderSheet.tsx").read_text()
    styles = (src / "styles.css").read_text()
    assert "<VoiceTelemetryStrip telemetry={ctl.snapshot?.voiceTelemetry" in dock
    assert dock.index("<VoiceTelemetryStrip") < dock.index('role="tabpanel"')
    assert "Voice Latency &amp; Barge-In Telemetry" in strip
    assert all(lane in strip for lane in (
        "voice-lane-ttft", "voice-lane-tool", "voice-lane-cutover",
    ))
    assert ".voice-lane i" in styles
    assert "revisionVoidRedispatchCount" in strip
    assert 'aria-label="Voice latency percentiles"' in sheet
    assert "percentilePair(order.voiceLatency?.[key])" in sheet
    assert "size: A4 portrait;" in styles


def test_signed_live_barge_in_waits_for_cancellation_and_persisted_rollback(client, monkeypatch):
    monkeypatch.setenv("PUBLIC_BASE_URL", BASE)
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", SECRET)
    relay = client.app.state.relay
    original_stream = relay.llm.stream
    original_update = relay.db.update_transcript

    async def stream(text, language, *, deterministic=False):
        if "pending their acceptance" in text:
            try:
                yield "Miller "
                yield "still queued"
                await asyncio.Future()
            finally:
                await asyncio.sleep(0.02)
        else:
            async for token in original_stream(text, language, deterministic=deterministic):
                yield token

    def update(*args, **kwargs):
        if args[3] == "Miller":
            time.sleep(0.02)
        return original_update(*args, **kwargs)

    monkeypatch.setattr(relay.llm, "stream", stream)
    monkeypatch.setattr(relay.db, "update_transcript", update)
    headers = {"X-Twilio-Signature": sign("wss://dispatch.example/ws/relay")}
    with call(client, sid="CA-live-timing", session="live-timing", headers=headers) as ws:
        verify(ws)
        ws.send_json({"type": "prompt", "voicePrompt": "partial", "last": False})
        prompt(ws, DEMO["report"]["text"])
        assert ws.receive_json() == {"type": "text", "token": "Miller ", "last": False}
        interrupt = {"type": "interrupt", "utteranceUntilInterrupt": "Miller", "durationUntilInterruptMs": 9000}
        ws.send_json(interrupt)
        ws.send_json(interrupt)
        prompt(ws, DEMO["correction"]["text"])
        assert ws.receive_json()["ttsLanguage"] == "es-US"
        assert "Me interrumpió" in speech(ws)

    snapshot = state(client, "live-timing")
    telemetry = snapshot["voiceTelemetry"]
    assert snapshot["hmacVerified"] and telemetry["source"] == "conversationRelay"
    assert [turn["outcome"] for turn in telemetry["turns"]] == ["completed", "cancelled", "completed"]
    cancelled = telemetry["turns"][1]
    assert 0 <= cancelled["speechEndToFirstTokenMs"] <= cancelled["totalTurnMs"]
    assert cancelled["toolExecMs"] == sum(span["durationMs"] for span in cancelled["toolSpans"])
    cutover, = telemetry["bargeIns"]
    assert cutover["turnIndex"] == cancelled["turnIndex"]
    assert cutover["bargeInCutoverMs"] >= 40
    assert telemetry["summary"]["bargeInCutoverMs"]["p95Ms"] == cutover["bargeInCutoverMs"]
    heard = next(row for row in snapshot["transcripts"] if row["turnIndex"] == cancelled["turnIndex"] + 1)
    assert (heard["text"], heard["interruptedTail"]) == ("Miller", " ")
    assert audit(client, "live-timing")["voiceTelemetry"] == telemetry


def test_a_decline_cascades_and_then_reaches_a_supervisor(client):
    with demo_call(client, "SIM-decline", "SIM-DECLINE") as ws:
        verify(ws)
        dispatch(ws, DEMO["report"]["text"])
        declined = vendor(client, "SIM-decline", "decline")["snapshot"]
        ticket = declined["activeTicket"]
        assert (ticket["rev"], ticket["vendorId"], ticket["vendorStatus"]) == (2, "VND-PRAIRIE", "awaiting_acceptance")
        assert ticket["declinedVendorIds"] == ["VND-MILLER"]
        assert [offer["status"] for offer in declined["vendorOffers"]] == ["declined", "awaiting_acceptance"]
        assert "Miller already declined this job." == dispatch(ws, "Send Miller anyway")
        vendor(client, "SIM-decline", "decline")
        assert "declined and no other vendor qualifies" in speech(ws)
        assert ws.receive_json()["type"] == "end"
        snapshot = state(client, "SIM-decline")
    assert snapshot["handoffPacket"]["reason"] == "Every qualified vendor declined"
    assert snapshot["activeTicket"]["vendorStatus"] == "declined"


def test_a_cold_chain_decline_never_falls_back_to_an_uncertified_vendor(client):
    with reefer_call(client, session="SIM-only", sid="SIM-ONLY", language="en-US") as ws:
        keypad(ws, "7390")
        speech(ws)
        dispatch(ws, "Reefer and a flat tire at milepost 184, 42 degrees")
        vendor(client, "SIM-only", "decline")
        assert "supervisor" in speech(ws)
        assert ws.receive_json()["type"] == "end"
        snapshot = state(client, "SIM-only")
    assert snapshot["activeTicket"]["vendorId"] == "VND-THERMOKING" and snapshot["activeTicket"]["rev"] == 1
    assert "Cold-chain breach" in snapshot["handoffPacket"]["reason"]
    assert [offer["vendorId"] for offer in snapshot["vendorOffers"]] == ["VND-THERMOKING"]


@pytest.mark.parametrize(("body", "expected"), [
    ("ACCEPT", ("accept", None, None, None)),
    ("accept 22", ("accept", 22, None, None)),
    ("ACCEPT ETA 22m", ("accept", 22, None, None)),
    ("Accept, eta: 1 hr.", ("accept", 60, None, None)),
    ("ACCEPT KMTQ 35 mins", ("accept", 35, None, "KMTQ")),
    ("ACCEPT R2 DSP-8421 18", ("accept", 18, 2, None)),
    ("ACCEPT 1:30", ("accept", None, None, None)),
    ("decline KMTQ", ("decline", None, None, "KMTQ")),
])
def test_vendor_reply_parsing(body, expected):
    reply = parse_reply(body)
    assert (reply.decision, reply.eta_min, reply.rev, reply.code) == expected


@pytest.mark.parametrize("body", ["", "Yes", "on my way", "UNACCEPTABLE", "22"])
def test_vendor_reply_parsing_ignores_other_texts(body):
    assert parse_reply(body) is None


def test_only_the_registered_vendor_phone_can_answer_by_text(client, monkeypatch):
    monkeypatch.setenv("VENDOR_SMS_NUMBER", VENDOR)
    with call(client) as ws:
        verify(ws)
        dispatch(ws)
        snapshot = state(client)
        assert snapshot["vendorPhoneRegistered"] and snapshot["vendorOffers"][0]["replyCode"] is None
        assert "not registered" in texted(client, "ACCEPT", sender="+13085550999")
        assert state(client)["activeTicket"]["vendorStatus"] == "awaiting_acceptance"
        assert texted(client, "ACCEPT ETA 22m") == "Confirmed: DSP-8421 Rev 1 accepted, ETA 22 min."
        assert state(client)["activeTicket"]["etaMin"] == 22
        assert texted(client, "ACCEPT") == "DSP-8421 Rev 1 was already accepted."
        # The simulator button never answers for a live call.
        assert client.post("/api/session/test/vendor-reply", json={"decision": "accept"}).status_code == 403


def test_a_decline_never_cuts_off_a_redialed_unverified_caller(client, monkeypatch):
    monkeypatch.setenv("VENDOR_SMS_NUMBER", VENDOR)
    with call(client, sid="CA-first", session="first") as ws:
        verify(ws)
        dispatch(ws, DEMO["report"]["text"])
        # Prairie Rapid is the only other tire vendor, and it declines too.
        texted(client, "DECLINE")
    with call(client, sid="CA-again", session="again") as ws:
        texted(client, "DECLINE")
        assert "PIN" in dispatch(ws, "Hello, it is me again")
        assert state(client, "again")["active"] and state(client, "again")["handoffPacket"] is None
    assert "escalate_warm_handoff" in [
        tool["name"] for tool in state(client, "first")["toolCalls"]]


def test_a_bare_reply_ignores_offers_left_unanswered_for_hours(client, db_path, monkeypatch):
    monkeypatch.setenv("VENDOR_SMS_NUMBER", VENDOR)
    with call(client, sid="CA-old", session="old") as ws:
        verify(ws)
        dispatch(ws)
    with Database(db_path).connection(write=True) as conn:
        conn.execute("UPDATE vendor_offers SET offered_at = offered_at - 86400")
    with call(client, sid="CA-new", session="new", number=OTHER) as ws:
        verify(ws, "My PIN is 7390")
        dispatch(ws, "Reefer alarm at milepost 184 westbound")
        assert texted(client, "ACCEPT").startswith("Confirmed: DSP-8422 Rev 1 accepted")


def test_an_unregistered_phone_needs_the_offer_code(client):
    with call(client) as ws:
        verify(ws)
        dispatch(ws)
        code = state(client)["vendorOffers"][0]["replyCode"]
        assert "No job matches" in texted(client, "ACCEPT 22")
        assert state(client)["activeTicket"]["vendorStatus"] == "awaiting_acceptance"
        assert texted(client, f"accept {code.lower()} 22") == "Confirmed: DSP-8421 Rev 1 accepted, ETA 22 min."
        assert texted(client, f"DECLINE {code}") == "DSP-8421 Rev 1 was already accepted."
        assert state(client)["activeTicket"]["vendorStatus"] == "accepted"


def test_code_guessing_from_one_phone_is_limited(client):
    replies = [texted(client, "ACCEPT BBBB", sender="+13085550777") for _ in range(31)]
    assert "No job matches" in replies[29] and replies[30].startswith("Too many replies")


# v2.6: "Watch Live Calls" follows phone calls, never the simulator or a browser call.


def test_watch_live_calls_follows_only_phone_calls(client, monkeypatch):
    call_sid = "CA" + "5e" * 16
    with client.websocket_connect("/ws/live") as watcher:
        assert watcher.receive_json() == {"type": "live", "snapshot": None, "caller": None}
        with demo_call(client, "SIM-quiet", "SIM-QUIET") as ws:
            verify(ws)
        with call(client, sid=call_sid, session="pstn") as ws:
            message = watcher.receive_json()
            assert message["caller"] == "•••• 0123" and message["snapshot"]["sessionId"].startswith("LIVE-")
            with call(client, sid="CA-web", session="web", number="client:yardline-web"):
                pass
            verify(ws)
            while not (message := watcher.receive_json())["snapshot"]["state"]["verified"]:
                assert message["caller"] == "•••• 0123"
            assert call_sid not in json.dumps(message)
            live_id = message["snapshot"]["sessionId"]
            assert state(client, live_id)["active"]
            operator_reset(client, monkeypatch, live_id)
        while (message := watcher.receive_json())["snapshot"] is not None:
            pass


def test_watch_live_calls_needs_the_console_key_when_set(client, monkeypatch):
    monkeypatch.setenv("CONSOLE_API_KEY", "test-console")
    with pytest.raises(WebSocketDisconnect), client.websocket_connect("/ws/live"):
        pytest.fail("Live feed opened without the key")
    with client.websocket_connect("/ws/live", subprotocols=["yardline", "auth.test-console"]) as watcher:
        assert watcher.receive_json()["snapshot"] is None


def test_dial_bridged_false_and_relay_error_code_play_emergency_fallback(client):
    res = client.post("/twilio/dial-status", data={"CallSid": CALL_SID, "DialCallStatus": "completed", "DialBridged": "false"})
    assert res.status_code == 200 and "911" in res.text and "<Hangup" in res.text

    err = client.post("/twiml/handoff", data={"CallSid": CALL_SID, "ErrorCode": "64001"})
    assert err.status_code == 200 and "911" in err.text and "<Say" in err.text
