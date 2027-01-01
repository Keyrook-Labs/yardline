"""Fleet catalog, deterministic dispatch rules, and audited dispatch tools."""

import hmac
import json
import os
import re
import time
import unicodedata
from dataclasses import dataclass, field

from twilio.base.exceptions import TwilioException
from requests import RequestException

from .db import elapsed_ms, encode
from .redaction import INVISIBLE, ODD_SPACE, mask, mask_credentials
from .twilio_security import twilio_client, valid_e164

UNITS = {
    "UNIT-418": {
        "unitId": "UNIT-418", "vehicle": "Volvo VNL 860", "driverName": "Marco Ruiz",
        "cargo": "Cold-Chain Pharmaceuticals (-4°F · SLA Critical)", "reeferTempF": -4, "reeferAlarm": False,
        "slaPriority": "CRITICAL", "slaMinutes": 60, "language": "en-US",
        "corridor": "I-80", "milepost": 142, "direction": "EB",
    },
    "UNIT-205": {
        "unitId": "UNIT-205", "vehicle": "Freightliner Cascadia", "driverName": "Elena Morales",
        "cargo": "Fresh Dairy & Produce (perishable · 34°F setpoint)", "reeferTempF": 38, "reeferAlarm": True,
        "slaPriority": "CRITICAL", "slaMinutes": 45, "language": "es-US",
        "corridor": "I-80", "milepost": 184, "direction": "WB",
    },
}
PINS = {"UNIT-418": "4812", "UNIT-205": "7390"}
# Declared load manifests for the demo fleet (synthetic), read by the shift rollup. The value is what
# spoils if the cold chain breaks; detention is what a stopped truck accrues per hour.
LOAD_MANIFESTS = {
    "UNIT-418": {
        "declaredValueUsd": 240_000, "detentionUsdPerHour": 75,
        "spoilRisk": "A temperature excursion rejects the whole pharma load",
    },
    "UNIT-205": {
        "declaredValueUsd": 68_000, "detentionUsdPerHour": 75,
        "spoilRisk": "Dairy and produce over 40°F is rejected at receiving",
    },
}
# A certification, not a fault type: cargo at or above the limit goes to a vendor that holds it.
REEFER_SPECIALIST = "thermoking"
REEFER_LIMIT_F = 40
VENDORS = {
    "VND-MILLER": {
        "vendorId": "VND-MILLER", "name": "Miller Heavy Wrecker", "shortName": "Miller Wrecker", "milepost": 130,
        "services": ["tire", "tow", "mechanical"], "baseEtaMin": 42, "rating": 4.4,
        "phone": "+1-308-555-0142",
    },
    "VND-PRAIRIE": {
        "vendorId": "VND-PRAIRIE", "name": "Prairie Rapid Tire & Reefer", "shortName": "Prairie Rapid", "milepost": 144,
        "services": ["tire", "reefer", "battery"], "baseEtaMin": 16, "rating": 4.9,
        "phone": "+1-308-555-0198",
    },
    "VND-APEX": {
        "vendorId": "VND-APEX", "name": "Apex Cold-Chain Mobile Tech", "shortName": "Apex Cold-Chain", "milepost": 152,
        "services": ["reefer", "mechanical", "hazmat_escort", REEFER_SPECIALIST], "baseEtaMin": 22, "rating": 4.8,
        "phone": "+1-308-555-0166",
    },
    "VND-SANDHILLS": {
        "vendorId": "VND-SANDHILLS", "name": "Sandhills Road & Tire", "shortName": "Sandhills Road", "milepost": 176,
        "services": ["tire", "reefer", "battery"], "baseEtaMin": 12, "rating": 4.6,
        "phone": "+1-308-555-0121",
    },
    "VND-OVERLAND": {
        "vendorId": "VND-OVERLAND", "name": "Overland Heavy Towing", "shortName": "Overland Towing", "milepost": 189,
        "services": ["tow", "tire", "mechanical"], "baseEtaMin": 20, "rating": 4.3,
        "phone": "+1-308-555-0133",
    },
    "VND-THERMOKING": {
        "vendorId": "VND-THERMOKING", "name": "Platte Valley ThermoKing Mobile", "shortName": "ThermoKing Mobile",
        "milepost": 196, "services": ["reefer", REEFER_SPECIALIST], "baseEtaMin": 14, "rating": 4.9,
        "phone": "+1-308-555-0177",
    },
}
VENDOR_LABELS = {
    "VND-MILLER": "Miller", "VND-PRAIRIE": "Prairie Rapid", "VND-APEX": "Apex",
    "VND-SANDHILLS": "Sandhills", "VND-OVERLAND": "Overland", "VND-THERMOKING": "ThermoKing",
}
# Spoken vendor requests. A ThermoKing request is handled as a certification instead.
VENDOR_NAMES = {
    "miller": "VND-MILLER", "prairie": "VND-PRAIRIE", "apex": "VND-APEX",
    "sandhills": "VND-SANDHILLS", "overland": "VND-OVERLAND",
}
# I-80 dispatch coverage. A milepost is served only by the vendors of its own segment.
SEGMENTS = (
    {"startMp": 120, "endMp": 170, "vendorIds": ("VND-MILLER", "VND-PRAIRIE", "VND-APEX")},
    {"startMp": 171, "endMp": 200, "vendorIds": ("VND-SANDHILLS", "VND-OVERLAND", "VND-THERMOKING")},
)
COVERAGE = (SEGMENTS[0]["startMp"], SEGMENTS[-1]["endMp"])
PIN_MAX_ATTEMPTS = 5
PIN_LOCKOUT_SECONDS = 60


def spoken_unit(unit_id):
    """'UNIT-418' -> '418', so speech reads "Unit 418" instead of "Unit UNIT-418"."""
    return re.sub(r"^UNIT-", "", unit_id or "", flags=re.I)


def segment_for(milepost):
    return next((segment for segment in SEGMENTS if milepost <= segment["endMp"]), SEGMENTS[-1])


def format_temp(temp_f):
    return f"{temp_f:+d}°F"


def cold_chain_breach(temp_f):
    return temp_f is not None and temp_f >= REEFER_LIMIT_F


def eligible_vendors(ranked, *, cold_chain, declined=()):
    """Who may be booked, best first, out of find_nearest_vendors(milepost, issue) rows.

    A cold-chain dispatch never fails open: a certified reefer technician or nobody, even when an
    uncertified vendor would cover every fault. Faults the technician cannot fix go to a second unit.
    """
    rows = [vendor for vendor in ranked if vendor["vendorId"] not in declined]
    if cold_chain:
        return [vendor for vendor in rows if REEFER_SPECIALIST in vendor["services"]]
    return [vendor for vendor in rows if vendor["fullMatch"]]


def uncovered_services(issue_type, vendor_id):
    """The faults the booked vendor cannot fix."""
    return sorted(set(issue_type.split("_and_")) - set(VENDORS[vendor_id]["services"]))


def merge_issues(*issues):
    parts = {part for issue in issues if issue for part in issue.split("_and_")}
    return "_and_".join(sorted(parts)) or None


def normalize(text):
    return "".join(
        char for char in unicodedata.normalize("NFKD", text.lower())
        if not unicodedata.combining(char)
    )


SPOKEN_DIGITS = (
    "zero oh cero", "one uno", "two dos", "three tres", "four cuatro", "five cinco",
    "six seis", "seven siete", "eight ocho", "nine nueve",
)
DIGITS = {word: str(digit) for digit, names in enumerate(SPOKEN_DIGITS) for word in names.split()}
DIGIT_PHRASE = re.compile(r"\b(" + "|".join(DIGITS) + r")\b")

LICENSE_FIELD = re.compile(r"\b(?:CDL|licen[cs]e|licencia|permiso de conducir|plates?|placas?|matr[ií]cula)\b", re.I)
LICENSE_TAIL = re.compile(f"(?:{LICENSE_FIELD.pattern}).*", re.I | re.S)
# Numbers are bounded by digits only, so a word welded onto one cannot excuse it.
NUMBER_RULES = (
    (re.compile(r"(?<!\d)\+?\d(?:[ ().-]*\+?\d){6,}(?!\d)"), "[redacted]"),
    (re.compile(r"(?<!DSP-)(?<!\d)\d{4}(?!\d)"), "[redacted]"),
    (re.compile(r"(?<!\d)(?:\d[ -]+){3}\d(?!\d)"), "[redacted]"),
)
_WORD = "(?:" + "|".join(DIGITS) + ")"
# Whatever follows "my PIN is" is PIN material, even a partial entry. Group 1 is the lead-in.
PIN_MENTION = re.compile(
    r"(?<![A-Za-z])((?:pin|clave|c[oó]digo)(?:\s+(?:number|n[uú]mero))?(?:\s+(?:is|es))?[\s:#=,-]*)"
    rf"(?:\d|{_WORD}\b)(?:[ .-]*(?:\d|{_WORD}\b)|,\s*(?:\d(?!\d)|{_WORD}\b))*", re.I,
)
# What a caller says, on top of the number rules: four spoken digits, and a named PIN.
SPEECH_RULES = (
    (re.compile(rf"\b(?:{_WORD}[ ,.-]+){{3}}{_WORD}\b", re.I), "[redacted]"),
    (PIN_MENTION, r"\1[redacted]"),
)


def _scrub(text, rules):
    """Masks SIDs, keys and `rules` across invisible characters, then drops those characters."""
    text = mask_credentials(ODD_SPACE.sub(" ", text))
    # License/CDL fields are never forwarded, even when their formatting is ambiguous.
    text = mask(LICENSE_TAIL, "", text)
    for pattern, replace in rules:
        text = mask(pattern, replace, text)
    return INVISIBLE.sub("", text)


def redact(text):
    return _scrub(text, NUMBER_RULES)


def whisper_briefing(summary):
    """The exact words /twiml/handoff speaks to the supervisor."""
    if not isinstance(summary, str):
        summary = "A supervisor was requested."
    return "Yardline handoff briefing. " + redact(summary[:1000])


def protect_transcript(text):
    """A separate store policy keeps recognized spoken PIN phrases out of logs."""
    cleaned = _scrub(text, NUMBER_RULES + SPEECH_RULES)
    # The recognizer also accepts grouped and mixed speech ("48 one two"). Check what
    # survived masking, exempting dispatch references unless they contain a fleet PIN.
    speech = re.sub(r"\bDSP-(\d{4})\b", lambda m: m[1] if m[1] in PINS.values() else " ", cleaned)
    if extract_pin(TEMPERATURE.sub(" ", normalize(speech)), None):
        return "[redacted]"
    return cleaned


def verify_driver(pin, unit_hint=None):
    start = time.perf_counter()
    result = {"verified": False, "driverName": None, "unitId": None, "piiRedacted": True}
    if isinstance(pin, str) and re.fullmatch(r"[0-9]{4}", pin):
        for unit_id, expected in PINS.items():
            if hmac.compare_digest(pin, expected) and (not unit_hint or unit_hint == unit_id):
                result.update(verified=True, unitId=unit_id, driverName=UNITS[unit_id]["driverName"])
    return {**result, "latencyMs": elapsed_ms(start)}


def lookup_unit_telemetry(unit_id):
    start = time.perf_counter()
    result = UNITS.get(unit_id)
    if result is None:
        return {"error": "unknown_unit", "latencyMs": elapsed_ms(start)}
    alert = None
    if result["reeferAlarm"]:
        alert = (f"Reefer compressor alarm at {format_temp(result['reeferTempF'])}. Perishable cargo, "
                 f"{result['slaMinutes']}-minute cold-chain SLA.")
    elif result["slaPriority"] == "CRITICAL":
        alert = "Cold-chain SLA critical — prioritize temperature protection."
    return {**result, "slaAlert": alert, "latencyMs": elapsed_ms(start)}


def find_nearest_vendors(milepost, issue_type=None):
    start = time.perf_counter()
    capabilities = set(issue_type.split("_and_")) if issue_type else set()
    rows = []
    for vendor in (VENDORS[vendor_id] for vendor_id in segment_for(milepost)["vendorIds"]):
        distance = abs(vendor["milepost"] - milepost)
        matches = capabilities.intersection(vendor["services"])
        if capabilities and not matches:
            continue
        rows.append({
            **vendor, "distanceMiles": distance, "liveEtaMin": vendor["baseEtaMin"] + round(distance * 1.4),
            "matchedServices": sorted(matches), "fullMatch": capabilities == matches,
        })
    rows.sort(key=lambda vendor: (not vendor["fullMatch"], -len(vendor["matchedServices"]),
                                  vendor["liveEtaMin"], -vendor["rating"], vendor["vendorId"]))
    return {"vendors": rows, "latencyMs": elapsed_ms(start)}


def fleet_shifts():
    """The demo shift roster, each with the vendors covering its unit. PINs are never included."""
    return [
        {**unit, "vendors": find_nearest_vendors(unit["milepost"])["vendors"]} for unit in UNITS.values()
    ]


def create_or_update_dispatch(db, caller_hash, unit_id, milepost, direction, issue_type, vendor_id, priority,
                              *, reefer_temp=None, reefer_alarm=False):
    start = time.perf_counter()
    vendor = VENDORS[vendor_id]
    fields = {
        "unitId": unit_id, "corridor": UNITS[unit_id]["corridor"], "milepost": milepost,
        "direction": direction, "issueType": issue_type, "vendorId": vendor_id,
        "vendorName": vendor["name"], "priority": priority,
        "etaMin": vendor["baseEtaMin"] + round(abs(vendor["milepost"] - milepost) * 1.4),
        # Faults this vendor cannot fix. A second unit is needed for them; none is booked here.
        "secondaryServices": uncovered_services(issue_type, vendor_id),
    }
    changes = []
    with db.connection(write=True) as conn:
        conn.execute("INSERT OR IGNORE INTO callers(caller_hash) VALUES (?)", (caller_hash,))
        row = conn.execute("SELECT data_json FROM tickets WHERE caller_hash=?", (caller_hash,)).fetchone()
        previous = json.loads(row[0]) if row else None
        same_unit = bool(previous) and previous["unitId"] == unit_id
        if reefer_temp is None and same_unit:
            reefer_temp = previous.get("reeferTempF")
        if previous:
            ticket_id, rev = previous["ticketId"], previous["rev"]
            for key in ("unitId", "corridor", "milepost", "direction", "issueType", "vendorId", "priority"):
                if fields[key] == previous[key]:
                    continue
                if key == "vendorId":
                    changes.append(f"vendor: {VENDOR_LABELS[previous[key]]} -> {VENDOR_LABELS[vendor_id]}")
                else:
                    changes.append(f"{key}: {previous[key]} -> {fields[key]}")
            flagged = previous.get("secondaryServices", [])
            if flagged != fields["secondaryServices"]:
                changes.append(f"secondUnit: {' + '.join(flagged) or 'none'} -> "
                               f"{' + '.join(fields['secondaryServices']) or 'none'}")
            before = previous.get("reeferTempF")
            if reefer_temp is not None and reefer_temp != before:
                arrow = "" if before is None else f"{format_temp(before)} -> "
                changes.append(f"reeferTemp: {arrow}{format_temp(reefer_temp)}")
            if not changes:
                return {**previous, "changes": [], "changed": False, "latencyMs": elapsed_ms(start)}
            rev += 1
        else:
            conn.execute("INSERT OR IGNORE INTO settings VALUES ('ticket_sequence', '8420')")
            conn.execute("UPDATE settings SET value=CAST(value AS INTEGER) + 1 WHERE name='ticket_sequence'")
            sequence = conn.execute("SELECT value FROM settings WHERE name='ticket_sequence'").fetchone()[0]
            ticket_id, rev = f"DSP-{sequence}", 1
        # The SLA clock runs from the first booking. Each new vendor gets the next purchase order.
        now = int(time.time())
        order = previous.get("poNumber") if previous else None
        if not order or previous["vendorId"] != vendor_id:
            sequence_number = int(order.rsplit("-", 1)[1]) + 1 if order else 1
            order = f"PO-{ticket_id.removeprefix('DSP-')}-{sequence_number}"
        ticket = {
            "ticketId": ticket_id, "rev": rev, **fields, "poNumber": order,
            "slaMinutes": UNITS[unit_id]["slaMinutes"],
            "openedAt": (same_unit and previous.get("openedAt")) or now, "dispatchedAt": now,
            # A booking is an offer until this vendor accepts this revision.
            "vendorStatus": "awaiting_acceptance", "quotedEtaMin": fields["etaMin"],
            "declinedVendorIds": previous.get("declinedVendorIds", []) if same_unit else [],
        }
        if reefer_temp is not None:
            ticket["reeferTempF"] = reefer_temp
        if reefer_alarm:
            ticket["reeferAlarm"] = True
        conn.execute(
            "INSERT INTO tickets(caller_hash, ticket_id, rev, data_json) VALUES (?, ?, ?, ?)"
            " ON CONFLICT(caller_hash) DO UPDATE SET rev=excluded.rev, data_json=excluded.data_json,"
            " updated_at=CURRENT_TIMESTAMP", (caller_hash, ticket_id, rev, encode(ticket)),
        )
        conn.execute(
            "INSERT INTO ticket_revisions(caller_hash, ticket_id, rev, changes_json, snapshot_json)"
            " VALUES (?, ?, ?, ?, ?)", (caller_hash, ticket_id, rev, encode(changes), encode(ticket)),
        )
    return {**ticket, "changes": changes, "changed": True, "latencyMs": elapsed_ms(start)}


# Texts live in two tables: the driver's dispatch card per revision, and everything that follows it.
SMS_TABLES = {"card": "sms_log", "notice": "sms_notices"}


def sms_card_body(ticket):
    fault = ticket["issueType"].replace("_", " ")
    if ticket.get("reeferTempF") is not None:
        # "F" without a degree sign keeps the message in the GSM-7 character set.
        fault += f" (cargo {ticket['reeferTempF']:+d}F)"
    second = ""
    if ticket.get("secondaryServices"):
        second = f" | 2nd unit still needed: {' '.join(ticket['secondaryServices'])}"
    return (
        f"YARDLINE {ticket['ticketId']} Rev {ticket['rev']} | {ticket['unitId']} | "
        f"{ticket['corridor']} MP {ticket['milepost']} {ticket['direction']} | "
        f"{fault} | {ticket['vendorName']} | "
        f"ETA {ticket['etaMin']} min | {ticket['priority']} | Awaiting vendor accept{second}"
    )


def _queued_status(to_number):
    client, _ = twilio_client()
    return "sending" if client and valid_e164(to_number) else "simulated_sms"


def queue_sms_card(db, caller_hash, ticket, to_number=None):
    """Records the revision's dispatch card without waiting on Twilio. A revision gets one card."""
    start = time.perf_counter()
    body = sms_card_body(ticket)
    status = _queued_status(to_number)
    with db.connection(write=True) as conn:
        inserted = conn.execute(
            "INSERT OR IGNORE INTO sms_log(caller_hash, ticket_id, rev, body, status) VALUES (?, ?, ?, ?, ?)",
            (caller_hash, ticket["ticketId"], ticket["rev"], body, status),
        )
        if not inserted.rowcount:
            existing = conn.execute(
                "SELECT body, status FROM sms_log WHERE ticket_id=? AND rev=?", (ticket["ticketId"], ticket["rev"]),
            ).fetchone()
            return {"table": "card", "rowId": None, "body": existing["body"], "status": existing["status"],
                    "latencyMs": elapsed_ms(start)}
    return {"table": "card", "rowId": inserted.lastrowid, "body": body, "status": status,
            "latencyMs": elapsed_ms(start)}


def queue_sms_notice(db, caller_hash, ticket_id, rev, audience, kind, body, to_number=None):
    """A follow-up text, recorded once per revision, audience and kind. Returns None for a repeat."""
    start = time.perf_counter()
    status = _queued_status(to_number)
    with db.connection(write=True) as conn:
        inserted = conn.execute(
            "INSERT OR IGNORE INTO sms_notices(caller_hash, ticket_id, rev, audience, kind, body, status)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)", (caller_hash, ticket_id, rev, audience, kind, body, status),
        )
    if not inserted.rowcount:
        return None
    return {"table": "notice", "rowId": inserted.lastrowid, "body": body, "status": status,
            "latencyMs": elapsed_ms(start)}


def record_sms_status(db, table, row_id, status):
    """Delivery reports can arrive out of order, so a final state is never overwritten."""
    with db.connection(write=True) as conn:
        conn.execute(
            f"UPDATE {SMS_TABLES[table]} SET status=? WHERE id=? AND status NOT IN ('delivered', 'sms_failed')",
            (status, row_id),
        )


def deliver_sms(db, card, to_number):
    """Blocking. Sends a queued text and records whether Twilio took it."""
    if card["status"] != "sending" or card["rowId"] is None:
        return card
    start = time.perf_counter()
    client, sender = twilio_client()
    message = {"to": to_number, "from_": sender, "body": card["body"]}
    base = os.getenv("PUBLIC_BASE_URL", "").strip().rstrip("/")
    if base:
        # Twilio reports delivery here. Without a public URL a text can only be known as "sent".
        message["status_callback"] = f"{base}/twilio/sms-status?kind={card['table']}&id={card['rowId']}"
    try:
        client.messages.create(**message)
        status = "sent"
    except (TwilioException, RequestException):
        status = "sms_failed"
    record_sms_status(db, card["table"], card["rowId"], status)
    return {**card, "status": status, "latencyMs": elapsed_ms(start)}


def send_sms_dispatch_card(db, caller_hash, ticket, to_number=None):
    """Queues and delivers in one blocking call."""
    card = deliver_sms(db, queue_sms_card(db, caller_hash, ticket, to_number), to_number)
    return {"body": card["body"], "status": card["status"], "latencyMs": card["latencyMs"]}


@dataclass
class DispatchState:
    verified: bool = False
    piiRedacted: bool = True
    driverName: str | None = None
    unitId: str | None = None
    corridor: str = "I-80"
    milepost: int = 142
    direction: str = "EB"
    issueType: str | None = None
    language: str = "en-US"
    interrupted: bool = False
    locationReported: bool = False
    toolCount: int = 0
    pinAttemptsRemaining: int = PIN_MAX_ATTEMPTS
    pinLockedUntil: float | None = None
    pinMethod: str | None = None
    verifiedAt: int | None = None
    reeferTempF: int | None = None
    reeferTech: bool = False
    # From telematics, or the driver saying the reefer alarm is on.
    reeferAlarm: bool = False


def escalate_warm_handoff(ticket, state, reason, severity):
    start = time.perf_counter()
    ticket = ticket or {}
    packet = {
        "ticketId": ticket.get("ticketId"), "rev": ticket.get("rev"), "unitId": state.unitId,
        "driverName": state.driverName, "corridor": state.corridor, "milepost": state.milepost,
        "direction": state.direction, "issueType": state.issueType, "vendorName": ticket.get("vendorName"),
        "etaMin": ticket.get("etaMin"), "severity": severity, "reason": reason,
        "reeferTempF": state.reeferTempF, "toolCount": state.toolCount + 1,
    }
    location = (
        f"{state.corridor} milepost {state.milepost} {state.direction}"
        if ticket or state.verified or state.locationReported else "location unconfirmed"
    )
    unit = f"Unit {spoken_unit(state.unitId)}, driver {state.driverName}" if state.verified else "Unverified unit"
    issue = f" Issue: {state.issueType.replace('_', ' ')}." if state.issueType else ""
    reefer = ""
    if state.reeferTempF is not None:
        limit = f" (cold-chain limit {REEFER_LIMIT_F}°F)" if cold_chain_breach(state.reeferTempF) else ""
        reefer = f" Reefer at {format_temp(state.reeferTempF)}{limit}."
    assignment = (
        f" {ticket['ticketId']} revision {ticket['rev']}, {ticket['vendorName']}, "
        f"ETA {ticket['etaMin']} minutes at milepost {ticket['milepost']}."
        if ticket else ""
    )
    packet["summary"] = f"{severity}: {reason}. {unit}, {location}.{issue}{reefer}{assignment}"
    return {"handoffPacket": packet, "latencyMs": elapsed_ms(start)}


SPANISH = r"\b(hola|llanta|milla|espanol|ayuda|emergencia|refrigerador|grua|cambiar|fuga|fuego|temperatura|grados|necesito|carga|alarma)\b"
ISSUES = {
    "reefer": r"\b(reefer|compressor|refrigerador|refrigeracion|refrigeration)\b",
    "tire": r"\b(tires?|tyres?|flat|blowout|llantas?|neumatico)\b",
    "tow": r"\b(tow|towing|wrecker|grua)\b",
    "mechanical": r"\b(mechanical|engine|motor|mecanico)\b",
    "battery": r"\b(battery|bateria)\b",
}
EMERGENCIES = {
    "Hazmat incident": r"\b(hazmat|hazardous materials)\b",
    "Reported leak": r"\b(leak|leaking|fuga)\b",
    "Reported fire or smoke": r"\b(fire|smoke|fuego|humo)\b",
    "Reported injury": r"\b(injur(?:y|ed|ies)|herid[oa]s?)\b",
    "Reported emergency": r"\b(emergency|emergencia)\b",
}
# A reefer reading needs its unit: "+42°F", "42 degrees", "menos 4 grados".
TEMPERATURE = re.compile(
    r"(?<![\w.])(?:(menos|minus|negative)\s+)?([+-]?[0-9]{1,3})\s*(?:°(?:\s*f\b)?|degrees?\b|grados?\b|fahrenheit\b)"
)
REEFER_TECH = r"\b(thermo[ -]?king|termo[ -]?king|reefer tech(?:nician)?|tecnico de refrigeracion)\b"


def extract_pin(text, dtmf):
    if dtmf is not None:
        return dtmf
    # Apply the same disclosure boundary as the transcript, including invisible separators.
    text = mask(LICENSE_TAIL, "", normalize(text))
    words = "|".join(DIGITS)
    spoken = re.search(rf"\b(?:(?:{words})[ ,.-]+){{3}}(?:{words})\b", text)
    if spoken:
        return "".join(DIGITS[match[0]] for match in DIGIT_PHRASE.finditer(spoken[0]))
    compact = DIGIT_PHRASE.sub(lambda match: DIGITS[match[0]], text)
    groups = re.finditer(r"(?<!\w)[0-9]+(?:[ .-]+[0-9]+)*(?!\w)", compact)
    for group in groups:
        pin = re.sub(r"\D", "", group[0])
        if len(pin) == 4:
            return pin
    return None



@dataclass
class TurnPlan:
    language: str
    pin: str | None = field(default=None, repr=False)
    unit_hint: str | None = None
    milepost: int | None = None
    direction: str | None = None
    issue: str | None = None
    additive_issue: bool = False
    vendor_id: str | None = None
    faster: bool = False
    switch_vendor: bool = False
    amendment: bool = False
    handoff_reason: str | None = None
    severity: str | None = None
    reefer_temp: int | None = None
    reefer_tech: bool = False
    reefer_alarm: bool = False


def plan_turn(text, state, *, dtmf=None):
    normalized = normalize(text)
    language = state.language
    if re.search(r"\benglish\b", normalized):
        language = "en-US"
    elif re.search(SPANISH, normalized):
        language = "es-US"
    unit_match = re.search(r"\b(?:unit|unidad)[ -]*(418|205)\b", normalized)
    readings = [(-1 if word else 1) * int(value) for word, value in TEMPERATURE.findall(normalized)]
    # Readings are removed first, so "150 degrees" is never taken for milepost 150.
    location_text = TEMPERATURE.sub(" ", normalize(redact(text)))
    locations = list(re.finditer(r"\b(?:mile\s*(?:post|marker)?|milla|mp)\s*[-#:]?\s*([0-9]{1,3})\b", location_text))
    if not locations:
        locations = list(re.finditer(r"\b(1[2-9][0-9]|200)\b", location_text))
    milepost = int(locations[-1][1]) if locations else None
    directions = list(re.finditer(r"\b(east\s*bound|eb|este|west\s*bound|wb|oeste)\b", normalized))
    direction = None
    if directions:
        direction = "EB" if directions[-1][0] in {"eastbound", "east bound", "eb", "este"} else "WB"
    found = {issue for issue, pattern in ISSUES.items() if re.search(pattern, normalized)}
    add_issue = re.search(r"\b(too|also|as well|tambien|ademas)\b|\b(?:and|y)\s+(?:the\s+|el\s+|la\s+)?(?:reefer|llanta|tire|refrigerador)\b", normalized)
    vendor_matches = list(re.finditer(r"\b(" + "|".join(VENDOR_NAMES) + r")\b", normalized))
    vendor_id = VENDOR_NAMES[vendor_matches[-1][0]] if vendor_matches else None
    if vendor_matches:
        # A vendor's name can itself contain a capability, such as "Prairie Rapid Tire & Reefer".
        name = normalize(VENDORS[vendor_id]["name"])
        outside_name = normalized.replace(name, "")
        if outside_name != normalized:
            found = {item for item, pattern in ISSUES.items() if re.search(pattern, outside_name)}
    issue = "_and_".join(sorted(found)) or None
    severity, reason = None, None
    # Name every hazard heard, e.g. "Hazmat incident; Reported fire or smoke".
    hazards = [label for label, pattern in EMERGENCIES.items() if re.search(pattern, normalized)]
    if hazards:
        severity, reason = "EMERGENCY", "; ".join(hazards)
    if not reason and re.search(r"\b(supervisor|human|dispatcher|escalate|operador|persona)\b", normalized):
        severity, reason = "URGENT", "Requested a human dispatcher"
    return TurnPlan(
        # Readings are dropped before the PIN search, so "38 42 grados" is never a PIN attempt.
        language=language, pin=extract_pin(TEMPERATURE.sub(" ", normalized), dtmf), unit_hint=f"UNIT-{unit_match[1]}" if unit_match else None,
        milepost=milepost, direction=direction, issue=issue, additive_issue=bool(add_issue), vendor_id=vendor_id,
        faster=bool(re.search(r"\b(faster|fastest|quicker|rapido|rapida)\b", normalized)),
        switch_vendor=bool(re.search(r"\b(switch vendor|change vendor|another vendor|cambiar de proveedor)\b", normalized)),
        amendment=bool(re.search(r"\b(scratch that|actually|wait|change|switch vendor|cambiar|en realidad)\b", normalized)),
        handoff_reason=reason, severity=severity,
        reefer_temp=readings[-1] if readings and -60 <= readings[-1] <= 150 else None,
        reefer_tech=bool(re.search(REEFER_TECH, normalized)),
        reefer_alarm="reefer" in found and bool(re.search(r"\b(alarm|alarma)\b", normalized)),
    )
