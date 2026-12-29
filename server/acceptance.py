"""The vendor acceptance loop: a booking is an offer until that vendor accepts that revision.

Replies arrive by SMS (/twilio/vendor-reply) or from the console's simulator. With VENDOR_SMS_NUMBER set,
offers are texted to that phone and only it may answer. Without it, any phone may answer, but it has to
quote the offer code shown on the console.
"""

import json
import os
import re
import secrets
import time
from dataclasses import dataclass

from .db import encode
from .redaction import visible
from .twilio_security import valid_e164

AWAITING = "awaiting_acceptance"
# An offer in one of these states is live, and a new revision voids it.
OPEN = (AWAITING, "accepted")
# Consonants only: a code never spells a word and is never mistaken for PIN digits.
CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ"
MAX_ETA_MIN = 240
# A bare ACCEPT or DECLINE means a recent job. Older unanswered offers need their code.
BARE_REPLY_SECONDS = 4 * 60 * 60


def vendor_number():
    """The registered phone that plays the vendor, or None."""
    number = os.getenv("VENDOR_SMS_NUMBER", "").strip()
    return number if valid_e164(number) else None


@dataclass(frozen=True)
class Reply:
    decision: str  # "accept" or "decline"
    eta_min: int | None = None
    rev: int | None = None
    ticket_id: str | None = None
    code: str | None = None


def parse_reply(body):
    """Reads "ACCEPT", "ACCEPT 22", "ACCEPT ETA 22m", "DECLINE" and optional code, revision or ticket."""
    match = re.match(r"\W*(accept|decline)\b(.*)", visible(body or ""), re.I | re.S)
    if not match:
        return None
    rest = match[2].upper()
    found = {}

    def take(name, pattern):
        nonlocal rest
        hit = re.search(pattern, rest)
        if hit:
            found[name] = hit[1]
            rest = rest[:hit.start()] + " " + rest[hit.end():]

    take("ticket", r"\bDSP[- ]?([0-9]{1,6})\b")
    take("rev", r"\b(?:REVISION|REV|R)\.? ?([0-9]{1,3})\b")
    take("code", rf"\b([{CODE_ALPHABET}]{{4}})\b")
    eta = None
    # A clock time such as 1:30 is not a number of minutes, so it is left out.
    timed = re.search(r"(?<![0-9:.])([0-9]{1,3})(?![0-9]|[:.][0-9]) ?(HOURS?|HRS?|H\b)?", rest)
    if timed:
        eta = int(timed[1]) * (60 if timed[2] else 1)
    return Reply(
        match[1].lower(), eta if eta and eta <= MAX_ETA_MIN else None,
        int(found["rev"]) if "rev" in found else None,
        f"DSP-{found['ticket']}" if "ticket" in found else None, found.get("code"),
    )


def open_offer(db, caller_hash, call_sid, ticket):
    """Offers this revision to its vendor and voids every earlier open offer on the ticket."""
    now = int(time.time())
    with db.connection(write=True) as conn:
        voided = [dict(row) for row in conn.execute(
            "SELECT * FROM vendor_offers WHERE ticket_id=? AND status IN (?, ?) AND rev<? ORDER BY rev",
            (ticket["ticketId"], *OPEN, ticket["rev"]),
        )]
        conn.execute(
            "UPDATE vendor_offers SET status='superseded', superseded_by_rev=?"
            " WHERE ticket_id=? AND status IN (?, ?) AND rev<?",
            (ticket["rev"], ticket["ticketId"], *OPEN, ticket["rev"]),
        )
        conn.execute(
            "INSERT OR IGNORE INTO vendor_offers(caller_hash, call_sid, ticket_id, rev, vendor_id, vendor_name,"
            " status, quoted_eta_min, code, offered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (caller_hash, call_sid, ticket["ticketId"], ticket["rev"], ticket["vendorId"], ticket["vendorName"],
             AWAITING, ticket["etaMin"], "".join(secrets.choice(CODE_ALPHABET) for _ in range(4)), now),
        )
        offer = dict(conn.execute(
            "SELECT * FROM vendor_offers WHERE ticket_id=? AND rev=?", (ticket["ticketId"], ticket["rev"]),
        ).fetchone())
    return offer, voided


def find_offers(db, reply, *, registered):
    """The offers a reply can mean, newest first. An unregistered phone has to quote the code."""
    if not registered and not reply.code:
        return []
    clauses, values = [], []
    for column, value in (("code", reply.code), ("ticket_id", reply.ticket_id), ("rev", reply.rev)):
        if value is not None:
            clauses.append(f"{column}=?")
            values.append(value)
    where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
    with db.connection() as conn:
        rows = [dict(row) for row in conn.execute(f"SELECT * FROM vendor_offers{where} ORDER BY id DESC", values)]
    if clauses:
        return rows[:1]
    # A bare reply: every recent job still waiting, or else the last one offered, to say what became of it.
    since = time.time() - BARE_REPLY_SECONDS
    return [row for row in rows if row["status"] == AWAITING and row["offered_at"] >= since] or rows[:1]


def answer_offer(db, offer_id, decision, eta_min, via):
    """Applies one reply to an offer still waiting for it.

    Returns (outcome, offer, ticket). `ticket` is None unless this reply changed it.
    """
    now = int(time.time())
    with db.connection(write=True) as conn:
        row = conn.execute("SELECT * FROM vendor_offers WHERE id=?", (offer_id,)).fetchone()
        if row is None:
            return "unknown", None, None
        offer = dict(row)
        if offer["status"] != AWAITING:
            status = offer["status"]
            return status if status == "superseded" else f"already_{status}", offer, None
        stored = conn.execute("SELECT data_json FROM tickets WHERE caller_hash=?", (offer["caller_hash"],)).fetchone()
        ticket = json.loads(stored[0]) if stored else None
        if not ticket or (ticket["ticketId"], ticket["rev"]) != (offer["ticket_id"], offer["rev"]):
            return "superseded", offer, None
        if decision == "accept":
            status = "accepted"
            offer["eta_min"] = eta_min or offer["quoted_eta_min"]
            ticket.update(vendorStatus=status, acceptedAt=now, etaMin=offer["eta_min"])
        else:
            status = "declined"
            ticket.update(vendorStatus=status,
                          declinedVendorIds=[*ticket.get("declinedVendorIds", []), offer["vendor_id"]])
        offer.update(status=status, replied_at=now, replied_via=via)
        conn.execute("UPDATE vendor_offers SET status=?, eta_min=?, replied_at=?, replied_via=? WHERE id=?",
                     (status, offer["eta_min"], now, via, offer_id))
        conn.execute("UPDATE tickets SET data_json=?, updated_at=CURRENT_TIMESTAMP WHERE caller_hash=?",
                     (encode(ticket), offer["caller_hash"]))
    return status, offer, ticket


def offer_text(ticket, offer):
    fault = ticket["issueType"].replace("_", " ")
    if ticket.get("reeferTempF") is not None:
        fault += f" (cargo {ticket['reeferTempF']:+d}F)"
    return (
        f"YARDLINE job {ticket['ticketId']} Rev {ticket['rev']} for {ticket['vendorName']}: {fault}, "
        f"{ticket['corridor']} MP {ticket['milepost']} {ticket['direction']}. Quoted ETA {ticket['etaMin']} min. "
        f"Reply ACCEPT {offer['code']} <minutes> or DECLINE {offer['code']}."
    )


def cancel_text(ticket_id, voided_rev, new_rev):
    return f"YARDLINE {ticket_id} Rev {voided_rev} CANCELLED, replaced by Rev {new_rev}. Do not roll on Rev {voided_rev}."
