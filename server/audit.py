"""yardline.audit/v1: the redacted export of one call's wire frames and dispatch records.

Redaction happens here, on the server. Wire frames are redacted as they are recorded, so PIN digits
are never held in the recording, and the finished document is redacted again before it leaves.
"""

import hashlib
import json
import math
import re
from datetime import datetime, timezone

from .acceptance import CODE_ALPHABET
from .db import encode
from .fleet import (
    DIGITS, LICENSE_TAIL, PIN_MENTION, PINS, TEMPERATURE, extract_pin, normalize, whisper_briefing,
)
from .redaction import HIDDEN_TAIL, INVISIBLE, ODD_SPACE, PIN_MASK, mask, mask_credentials, visible
from .twilio_security import valid_session_id

SCHEMA = "yardline.audit/v1"
# Past this many frames the oldest are dropped, and the export says how many.
WIRE_LIMIT = 5000
MAX_TEXT = 8192
# Real frames are a few kilobytes at most.
MAX_FRAME = 16384
MAX_DEPTH = 12
REDACTION_RULES = [
    "DTMF digits, spoken PINs and pin arguments are masked with •",
    "Partial speech masks numeric digits, spoken digits and URLs",
    "Phone numbers keep their last four digits only",
    "Twilio SIDs (including call SIDs), API keys, access tokens and configured secrets are masked",
    "Text after a license, CDL or plate mention is dropped",
]

# Values under these keys are PIN material whatever their type.
PIN_KEYS = {"pin", "digits", "pinbuffer"}
# Caller speech gets no allowance for text that looks like a ticket or PO number.
SPEECH_KEYS = {"voiceprompt"}
# Opaque IDs can hold any run of digits, so only credential patterns apply to them.
ID_KEYS = {"sessionid", "callsid", "parentcallsid"}
# Server counters and durations (any key ending "ms") may equal a PIN by chance.
COUNTER_KEYS = {"seq", "droppedframes", "turnindex", "samples", "revisionvoidredispatchcount", "silencerepromptcount"}
DIFF_FIELDS = (
    "unitId", "corridor", "milepost", "direction", "issueType", "priority", "reeferTempF",
    "vendorName", "etaMin", "poNumber", "secondaryServices",
)

TIMESTAMP = re.compile(r"\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?")
# Ticket and PO numbers issued by the server, which would otherwise read as four-digit PINs.
SERVER_ID = re.compile(r"(?<![A-Za-z0-9])(?:DSP-[0-9]{1,6}|PO-[0-9]{1,6}-[0-9]{1,3})(?![A-Za-z0-9])")
PHONE_SHAPES = (
    r"\+[0-9](?:[ ().-]{0,2}[0-9]){6,14}"
    r"|(?:1[ .-])?\(?[0-9]{3}\)?[ .-]{0,2}[0-9]{3}[ .-]?[0-9]{4}"
    r"|[0-9]{10,15}"
    r"|[0-9]{3}-[0-9]{4}"
)
SPLIT_PHONE = re.compile(rf"(?<![0-9])(?:{PHONE_SHAPES}|\+?[0-9]{{10,}})(?![0-9])")
PHONE = re.compile(rf"(?<![A-Za-z0-9+])(?:{PHONE_SHAPES})(?![A-Za-z0-9])")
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
# A vendor's reply code is a credential for one offer, so the export leaves it out.
REPLY_CODE = re.compile(rf"\b(ACCEPT|DECLINE) [{CODE_ALPHABET}]{{4}}\b")
PARTIAL_URL = re.compile(
    r"\b(?:[a-z][a-z0-9+.-]{0,31}://|www\.)[^\s<>]*"
    r"|(?<![a-z0-9.-])(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}\b[^\s<>]*", re.I,
)
PARTIAL_DIGIT = re.compile(rf"\d|\b(?:{'|'.join(DIGITS)})\b", re.I)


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
    text = mask(LICENSE_TAIL, lambda _: "[redacted]", mask_credentials(ODD_SPACE.sub(" ", text)))
    kept = []

    def keep(match):
        # Digits or letters hiding behind an invisible character make this something other than an ID.
        if KNOWN_PIN.search(match[0]) or HIDDEN_TAIL.match(match.string, match.end()):
            return match[0]
        kept.append(match[0])
        return chr(0xE000 + len(kept) - 1)

    if not speech:
        text = SERVER_ID.sub(keep, text)
    text = mask(PHONE, _mask_phone, text, split=SPLIT_PHONE)
    text = mask(KNOWN_PIN, lambda _: PIN_MASK, text)
    text = mask(SPOKEN_PIN, lambda _: PIN_MASK, text)
    text = mask(FOUR_DIGITS, lambda _: PIN_MASK, text)
    if speech:
        text = mask(PIN_MENTION, rf"\1{PIN_MASK}", text)
    text = INVISIBLE.sub("", mask(DIGIT_GROUP, _mask_group, text))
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


def redact_partial_prompt(text):
    """A PIN or phone number can arrive as a bare digit before STT provides any context."""
    text = mask(PARTIAL_URL, "[redacted URL]", text)
    return PARTIAL_DIGIT.sub("•", mask_credentials(redact_text(text)))


def speaker_event(frame):
    """Only the two subscribed speaker flags have meaning on the relay."""
    name, value = frame.get("name"), frame.get("value")
    if name in ("agentSpeaking", "clientSpeaking") and value in ("on", "off"):
        return name, value
    return None


def wire_record(seq, elapsed_seconds, direction, frame):
    """One ConversationRelay frame as it crossed the socket, redacted."""
    if frame.get("type") == "info":
        # Unknown info payloads can carry arbitrary metadata, including nested speech or credentials.
        event = speaker_event(frame)
        if event:
            data = {"name": event[0], "value": event[1]}
        elif frame.get("event") == "silence_timeout":
            data = {"event": "silence_timeout"}
        else:
            data = {"ignored": True}
    else:
        data = {key: value for key, value in frame.items() if key != "type"}
    try:
        oversized = len(json.dumps(data, ensure_ascii=False)) > MAX_FRAME
    except (ValueError, RecursionError):
        oversized = True
    if oversized:
        data = {"truncated": True}
    if frame.get("type") == "prompt" and frame.get("last", True) is not True and "voicePrompt" in data:
        partial = data["voicePrompt"]
        data["voicePrompt"] = redact_partial_prompt(partial) if isinstance(partial, str) else None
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


def _utc_epoch(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if seconds else None


def build_audit(session_id, call, logs, *, version, llm_provider, telemetry):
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
        "voiceTelemetry": telemetry,
        "toolCalls": [{**row, "createdAt": _utc(row["createdAt"])} for row in logs["toolCalls"]],
        "ticket": logs["activeTicket"],
        "revisions": revisions,
        "smsDispatchCards": [{**row, "createdAt": _utc(row["createdAt"])} for row in logs["smsLog"]],
        # Each revision's offer and what became of it, then every reply, including refused late ones.
        "vendorOffers": [
            {**{key: value for key, value in row.items() if key != "replyCode"},
             "offeredAt": _utc_epoch(row["offeredAt"]), "repliedAt": _utc_epoch(row["repliedAt"])}
            for row in logs["vendorOffers"]
        ],
        "vendorMessages": [
            {**row, "body": REPLY_CODE.sub(rf"\1 {PIN_MASK}", row["body"]), "createdAt": _utc(row["createdAt"])}
            for row in logs["vendorMessages"]
        ],
        "vendorLedger": [
            {"type": row["type"], "createdAt": _utc(row["createdAt"]), **row["data"]}
            for row in logs["protocolEvents"] if row["type"].startswith("vendor_")
        ],
        "supervisorBriefing": {
            "severity": packet["severity"], "reason": packet["reason"],
            "script": whisper_briefing(packet.get("summary") or packet["reason"]),
            "transferStatus": call.handoff_status,
            "handoffPacket": packet,
        } if packet else None,
    }
    # The header is fixed text; every recorded value is redacted on its way out.
    doc = {
        "schema": SCHEMA,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "server": {"version": version, "llmProvider": llm_provider},
        "redaction": REDACTION_RULES,
        **redact_value(records),
    }
    return seal_audit(doc)


def _canonical_audit_bytes(document):
    payload = {k: v for k, v in document.items() if k != "integrity"}
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def seal_audit(document):
    """Attach a canonical SHA-256 tamper-evident integrity digest to a redacted audit export."""
    digest = hashlib.sha256(_canonical_audit_bytes(document)).hexdigest()
    return {**document, "integrity": {"algorithm": "SHA-256", "canonicalSha256": digest}}


def verify_audit_integrity(document):
    """Return True iff the audit document matches its canonical SHA-256 digest."""
    integrity = document.get("integrity")
    if not isinstance(integrity, dict) or integrity.get("algorithm") != "SHA-256":
        return False
    expected = integrity.get("canonicalSha256")
    if not isinstance(expected, str) or len(expected) != 64:
        return False
    return hashlib.sha256(_canonical_audit_bytes(document)).hexdigest() == expected


def audit_filename(document, session_id):
    """`session_id` has already passed validation; a ticket ID is used only if it is header-safe."""
    ticket_id = (document.get("ticket") or {}).get("ticketId", "")
    if re.fullmatch(r"[A-Za-z0-9_-]+", ticket_id):
        return f"yardline-audit-{ticket_id}.json"
    # A session named after a call SID or key must not put it in the download's name.
    return f"yardline-audit-{session_id if mask_credentials(session_id) == session_id else 'session'}.json"
