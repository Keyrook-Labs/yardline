"""Fleet catalog, deterministic dispatch rules, and audited dispatch tools."""

import hmac
import json
import re
import time
import unicodedata
from dataclasses import dataclass, field

from twilio.base.exceptions import TwilioException
from requests import RequestException

from .db import elapsed_ms, encode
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


def merge_issues(*issues):
    parts = {part for issue in issues if issue for part in issue.split("_and_")}
    return "_and_".join(sorted(parts)) or None


def normalize(text):
    return "".join(
        char for char in unicodedata.normalize("NFKD", text.lower())
        if not unicodedata.combining(char)
    )


LICENSE_FIELD = re.compile(r"\b(?:CDL|licen[cs]e|licencia|permiso de conducir)\b", re.I)


def redact(text):
    # License/CDL fields are never forwarded, even when their formatting is ambiguous.
    text = LICENSE_FIELD.split(text, maxsplit=1)[0]
    text = re.sub(r"(?<!\w)(?:\+?\d[ ().-]*){7,}\d?(?!\w)", "[redacted]", text)
    text = re.sub(r"(?<!DSP-)(?<!\d)\d{4}(?!\d)", "[redacted]", text)
    return re.sub(r"(?<!\d)(?:\d[ -]+){3}\d(?!\d)", "[redacted]", text)


def whisper_briefing(summary):
    """The exact words /twiml/handoff speaks to the supervisor."""
    if not isinstance(summary, str):
        summary = "A supervisor was requested."
    return "Yardline handoff briefing. " + redact(summary[:1000])


def protect_transcript(text):
    """A separate store policy keeps recognized spoken PIN phrases out of logs."""
    text = redact(text)
    return re.sub(
        r"\b(?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|"
        r"cinco|seis|siete|ocho|nueve)[ ,.-]+){3}(?:zero|oh|one|two|three|four|five|six|seven|eight|"
        r"nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b",
        "[redacted]", text, flags=re.I,
    )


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
                              *, reefer_temp=None):
    start = time.perf_counter()
    vendor = VENDORS[vendor_id]
    fields = {
        "unitId": unit_id, "corridor": UNITS[unit_id]["corridor"], "milepost": milepost,
        "direction": direction, "issueType": issue_type, "vendorId": vendor_id,
        "vendorName": vendor["name"], "priority": priority,
        "etaMin": vendor["baseEtaMin"] + round(abs(vendor["milepost"] - milepost) * 1.4),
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
        }
        if reefer_temp is not None:
            ticket["reeferTempF"] = reefer_temp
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


def send_sms_dispatch_card(db, caller_hash, ticket, to_number=None):
    start = time.perf_counter()
    fault = ticket["issueType"].replace("_", " ")
    if ticket.get("reeferTempF") is not None:
        # "F" without a degree sign keeps the message in the GSM-7 character set.
        fault += f" (cargo {ticket['reeferTempF']:+d}F)"
    body = (
        f"YARDLINE {ticket['ticketId']} Rev {ticket['rev']} | {ticket['unitId']} | "
        f"{ticket['corridor']} MP {ticket['milepost']} {ticket['direction']} | "
        f"{fault} | {ticket['vendorName']} | "
        f"ETA {ticket['etaMin']} min | {ticket['priority']}"
    )
    client, sender = twilio_client()
    live = bool(client and valid_e164(to_number))
    status = "sending" if live else "simulated_sms"
    with db.connection(write=True) as conn:
        inserted = conn.execute(
            "INSERT OR IGNORE INTO sms_log(caller_hash, ticket_id, rev, body, status) VALUES (?, ?, ?, ?, ?)",
            (caller_hash, ticket["ticketId"], ticket["rev"], body, status),
        )
        if not inserted.rowcount:
            existing = conn.execute(
                "SELECT body, status FROM sms_log WHERE ticket_id=? AND rev=?", (ticket["ticketId"], ticket["rev"]),
            ).fetchone()
            return {"body": existing["body"], "status": existing["status"], "latencyMs": elapsed_ms(start)}
        row_id = inserted.lastrowid
    if live:
        try:
            client.messages.create(to=to_number, from_=sender, body=body)
            status = "sent"
        except (TwilioException, RequestException):
            status = "sms_failed"
        with db.connection(write=True) as conn:
            conn.execute(
                "UPDATE sms_log SET status=? WHERE id=? AND ticket_id=? AND rev=?",
                (status, row_id, ticket["ticketId"], ticket["rev"]),
            )
    return {"body": body, "status": status, "latencyMs": elapsed_ms(start)}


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
SPOKEN_DIGITS = (
    "zero oh cero", "one uno", "two dos", "three tres", "four cuatro", "five cinco",
    "six seis", "seven siete", "eight ocho", "nine nueve",
)
DIGITS = {word: str(digit) for digit, names in enumerate(SPOKEN_DIGITS) for word in names.split()}
DIGIT_PHRASE = re.compile(r"\b(" + "|".join(DIGITS) + r")\b")


# A reefer reading needs its unit: "+42°F", "42 degrees", "menos 4 grados".
TEMPERATURE = re.compile(
    r"(?<![\w.])(?:(menos|minus|negative)\s+)?([+-]?[0-9]{1,3})\s*(?:°(?:\s*f\b)?|degrees?\b|grados?\b|fahrenheit\b)"
)
REEFER_TECH = r"\b(thermo[ -]?king|termo[ -]?king|reefer tech(?:nician)?|tecnico de refrigeracion)\b"


def extract_pin(text, dtmf):
    if dtmf is not None:
        return dtmf
    # A number inside a license disclosure must not become an authentication attempt.
    text = normalize(LICENSE_FIELD.split(text, maxsplit=1)[0])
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
    )
