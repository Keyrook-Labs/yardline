"""ConversationRelay interim speech and silence check-ins through the live relay."""

import json
import time
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient

from server.app import create_app

SESSION = "SIM-turn-taking"
DRILL = {"type": "info", "event": "silence_timeout"}


@pytest.fixture
def client_for(tmp_path, monkeypatch):
    for name in ("CONSOLE_API_KEY", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "VENDOR_SMS_NUMBER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ENFORCE_TWILIO_SIGNATURE", "false")
    monkeypatch.setenv("LLM_PROVIDER", "mock")
    monkeypatch.setattr("server.relay.playback_seconds", lambda text: 0.03)

    @contextmanager
    def client(timeout=0):
        monkeypatch.setenv("YARDLINE_SILENCE_REPROMPT_SEC", str(timeout))
        with TestClient(create_app(tmp_path / "turn-taking.sqlite")) as connection:
            yield connection

    return client


def setup(ws, language="en-US"):
    ws.send_json({"type": "setup", "callSid": SESSION, "customParameters": {"language": language}})


def prompt(ws, text, *, last=True):
    ws.send_json({"type": "prompt", "voicePrompt": text, "last": last})


def spoken(ws):
    tokens = []
    while True:
        frame = ws.receive_json()
        if frame["type"] == "language":
            continue
        assert frame["type"] == "text", frame
        tokens.append(frame["token"])
        if frame["last"]:
            return "".join(tokens)


def snapshot(client):
    return client.get(f"/api/state/{SESSION}").json()


def wait_state(client, ready):
    deadline = time.monotonic() + 3
    while True:
        state = snapshot(client)
        if ready(state):
            return state
        assert time.monotonic() < deadline, state
        time.sleep(0.01)


def nudge_count(state):
    return state["voiceTelemetry"]["silenceRepromptCount"]


def audit(client):
    response = client.get(f"/api/session/{SESSION}/audit")
    assert response.status_code == 200
    return response.json()


def test_live_partial_is_redacted_before_fanout_and_final_prompt_runs_the_turn(client_for, monkeypatch):
    secret = "partial-demo-credential"
    monkeypatch.setenv("OPENAI_API_KEY", secret)
    with client_for() as client, client.websocket_connect("/ws/relay") as ws:
        setup(ws)
        assert "Yardline" in spoken(ws)
        with client.websocket_connect(f"/ws/console/{SESSION}") as console:
            assert console.receive_json()["partialPrompt"] is None
            ws.send_json(DRILL)  # Simulator drill frames must have no effect on a Twilio socket.
            prompt(ws, f"Roadside PIN 4\u200b8 clave dos code 7; ref 913; call +1 (308) 555-0146 "
                       f"https://dispatch.example/private www.fleet.example/claim {secret}", last=False)
            live = console.receive_json()
            while live["partialPrompt"] is None:
                live = console.receive_json()
            preview = live["partialPrompt"]
            assert preview.startswith("Roadside PIN •• clave • code •; ref •••")
            assert "[redacted URL]" in preview
            for private in ("48", "dos", "913", "555", "0146", "dispatch.example", "fleet.example", secret):
                assert private not in preview
            assert client.app.state.relay.hub.sessions[SESSION].partial_prompt == preview
            assert not live["voiceTelemetry"]["turns"]
            assert not live["toolCalls"]
            assert not nudge_count(live)
            assert [entry["role"] for entry in live["transcripts"]] == ["assistant"]
            assert not any(event["type"] == "prompt" for event in live["protocolEvents"])
            partial_wire = next(frame for frame in audit(client)["frames"]
                                if frame["type"] == "prompt" and frame["data"]["last"] is False)
            assert "dispatch.example" not in json.dumps(partial_wire)

            prompt(ws, "My PIN is 4812")
            assert "418" in spoken(ws)
            final = wait_state(client, lambda state: len(state["voiceTelemetry"]["turns"]) == 1)
            assert final["partialPrompt"] is None
            assert final["state"]["verified"]


@pytest.mark.parametrize("language", ["en-US", "es-US"])
@pytest.mark.parametrize("trigger", ["timer", "simulator"])
def test_bilingual_check_ins_follow_dispatch_context_and_reach_audit(client_for, language, trigger):
    spanish = language == "es-US"
    with client_for(0.15 if trigger == "timer" else 0) as client, client.websocket_connect("/ws/sim") as ws:
        setup(ws, language)
        spoken(ws)

        def check_in(count, *expected):
            if trigger == "simulator":
                ws.send_json(DRILL)
            wait_state(client, lambda state: nudge_count(state) == count)
            reply = spoken(ws)
            assert all(fragment in reply.lower() for fragment in expected), reply

        check_in(1, *(("acotamiento", "pin", "emergencia") if spanish else ("shoulder", "pin", "emergency")))
        for digit in "4812":
            ws.send_json({"type": "dtmf", "digit": digit})
        assert "418" in spoken(ws)
        check_in(2, *(("milla", "i-80", "dirección", "avería") if spanish else ("milepost", "i-80", "headed", "broke down")))
        prompt(ws, "Se me ponchó una llanta en la milla 142 rumbo este" if spanish
               else "My tire blew out at milepost 142 eastbound")
        spoken(ws)
        assert snapshot(client)["activeTicket"]
        check_in(3, *(("registrado", "proveedor", "supervisor") if spanish else ("dispatch is logged", "update", "vendor", "supervisor")))

        state = snapshot(client)
        samples = [{"trigger": trigger, "context": context, "language": language, "consecutiveCount": 1}
                   for context in ("unverified", "verified", "ticket")]
        assert state["voiceTelemetry"]["silenceReprompts"] == samples
        assert len(state["voiceTelemetry"]["turns"]) == 2
        assert audit(client)["voiceTelemetry"] == state["voiceTelemetry"]


@pytest.mark.parametrize("driver_input", ["speech", "dtmf", "interrupt"])
def test_silence_cap_and_reset_on_driver_activity(client_for, driver_input):
    with client_for() as client, client.websocket_connect("/ws/sim") as ws:
        setup(ws)
        spoken(ws)
        for count in (1, 2):
            ws.send_json(DRILL)
            wait_state(client, lambda state: nudge_count(state) == count)
            spoken(ws)
        ws.send_json(DRILL)
        prompt(ws, "Still here", last=False)
        wait_state(client, lambda state: state["partialPrompt"] == "Still here")
        ws.send_json(DRILL)
        if driver_input == "speech":
            prompt(ws, "")  # An empty final prompt also ends the partial and resets the cap.
        elif driver_input == "dtmf":
            ws.send_json({"type": "dtmf", "digit": "4"})
        else:
            ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": "Dispatch"})
        cleared = wait_state(client, lambda state: state["partialPrompt"] is None)
        assert nudge_count(cleared) == 2
        assert len(cleared["transcripts"]) == 3
        ws.send_json(DRILL)
        next_check = wait_state(client, lambda state: nudge_count(state) == 3)
        assert [event["consecutiveCount"] for event in next_check["voiceTelemetry"]["silenceReprompts"]] == [1, 2, 1]
        spoken(ws)


def test_timer_waits_for_speech_and_stops_after_two_check_ins(client_for):
    with client_for(0.15) as client, client.websocket_connect("/ws/sim") as ws:
        setup(ws)
        spoken(ws)
        prompt(ws, "Roadside 49", last=False)
        wait_state(client, lambda state: state["partialPrompt"] == "Roadside ••")
        time.sleep(0.22)
        assert nudge_count(snapshot(client)) == 0
        prompt(ws, "")
        for count in (1, 2):
            wait_state(client, lambda state: nudge_count(state) == count)
            spoken(ws)
        time.sleep(0.22)
        assert nudge_count(snapshot(client)) == 2
        assert client.app.state.relay.hub.sessions[SESSION].silence_timer is None


@pytest.mark.parametrize("end", ["disconnect", "reset", "handoff"])
def test_call_end_cleans_up_silence_and_partial_state(client_for, end):
    with client_for(0.15) as client:
        with client.websocket_connect("/ws/sim") as ws:
            setup(ws)
            spoken(ws)
            call = client.app.state.relay.hub.sessions[SESSION]
            if end == "disconnect":
                prompt(ws, "PIN 7", last=False)
                wait_state(client, lambda state: state["partialPrompt"] == "PIN •")
            elif end == "reset":
                assert call.silence_timer is not None
                assert client.post(f"/api/session/{SESSION}/reset").json()["partialPrompt"] is None
            else:
                prompt(ws, "There's smoke, emergency")
                assert "911" in spoken(ws)
                ws.send_json(DRILL)
                assert ws.receive_json()["type"] == "end"
                ws.send_json(DRILL)
                assert nudge_count(snapshot(client)) == 0

        done = wait_state(client, lambda state: not state["active"])
        assert done["partialPrompt"] is None
        assert not nudge_count(done)
        assert call.silence_timer is None and call.task is None


def test_voice_twiml_emits_speaker_events_and_no_partial_on_hangup(client_for):
    with client_for() as client:
        xml = client.post("/twiml/voice").text
        assert 'events="speaker-events"' in xml
        assert 'partialPromptOnHangup="false"' in xml
        assert 'partialPrompts="true"' in xml


def test_live_speaker_events_gate_silence_and_handoff_end(client_for, monkeypatch):
    with client_for(0.15) as client:
        client.app.state.relay.handoff_speaker_grace_ceiling_sec = 0.25
        with client.websocket_connect("/ws/relay") as ws:
            setup(ws)
            spoken(ws)
            # Active speaker events suppress silence check-ins until both turn off.
            ws.send_json({"type": "info", "name": "agentSpeaking", "value": "on"})
            ws.send_json({"type": "info", "name": "clientSpeaking", "value": "on"})
            time.sleep(0.22)
            assert nudge_count(snapshot(client)) == 0
            ws.send_json({"type": "info", "name": "agentSpeaking", "value": "off"})
            time.sleep(0.22)
            assert nudge_count(snapshot(client)) == 0
            ws.send_json({"type": "info", "name": "clientSpeaking", "value": "off"})
            wait_state(client, lambda state: nudge_count(state) == 1)
            spoken(ws)

            # Emergency handoff waits for live agentSpeaking="off" instead of cutting short.
            ws.send_json({"type": "info", "name": "agentSpeaking", "value": "on"})
            prompt(ws, "There is smoke coming off my trailer")
            assert "911" in spoken(ws)
            time.sleep(0.08)
            assert snapshot(client)["handoffStatus"] == "announcing"
            ws.send_json({"type": "info", "name": "agentSpeaking", "value": "off"})
            end = ws.receive_json()
            assert end["type"] == "end"
            doc = audit(client)
            assert doc["server"]["version"] == "2.14.0"
            assert any(f["type"] == "info" and f["data"].get("name") == "agentSpeaking" for f in doc["frames"])


def test_late_agent_on_extends_playback_and_late_input_cannot_rewrite_end(client_for, monkeypatch):
    with client_for() as client, client.websocket_connect("/ws/relay") as ws:
        setup(ws)
        spoken(ws)
        monkeypatch.setattr("server.relay.playback_seconds", lambda _: 0.18)
        prompt(ws, "Smoke in the cab")
        assert "911" in spoken(ws)
        call = client.app.state.relay.hub.sessions[SESSION]
        # First speaker event of the entire call, after all text was sent.
        ws.send_json({"type": "info", "name": "agentSpeaking", "value": "on"})
        prompt(ws, "still speaking", last=False)
        ws.send_json({"type": "dtmf", "digit": "7"})
        ws.send_json({"type": "info", "name": "clientSpeaking", "value": "off"})
        time.sleep(0.23)
        pending = snapshot(client)
        assert pending["handoffStatus"] == "announcing" and pending["partialPrompt"] is None
        assert not call.digits
        ws.send_json({"type": "info", "name": "agentSpeaking", "value": "off"})
        end = ws.receive_json()
        assert end["type"] == "end"
        prompt(ws, "supervisor")
        ws.send_json({"type": "interrupt", "utteranceUntilInterrupt": "If"})
    doc = audit(client)
    assert doc["frames"][-1]["type"] == "end"
    assert doc["supervisorBriefing"]["handoffPacket"] == json.loads(end["handoffData"])
    assert doc["supervisorBriefing"]["severity"] == "EMERGENCY"


@pytest.mark.parametrize("drop_off", [False, True])
def test_late_agent_start_shortens_estimate_or_times_out(client_for, monkeypatch, drop_off):
    with client_for() as client, client.websocket_connect("/ws/relay") as ws:
        setup(ws)
        spoken(ws)
        relay = client.app.state.relay
        relay.handoff_speaker_grace_ceiling_sec = 0.25 if drop_off else 2
        monkeypatch.setattr("server.relay.playback_seconds", lambda _: 1.5)
        prompt(ws, "Fire")
        spoken(ws)
        started = time.monotonic()
        ws.send_json({"type": "info", "name": "agentSpeaking", "value": "on"})
        if not drop_off:
            ws.send_json({"type": "info", "name": "agentSpeaking", "value": "off"})
        assert ws.receive_json()["type"] == "end"
        elapsed = time.monotonic() - started
        assert elapsed < 1.0
        if drop_off:
            assert elapsed >= 0.15


@pytest.mark.parametrize("stop", ["disconnect", "cancel", "reset"])
def test_aborted_announcement_never_reports_a_transfer(client_for, monkeypatch, stop):
    with client_for() as client:
        relay = client.app.state.relay
        with client.websocket_connect("/ws/relay") as ws:
            setup(ws)
            spoken(ws)
            monkeypatch.setattr("server.relay.playback_seconds", lambda _: 5)
            prompt(ws, "Fire")
            assert "911" in spoken(ws)
            call = relay.hub.sessions[SESSION]
            if stop == "reset":
                client.portal.call(lambda: relay.reset(SESSION, operator=True))
            elif stop == "cancel":
                client.portal.call(relay.cancel, call)
        assert not call.active and call.task is None and call.silence_timer is None
        assert call.handoff_status == "follow_up" and call.handoff["severity"] == "EMERGENCY"
        assert not any(frame["type"] == "end" for frame in call.frames)
        assert (snapshot(client)["handoffPacket"] is None) == (stop == "reset")


def test_info_is_allowlisted_for_live_state_and_audit(client_for):
    with client_for() as client, client.websocket_connect("/ws/relay") as ws:
        setup(ws)
        spoken(ws)
        for name, value in [([], "on"), ("agentSpeaking", {"metadata": "private"}),
                            ("clientSpeaking", True), ("unknown", "private"), (None, None)]:
            ws.send_json({"type": "info", "name": name, "value": value})
        ws.send_json({"type": "info", "name": "agentSpeaking", "value": "off", "other": "private"})
        prompt(ws, "Hello")
        spoken(ws)
        call = client.app.state.relay.hub.sessions[SESSION]
        assert not call.active_speakers and not call.agent_speaking_events
        info = [f["data"] for f in audit(client)["frames"] if f["type"] == "info"]
        assert info == [{"ignored": True}] * 5 + [{"name": "agentSpeaking", "value": "off"}]
