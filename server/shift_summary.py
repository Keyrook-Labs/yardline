"""yardline.shift/v1: one shift's dispatches rolled up for a fleet operations handoff.

Every figure is plain arithmetic over recorded tickets, tool calls and protocol events, the declared
demo load manifests, and the baseline assumptions below. No model writes or estimates any of it.
"""

import math
from datetime import datetime, timedelta, timezone

from .audit import redact_text
from .fleet import LOAD_MANIFESTS, REEFER_LIMIT_F, REEFER_SPECIALIST, UNITS, VENDORS, cold_chain_breach

SCHEMA = "yardline.shift/v1"
SHIFT_HOURS = 12
# The phone-tag process Yardline is compared with. These are model assumptions, not measurements.
MANUAL_DISPATCH_MIN = 15
INTERPRETER_HOLD_MIN = 5
ASSUMPTIONS = (
    f"Shift window: tickets touched in the last {SHIFT_HOURS} hours, one incident per unit (its latest ticket).",
    "Dispatch resolved: a vendor is booked on the ticket. Each unit lists whether that vendor has accepted. "
    "Completion of the roadside repair is not tracked.",
    f"SLA minutes saved: a {MANUAL_DISPATCH_MIN}-minute manual booking, plus {INTERPRETER_HOLD_MIN} minutes of "
    "interpreter hold on calls that needed Spanish, minus the measured time from answer to booking (rounded up).",
    "Load value protected: the declared manifest value of a spoil-risk load whose vendor is due inside the SLA, "
    f"with a certified reefer technician if cargo is at {REEFER_LIMIT_F}°F or more.",
    "Detention avoided: the minutes saved, at the manifest's hourly detention rate.",
    "Fleet, vendors and manifest values are synthetic demo data.",
)


def shift_start(now):
    """The window's first instant, written the way SQLite's CURRENT_TIMESTAMP writes UTC."""
    return (now - timedelta(hours=SHIFT_HOURS)).astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _epoch(stamp):
    return int(datetime.fromisoformat(stamp).replace(tzinfo=timezone.utc).timestamp())


def _language_switches(events):
    """Switches made mid-call: after the caller had already said or keyed something on that call."""
    heard, switches = set(), 0
    for event in events:
        if event["type"] in ("prompt", "dtmf"):
            heard.add(event["callSid"])
        elif event["type"] == "language" and event["callSid"] in heard:
            switches += 1
    return switches


def _dispatch(row):
    """The booked side of one incident."""
    ticket = row["ticket"]
    unit_id = ticket["unitId"]
    manifest = LOAD_MANIFESTS[unit_id]
    history = [item for item in row["snapshots"] if item["unitId"] == unit_id]
    mileposts = []
    for item in history:
        if not mileposts or mileposts[-1] != item["milepost"]:
            mileposts.append(item["milepost"])

    opened = ticket["openedAt"]
    answered = max(
        (stamp for stamp in (_epoch(e["createdAt"]) for e in row["events"] if e["type"] == "setup") if stamp <= opened),
        default=None,
    )
    booked_in = None if answered is None else opened - answered
    languages = [lang for index, lang in enumerate(row["languages"]) if not index or lang != row["languages"][index - 1]]
    baseline = MANUAL_DISPATCH_MIN + (INTERPRETER_HOLD_MIN if "es-US" in languages else 0)
    # Without a measured booking time there is nothing to claim.
    saved = 0 if booked_in is None else max(0, baseline - max(1, math.ceil(booked_in / 60)))

    # Same arithmetic as the console's SLA clock: promised arrival against the deadline. A vendor's ETA
    # runs from the moment of acceptance.
    promised = ticket.get("acceptedAt") or ticket["dispatchedAt"]
    margin = (opened + ticket["slaMinutes"] * 60 - promised - ticket["etaMin"] * 60) // 60
    over_limit = cold_chain_breach(ticket.get("reeferTempF"))
    certified = REEFER_SPECIALIST in VENDORS[ticket["vendorId"]]["services"]
    covered = margin >= 0 and (certified or not over_limit)
    spoilage = over_limit or "reefer" in ticket["issueType"].split("_and_") or UNITS[unit_id]["reeferAlarm"]
    exposed = manifest["declaredValueUsd"] if spoilage else 0
    return {
        "ticketId": ticket["ticketId"], "rev": ticket["rev"], "poNumber": ticket.get("poNumber"),
        "corridor": ticket["corridor"], "mileposts": mileposts or [ticket["milepost"]],
        "direction": ticket["direction"], "fault": ticket["issueType"], "reeferTempF": ticket.get("reeferTempF"),
        "vendorName": ticket["vendorName"], "certifiedTech": certified,
        "vendorStatus": ticket.get("vendorStatus"), "secondaryServices": ticket.get("secondaryServices", []),
        "etaMin": ticket["etaMin"], "slaMinutes": ticket["slaMinutes"], "slaMarginMin": margin,
        "bookedInSec": booked_in, "baselineMin": baseline, "minutesSaved": saved,
        "languages": languages, "languageSwitches": _language_switches(row["events"]),
        "risk": "spoilage" if spoilage else "detention",
        "valueProtectedUsd": exposed if covered else 0, "valueAtRiskUsd": 0 if covered else exposed,
        "detentionAvoidedUsd": round(saved * manifest["detentionUsdPerHour"] / 60),
        "covered": covered,
    }


def _incident(unit_id, row, calls, packet, superseded):
    unit, manifest = UNITS[unit_id], LOAD_MANIFESTS[unit_id]
    caller = row["callerHash"] if row else None
    own = [call for call in calls if call.caller_hash == caller]
    live = any(
        call.active and (call.caller_hash == caller or call.state.verified and call.state.unitId == unit_id)
        for call in calls
    )
    dispatch = _dispatch(row) if row else None
    if dispatch:
        status = "within_sla" if dispatch.pop("covered") else "at_risk"
    else:
        status = "escalated" if packet else "on_call" if live else "no_dispatch"
    return {
        "unitId": unit_id, "driverName": unit["driverName"], "vehicle": unit["vehicle"], "cargo": unit["cargo"],
        "loadValueUsd": manifest["declaredValueUsd"], "spoilRisk": manifest["spoilRisk"],
        "detentionUsdPerHour": manifest["detentionUsdPerHour"],
        "status": status, "live": live,
        # Masked when the call was set up; the number itself is gone once the call ends.
        "caller": next((call.caller for call in own if call.caller), None),
        "simulated": any(call.simulated for call in own),
        "escalation": {"severity": packet["severity"], "reason": packet["reason"]} if packet else None,
        "supersededTickets": superseded,
        "dispatch": dispatch,
    }


def _redact(value):
    """The audit export's text rules on every string. Numbers here are the server's own arithmetic."""
    if isinstance(value, dict):
        return {key: _redact(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_redact(item) for item in value]
    return redact_text(value) if isinstance(value, str) else value


def build_shift_summary(records, calls, *, version, now):
    """`records` is Database.shift_records(); `calls` are the relay's in-memory calls.

    No session ID, call SID or caller hash leaves here: the brief is meant to be forwarded.
    """
    booked = {}
    for row in records["tickets"]:
        # A ticket booked before v2.2 has no SLA clock, so no figure can be computed from it.
        if "openedAt" in row["ticket"]:
            booked.setdefault(row["ticket"]["unitId"], []).append(row)
    ticket_holders = {row["callerHash"] for row in records["tickets"]}
    escalations = records["escalations"]
    claimed, incidents = set(), []
    for unit_id in UNITS:
        rows = sorted(booked.get(unit_id, []), key=lambda row: (
            row["updatedAt"], int(row["ticket"]["ticketId"].removeprefix("DSP-")),
        ))
        latest = rows[-1] if rows else None
        # This incident's caller, or a caller who escalated about the unit before any ticket.
        matches = [
            index for index, item in enumerate(escalations)
            if latest and item["callerHash"] == latest["callerHash"]
            or item["callerHash"] not in ticket_holders and item["packet"]["unitId"] == unit_id
        ]
        claimed.update(matches)
        packet = escalations[matches[-1]]["packet"] if matches else None
        # A vendor follow-up cannot downgrade an emergency on the same dispatch revision.
        if packet and packet.get("ticketId") and packet["severity"] != "EMERGENCY":
            for index in reversed(matches[:-1]):
                earlier = escalations[index]["packet"]
                if (earlier["severity"] == "EMERGENCY" and earlier.get("ticketId") == packet["ticketId"]
                        and earlier.get("rev") == packet.get("rev")):
                    packet = earlier
                    break
        incidents.append(_incident(unit_id, latest, calls, packet, max(0, len(rows) - 1)))

    unverified = sum(1 for index, item in enumerate(escalations)
                     if index not in claimed and not item["packet"]["unitId"])
    dispatches = [incident["dispatch"] for incident in incidents if incident["dispatch"]]
    totals = {
        "dispatches": len(dispatches),
        "atRisk": sum(incident["status"] == "at_risk" for incident in incidents),
        "bilingualHandoffs": sum(item["languageSwitches"] for item in dispatches),
        "slaMinutesSaved": sum(item["minutesSaved"] for item in dispatches),
        "loadValueProtectedUsd": sum(item["valueProtectedUsd"] for item in dispatches),
        "loadValueAtRiskUsd": sum(item["valueAtRiskUsd"] for item in dispatches),
        "detentionAvoidedUsd": sum(item["detentionAvoidedUsd"] for item in dispatches),
        "supervisorEscalations": sum(bool(incident["escalation"]) for incident in incidents) + unverified,
        "unverifiedEscalations": unverified,
    }
    return {
        "schema": SCHEMA,
        "generatedAt": now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "server": {"version": version},
        "window": {"hours": SHIFT_HOURS},
        "assumptions": list(ASSUMPTIONS),
        "totals": totals,
        "incidents": _redact(incidents),
    }
