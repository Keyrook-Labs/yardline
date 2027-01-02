"""Cancellable text streaming over provider-native SSE APIs."""

import asyncio
import json
import os
import re
from collections.abc import AsyncIterator

import httpx

PROVIDERS = {
    "openai": ("OPENAI_API_KEY", "gpt-4o-mini"),
    "anthropic": ("ANTHROPIC_API_KEY", "claude-haiku-4-5"),
    "gemini": ("GEMINI_API_KEY", "gemini-2.5-flash"),
}


_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\((?:https?://|mailto:)[^)]+\)")
_MD_HEADING_RE = re.compile(r"(?:^|\n)\s*#{2,6}\s+|\r?\n\s*#\s+|^\s*#\s+(?=[A-ZÀ-Ý])")
_MD_BULLET_RE = re.compile(r"\r?\n\s*(?:[-*+•]\s+)?")
_MD_FENCE_RE = re.compile(r"```[a-zA-Z0-9_-]*")


def clean_spoken_chunk(token: str) -> str:
    """Strip markdown tokens from streaming LLM chunks while preserving inter-token spaces and digits."""
    if not token:
        return ""
    cleaned = _MD_LINK_RE.sub(r"\1", token)
    cleaned = _MD_FENCE_RE.sub("", cleaned)
    cleaned = _MD_HEADING_RE.sub(lambda m: " " if "\n" in m.group(0) else "", cleaned)
    cleaned = _MD_BULLET_RE.sub(" ", cleaned)
    cleaned = cleaned.replace("**", "").replace("__", "").replace("~~", "").replace("`", "")
    cleaned = re.sub(r"(?<!\d)\*|\*(?!\d)", "", cleaned)
    return re.sub(r" {2,}", " ", cleaned)


def select_provider():
    requested = os.getenv("LLM_PROVIDER", "auto").strip().lower()
    if requested == "auto":
        return next((provider for provider, (key, _) in PROVIDERS.items() if os.getenv(key)), "mock")
    if requested == "mock":
        return "mock"
    if requested not in PROVIDERS:
        raise ValueError("LLM_PROVIDER must be auto, openai, anthropic, gemini, or mock")
    return requested if os.getenv(PROVIDERS[requested][0]) else "mock"


class StreamingLLM:
    def __init__(self, *, transport=None):
        self.provider = select_provider()
        self.transport = transport

    async def stream(self, response, language, *, deterministic=False) -> AsyncIterator[str]:
        """Only pass server-authored text to this adapter."""
        if self.provider != "mock" and not deterministic:
            emitted = False
            try:
                async with asyncio.timeout(8):
                    async for token in self._remote(response, language):
                        cleaned = clean_spoken_chunk(token)
                        if not cleaned or (not emitted and not cleaned.strip()):
                            continue
                        emitted = True
                        yield cleaned
                if emitted:
                    return
            except (httpx.HTTPError, ValueError, TimeoutError):
                if emitted:
                    yield " " + response
                    return
        for token in re.findall(r"\S+\s*|\s+", response):
            await asyncio.sleep(0)
            yield token

    async def _remote(self, response, language):
        provider = self.provider
        key_name, default = PROVIDERS[provider]
        key = os.environ[key_name]
        model = os.getenv(f"{provider.upper()}_MODEL") or default
        prompt = (
            f"Speak in {language}. Briefly restate the supplied dispatch message for a driver. "
            "Keep every fact and instruction. Never add a claim, ask for a license number, or change the outcome. "
            "Return only speech."
        )
        if provider == "openai":
            url = "https://api.openai.com/v1/chat/completions"
            headers = {"Authorization": f"Bearer {key}"}
            body = {"model": model, "stream": True, "max_completion_tokens": 160, "messages": [
                {"role": "system", "content": prompt}, {"role": "user", "content": response},
            ]}
        elif provider == "anthropic":
            url = "https://api.anthropic.com/v1/messages"
            headers = {"x-api-key": key, "anthropic-version": "2023-06-01"}
            body = {"model": model, "stream": True, "max_tokens": 160, "system": prompt, "messages": [
                {"role": "user", "content": response},
            ]}
        else:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"
            headers = {"x-goog-api-key": key}
            body = {
                "systemInstruction": {"parts": [{"text": prompt}]},
                "contents": [{"role": "user", "parts": [{"text": response}]}],
                "generationConfig": {"maxOutputTokens": 200},
            }
        async with httpx.AsyncClient(timeout=5, transport=self.transport) as client:
            async with client.stream("POST", url, headers=headers, json=body) as stream:
                stream.raise_for_status()
                async for line in stream.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    if not data:
                        continue
                    payload = json.loads(data)
                    if payload.get("error") or payload.get("type") == "error":
                        raise ValueError("Provider streaming error")
                    if provider == "openai":
                        choices = payload.get("choices", [])
                        tokens = [choice.get("delta", {}).get("content") for choice in choices[:1]]
                    elif provider == "anthropic":
                        delta = payload.get("delta", {})
                        tokens = [delta.get("text")] if payload.get("type") == "content_block_delta" else []
                    else:
                        tokens = [
                            part.get("text") for candidate in payload.get("candidates", [])[:1]
                            for part in candidate.get("content", {}).get("parts", []) if not part.get("thought")
                        ]
                    for token in tokens:
                        if isinstance(token, str) and token:
                            yield token
