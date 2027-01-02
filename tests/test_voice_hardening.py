"""Wave 38: Voice production hardening (streaming markdown sanitization, TTS/STT env overrides, proxy headers)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from xml.etree import ElementTree as ET

import httpx
from fastapi.testclient import TestClient

from server.app import create_app
from server.llm import StreamingLLM, clean_spoken_chunk


def test_clean_spoken_chunk_strips_markdown_and_preserves_spacing_and_accents():
    chunks = [
        "**",
        "Confirmed:",
        " ",
        "`YL-402`",
        " dispatched at *mile 114*.\n- ",
        "¿Está seguro en el acotamiento? ",
        "[Map](https://example.com/map)",
    ]
    joined = "".join(clean_spoken_chunk(c) for c in chunks)
    assert "**" not in joined
    assert "*" not in joined
    assert "`" not in joined
    assert "https://" not in joined
    assert "Confirmed: YL-402 dispatched at mile 114." in joined
    assert "¿Está seguro en el acotamiento?" in joined
    assert "Map" in joined


def test_streaming_llm_strips_markdown_tokens_from_sse(monkeypatch):
    monkeypatch.setenv("LLM_PROVIDER", "openai")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")

    sse_body = (
        'data: {"choices":[{"delta":{"content":"**"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":"Dispatching"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":" `YL-109` **now**."}}]}\n\n'
        "data: [DONE]\n\n"
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=sse_body, headers={"content-type": "text/event-stream"})

    llm = StreamingLLM(transport=httpx.MockTransport(handler))

    async def collect():
        return [tok async for tok in llm.stream("Dispatching YL-109 now.", "en-US")]

    tokens = asyncio.run(collect())
    out = "".join(tokens)
    assert "**" not in out
    assert "`" not in out
    assert out == "Dispatching YL-109 now."


def test_voice_twiml_respects_tts_and_stt_env_overrides(tmp_path, monkeypatch):
    monkeypatch.setenv("TWILIO_VALIDATE_SIGNATURE", "false")
    monkeypatch.setenv("TTS_PROVIDER", "ElevenLabs")
    monkeypatch.setenv("TRANSCRIPTION_PROVIDER", "Deepgram")
    monkeypatch.setenv("SPEECH_MODEL", "nova-3-general")
    monkeypatch.setenv("TTS_VOICE_EN", "UgBBYS2sOqTuMpoF3BR0-1.0_0.5_0.8")
    monkeypatch.setenv("TTS_VOICE_ES", "EXAVITQu4vr4xnSDxMaL-1.0_0.5_0.8")

    with TestClient(create_app(str(tmp_path / "yardline.sqlite"))) as client:
        resp = client.post("/twiml/voice", data={"CallSid": "CA123"})
        assert resp.status_code == 200
        root = ET.fromstring(resp.text)
        langs = {el.attrib["code"]: el.attrib for el in root.findall(".//Language")}
        assert langs["en-US"]["ttsProvider"] == "ElevenLabs"
        assert langs["en-US"]["voice"] == "UgBBYS2sOqTuMpoF3BR0-1.0_0.5_0.8"
        assert langs["en-US"]["transcriptionProvider"] == "Deepgram"
        assert langs["en-US"]["speechModel"] == "nova-3-general"
        assert langs["es-US"]["ttsProvider"] == "ElevenLabs"
        assert langs["es-US"]["voice"] == "EXAVITQu4vr4xnSDxMaL-1.0_0.5_0.8"


def test_dockerfile_forwards_proxy_headers():
    dockerfile = (Path(__file__).resolve().parents[1] / "Dockerfile").read_text(encoding="utf-8")
    assert "--proxy-headers" in dockerfile
    assert "--forwarded-allow-ips" in dockerfile
