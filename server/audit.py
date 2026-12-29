"""yardline.audit/v1: the redacted export of one call's wire frames and dispatch records.

Redaction happens here, on the server. Wire frames are redacted as they are recorded, so PIN digits
are never held in the recording, and the finished document is redacted again before it leaves.
"""

import json
import math
import os
import re
from datetime import datetime, timezone

from .db import encode
from .fleet import DIGITS, LICENSE_FIELD, PINS, TEMPERATURE, extract_pin, normalize, whisper_briefing
from .twilio_security import valid_session_id

SCHEMA = "yardline.audit/v1"
# Past this many frames the oldest are dropped, and the export says how many.
WIRE_LIMIT = 5000
MAX_TEXT = 8192
# Real frames are a few kilobytes at most.
MAX_FRAME = 16384
MAX_DEPTH = 12
PIN_MASK = "••••"
REDACTION_RULES = [
    "DTMF digits, spoken PINs and pin arguments are masked with •",
    "Phone numbers keep their last four digits only",
    "Twilio SIDs, API keys, access tokens and configured secrets are masked",
    "Text after a license or CDL mention is dropped",
]

# Values under these keys are PIN material whatever their type.
PIN_KEYS = {"pin", "digits", "pinbuffer"}
# Caller speech gets no allowance for text that looks like a ticket or PO number.
SPEECH_KEYS = {"voiceprompt"}
# Opaque IDs can hold any run of digits, so only credential patterns apply to them.
ID_KEYS = {"sessionid", "callsid", "parentcallsid"}
# Server counters and durations (any key ending "ms") may equal a PIN by chance.
COUNTER_KEYS = {"seq", "droppedframes"}
SECRET_VARS = (
    "TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SECRET", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY", "CONSOLE_API_KEY", "OUTBOUND_API_KEY",
)
DIFF_FIELDS = (
    "unitId", "corridor", "milepost", "direction", "issueType", "priority", "reeferTempF",
    "vendorName", "etaMin", "poNumber",
)

TIMESTAMP = re.compile(r"\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?")
# Ticket and PO numbers issued by the server, which would otherwise read as four-digit PINs.
SERVER_ID = re.compile(r"(?<![A-Za-z0-9])(?:DSP-[0-9]{1,6}|PO-[0-9]{1,6}-[0-9]{1,3})(?![A-Za-z0-9])")
# Code points that render as nothing: controls other than tabs and line breaks, Unicode format characters
# (zero-width space, soft hyphen, byte order mark, bidi marks, tags) and the other default-ignorables.
INVISIBLE = re.compile(
    r"[\x00-\x08\x0e-\x1f\x7f-\x9f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160"
    r"\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0"
    r"\ufff0-\ufffb\U000110bd\U000110cd\U00013430-\U0001343f\U0001bca0-\U0001bca3\U0001d173-\U0001d17a"
    r"\U000e0000-\U000e0fff]"
)
# More of the same token, hidden behind invisible characters.
HIDDEN_TAIL = re.compile(f"(?:{INVISIBLE.pattern})+[A-Za-z0-9]")
# No-break, thin and ideographic spaces read as a space, so they must separate digits like one.
ODD_SPACE = re.compile(r"[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]")
# Each SPLIT_ pattern is used on text with its invisible characters taken out. That can glue a word, or a
# second number, onto a match, so none of them lets a neighboring letter excuse it.
CREDENTIAL_SHAPES = (
    r"(?:"
    r"(AC|SK)(?=[A-Za-z]{0,64}[0-9])[A-Za-z0-9]{16,}"  # Twilio account and API key SIDs
    r"|(sk-)[A-Za-z0-9_-]{8,}"  # OpenAI and Anthropic keys
    r"|(AIza)[A-Za-z0-9_-]{20,}"  # Google API keys
    # JWTs such as Voice SDK tokens. Bounded segments keep hostile input from going quadratic.
    r"|eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{4,1024}"
    r")"
)
SPLIT_CREDENTIAL = re.compile(CREDENTIAL_SHAPES)
CREDENTIAL = re.compile(r"(?<![A-Za-z0-9])" + CREDENTIAL_SHAPES)
SPLIT_BEARER = re.compile(r"(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}", re.I)
BEARER = re.compile(r"\b" + SPLIT_BEARER.pattern, re.I)
PHONE_SHAPES = (
    r"\+[0-9](?:[ ().-]{0,2}[0-9]){6,14}"
    r"|(?:1[ .-])?\(?[0-9]{3}\)?[ .-]{0,2}[0-9]{3}[ .-]?[0-9]{4}"
    r"|[0-9]{10,15}"
    r"|[0-9]{3}-[0-9]{4}"
)
SPLIT_PHONE = re.compile(rf"(?<![0-9])(?:{PHONE_SHAPES}|\+?[0-9]{{10,}})(?![0-9])")
PHONE = re.compile(rf"(?<![A-Za-z0-9+])(?:{PHONE_SHAPES})(?![A-Za-z0-9])")
# A license or CDL mention drops the rest of the string.
LICENSE_TAIL = re.compile(f"(?:{LICENSE_FIELD.pattern}).*", re.I | re.S)
MASKED_TAIL = re.compile(PIN_MASK + r" [0-9]{4}")
# The kept tail of a masked phone number must survive a second pass.
UNMASKED = rf"(?<!{PIN_MASK} )(?<![A-Za-z0-9])"
DIGIT_GROUP = re.compile(UNMASKED + r"[0-9]+(?:[ .-]+[0-9]+)*(?![A-Za-z0-9])")
ATOM = rf"(?:[0-9]|{'|'.join(DIGITS)})"
# STT can leave fillers between the digits of a spoken PIN.
FILLER = r"(?:(?:uh|um|er|eh|hmm|dash|and|then|y|pues|luego)[ ,.-]+)*"
SPOKEN_PIN = re.compile(UNMASKED + rf"{ATOM}(?:[ ,.-]+{FILLER}{ATOM}){{3,}}(?![A-Za-z0-9])", re.I)
FOUR_DIGITS = re.compile(UNMASKED + r"[0-9]{4}(?![A-Za-z0-9])")
KNOWN_PIN = re.compile("|".join(PINS.values()))


def visible(text):
    """`text` as a reader sees it."""
    return ODD_SPACE.sub(" ", INVISIBLE.sub("", text))


def _across(pattern, replace, text):
    """pattern.sub() as if `text` had no invisible characters. Those outside a match stay where they are."""
    if not INVISIBLE.search(text):
        return text
    at = [index for index, char in enumerate(text) if not INVISIBLE.match(char)]
    pieces, done = [], 0
    for match in pattern.finditer("".join(text[index] for index in at)):
        pieces += text[done:at[match.start()]], replace(match)
        done = at[match.end() - 1] + 1
    return "".join(pieces) + text[done:]


def _mask(pattern, replace, text, *, split=None):
    """One rule, across invisible characters and then as usual, so one can neither hide a match nor cost one."""
    return pattern.sub(replace, _across(split or pattern, replace, text))


def mask_credentials(text):
    for name in SECRET_VARS:
        secret = visible(os.getenv(name, ""))
        if len(secret) >= 8:
            text = _mask(re.compile(re.escape(secret)), lambda _: "[redacted secret]", text)
    text = _mask(BEARER, lambda match: f"{match[1]} [redacted]", text, split=SPLIT_BEARER)

    def mask(match):
        prefix = match[1] or match[2] or match[3]
        return prefix + PIN_MASK if prefix else "[redacted token]"

    return _mask(CREDENTIAL, mask, text, split=SPLIT_CREDENTIAL)


def _mask_phone(match):
    tail = re.sub(r"[^0-9]", "", match[0])[-4:]
    return f"{PIN_MASK} {PIN_MASK if KNOWN_PIN.fullmatch(tail) else tail}"


def _mask_group(match):
    return PIN_MASK if sum(char.isdigit() for char in match[0]) == 4 else match[0]


def redact_text(text, *, speech=False):
    """Masks credentials, phone numbers and PINs in one string. Safe to apply twice.

    An invisible character hides nothing: every rule also matches across it, and it is dropped afterwards.
    """
    if TIMESTAMP.fullmatch(visible(text)):
        return visible(text)
    text = _mask(LICENSE_TAIL, lambda _: "[redacted]", mask_credentials(ODD_SPACE.sub(" ", text)))
    kept = []

    def keep(match):
        # Digits or letters hiding behind an invisible character make this something other than an ID.
        if KNOWN_PIN.search(match[0]) or HIDDEN_TAIL.match(match.string, match.end()):
            return match[0]
        kept.append(match[0])
        return chr(0xE000 + len(kept) - 1)

    if not speech:
        text = SERVER_ID.sub(keep, text)
    text = _mask(PHONE, _mask_phone, text, split=SPLIT_PHONE)
    text = _mask(KNOWN_PIN, lambda _: PIN_MASK, text)
    text = _mask(SPOKEN_PIN, lambda _: PIN_MASK, text)
    text = _mask(FOUR_DIGITS, lambda _: PIN_MASK, text)
    text = INVISIBLE.sub("", _mask(DIGIT_GROUP, _mask_group, text))
    # Whatever the dispatcher's own parser would still read as a PIN never leaves in caller speech.
    if speech and extract_pin(TEMPERATURE.sub(" ", normalize(MASKED_TAIL.sub(" ", text))), None):
        text = "[redacted]"
    for index, value in enumerate(kept):
        text = text.replace(chr(0xE000 + index), value)
    # Cut only after masking, so a number split at the limit cannot slip through.
    return text[:MAX_TEXT]


def redact_value(value, key="", depth=0):
    """Redacts any JSON value. The key it sits under decides how strict to be."""
    name = str(key).lower()
    if value is None or isinstance(value, bool) or value == "":
        return value
    if name in PIN_KEYS:
        return PIN_MASK
    if name == "digit":
        return "•"
    if depth > MAX_DEPTH:
        return "[truncated]"
    if isinstance(value, dict):
        return {redact_text(str(k)): redact_value(v, k, depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact_value(item, key, depth + 1) for item in value]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, (int, float)):
        counter = name in COUNTER_KEYS or name.endswith("ms")
        return PIN_MASK if str(value) in PINS.values() and not counter else value
    text = str(value)
    # Only a well-formed ID gets the allowance; anything else under these keys is free text.
    if name in ID_KEYS and valid_session_id(text) and not text.isdigit():
        return mask_credentials(text)[:MAX_TEXT]
    if name == "handoffdata":
        # Twilio carries this packet as a JSON string, so redact inside it.
        try:
            return encode(redact_value(json.loads(text), depth=depth + 1))
        except (ValueError, RecursionError):
            pass
    return redact_text(text, speech=name in SPEECH_KEYS)


def wire_record(seq, elapsed_seconds, direction, frame):
    """One ConversationRelay frame as it crossed the socket, redacted."""
    data = {key: value for key, value in frame.items() if key != "type"}
    try:
        oversized = len(json.dumps(data, ensure_ascii=False)) > MAX_FRAME
    except (ValueError, RecursionError):
        oversized = True
    if oversized:
        data = {"truncated": True}
    # A partial transcript can hold part of a PIN, too short for the patterns, so every digit goes.
    if frame.get("type") == "prompt" and frame.get("last", True) is not True:
        data["voicePrompt"] = re.sub(ATOM, "•", visible(str(data.get("voicePrompt", ""))), flags=re.I)
    return {
        "seq": seq, "offsetMs": round(elapsed_seconds * 1000), "direction": direction,
        "type": redact_text(str(frame.get("type", "")))[:40], "data": redact_value(data),
    }


def revision_diff(before, after):
    return {
        name: {"from": before.get(name), "to": after.get(name)}
        for name in DIFF_FIELDS if before.get(name) != after.get(name)
    }


def _utc(stamp):
    """SQLite's CURRENT_TIMESTAMP is UTC without a zone."""
    return f"{stamp.replace(' ', 'T')}Z" if stamp else stamp


def build_audit(session_id, call, logs, *, version, llm_provider):
    """`call` is None for a session this process has no call for; `logs` is Database.dashboard()."""
    state = call.state if call else None
    revisions, previous = [], None
    for row in logs["revisions"]:
        revisions.append({
            "ticketId": row["ticketId"], "rev": row["rev"], "createdAt": _utc(row["createdAt"]),
            "changes": row["changes"], "diff": revision_diff(previous, row["snapshot"]) if previous else {},
            "snapshot": row["snapshot"],
        })
        previous = row["snapshot"]
    packet = call.handoff if call else None
    frames = list(call.frames) if call else []
    records = {
        "session": {
            "sessionId": session_id,
            "callSid": call.call_sid if call else None,
            "active": bool(call and call.active),
            "hmacVerified": bool(call and call.hmac_verified),
            "verified": bool(state and state.verified),
            "unitId": state.unitId if state else None,
            "driverName": state.driverName if state else None,
            "pinMethod": state.pinMethod if state else None,
            "verifiedAt": state.verifiedAt if state else None,
            "language": state.language if state else None,
        },
        "frames": frames,
        "droppedFrames": call.frame_count - len(frames) if call else 0,
        "toolCalls": [{**row, "createdAt": _utc(row["createdAt"])} for row in logs["toolCalls"]],
        "ticket": logs["activeTicket"],
        "revisions": revisions,
        "smsDispatchCards": [{**row, "createdAt": _utc(row["createdAt"])} for row in logs["smsLog"]],
        "supervisorBriefing": {
            "severity": packet["severity"], "reason": packet["reason"],
            "script": whisper_briefing(packet.get("summary") or packet["reason"]),
            "handoffPacket": packet,
        } if packet else None,
    }
    # The header is fixed text; every recorded value is redacted on its way out.
    return {
        "schema": SCHEMA,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "server": {"version": version, "llmProvider": llm_provider},
        "redaction": REDACTION_RULES,
        **redact_value(records),
    }


def audit_filename(document, session_id):
    """`session_id` has already passed validation; a ticket ID is used only if it is header-safe."""
    ticket_id = (document.get("ticket") or {}).get("ticketId", "")
    safe = re.fullmatch(r"[A-Za-z0-9_-]+", ticket_id)
    return f"yardline-audit-{ticket_id if safe else session_id}.json"
