"""Wave 13: Graceful Twilio ConversationRelay error-frame recovery, bilingual fallback & storm guard."""

from __future__ import annotations

from fastapi.testclient import TestClient

from server.app import create_app


def _drain_turn(ws):
    tokens = []
    while True:
        f = ws.receive_json()
        if f.get("type") == "text":
            tokens.append(f.get("token", ""))
            if f.get("last"):
                return "".join(tokens)


def test_yardline_error_frame_speaks_bilingual_recovery_and_logs_telemetry(tmp_path):
    app = create_app(db_path=str(tmp_path / "yardline.db"))
    with TestClient(app) as client:
        # English call recovery + anti-storm throttle
        with client.websocket_connect("/ws/sim") as ws:
            ws.send_json({"type": "setup", "callSid": "SIM-err-en", "customParameters": {"sessionId": "SIM-err-en"}})
            _drain_turn(ws)

            ws.send_json({
                "type": "error",
                "code": 64101,
                "description": "STT timeout on +15551234567",
            })
            spoken = _drain_turn(ws)
            assert "broke up on the highway" in spoken.lower()
            assert "pin" in spoken.lower()

            # Immediate second error inside cooldown should not spawn another spoken prompt
            ws.send_json({"type": "error", "code": 64101, "description": "repeat storm"})

        snap = client.get("/api/state/SIM-err-en").json()
        assert snap["voiceTelemetry"]["errorRecoveryCount"] == 1
        assert len(snap["voiceTelemetry"]["errorRecoveries"]) == 1
        assert "5551234567" not in snap["voiceTelemetry"]["errorRecoveries"][0]["reason"]

        # Spanish call recovery
        with client.websocket_connect("/ws/sim") as ws:
            ws.send_json({
                "type": "setup",
                "callSid": "SIM-err-es",
                "customParameters": {"sessionId": "SIM-err-es", "language": "es-US"},
            })
            _drain_turn(ws)
            ws.send_json({"type": "error", "code": 64102, "description": "carrier drop"})
            es_spoken = _drain_turn(ws)
            assert "se cortó" in es_spoken.lower()
