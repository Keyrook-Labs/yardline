"""SQLite persistence shared by the relay and HTTP endpoints."""

import hashlib
import json
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS callers (
    caller_hash TEXT PRIMARY KEY, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS tickets (
    caller_hash TEXT PRIMARY KEY REFERENCES callers(caller_hash),
    ticket_id TEXT NOT NULL UNIQUE, rev INTEGER NOT NULL,
    data_json TEXT NOT NULL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS ticket_revisions (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, ticket_id TEXT NOT NULL,
    rev INTEGER NOT NULL, changes_json TEXT NOT NULL, snapshot_json TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(ticket_id, rev)
);
CREATE TABLE IF NOT EXISTS tool_calls (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, call_sid TEXT NOT NULL, name TEXT NOT NULL,
    args_json TEXT NOT NULL, result_json TEXT NOT NULL, status TEXT NOT NULL,
    latency_ms INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sms_log (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, ticket_id TEXT NOT NULL,
    rev INTEGER NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(ticket_id, rev)
);
CREATE TABLE IF NOT EXISTS transcripts (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, call_sid TEXT NOT NULL,
    turn_index INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
    interrupted_tail TEXT NOT NULL DEFAULT '', language TEXT NOT NULL,
    latency_ms INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(caller_hash, call_sid, turn_index)
);
CREATE TABLE IF NOT EXISTS protocol_events (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, call_sid TEXT NOT NULL,
    type TEXT NOT NULL, data_json TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS vendor_offers (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, call_sid TEXT NOT NULL, ticket_id TEXT NOT NULL,
    rev INTEGER NOT NULL, vendor_id TEXT NOT NULL, vendor_name TEXT NOT NULL, status TEXT NOT NULL,
    quoted_eta_min INTEGER NOT NULL, eta_min INTEGER, code TEXT NOT NULL, superseded_by_rev INTEGER,
    replied_via TEXT, offered_at INTEGER NOT NULL, replied_at INTEGER, UNIQUE(ticket_id, rev)
);
-- Texts that follow the dispatch card: offers and cancellations to vendors, answers to the driver.
CREATE TABLE IF NOT EXISTS sms_notices (
    id INTEGER PRIMARY KEY, caller_hash TEXT NOT NULL, ticket_id TEXT NOT NULL, rev INTEGER NOT NULL,
    audience TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(ticket_id, rev, audience, kind)
);
CREATE TABLE IF NOT EXISTS handoff_briefings (
    id TEXT PRIMARY KEY, summary TEXT NOT NULL, expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS rate_limits (
    id INTEGER PRIMARY KEY, ip_hash TEXT NOT NULL, destination_hash TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_calls_call ON tool_calls(caller_hash, call_sid, id);
CREATE INDEX IF NOT EXISTS protocol_events_call ON protocol_events(caller_hash, call_sid, id);
CREATE INDEX IF NOT EXISTS rate_limits_age ON rate_limits(created_at);
CREATE INDEX IF NOT EXISTS sms_caller ON sms_log(caller_hash, id);
CREATE INDEX IF NOT EXISTS offers_caller ON vendor_offers(caller_hash, id);
CREATE INDEX IF NOT EXISTS notices_caller ON sms_notices(caller_hash, id);
"""


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def elapsed_ms(start):
    return round((time.perf_counter() - start) * 1000)


class Database:
    def __init__(self, path=None):
        self.path = Path(path or os.getenv("YARDLINE_DB_PATH", ".cache/yardline.sqlite"))
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # Create new databases with owner-only permissions.
        self.path.touch(mode=0o600, exist_ok=True)
        with self.connection() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
            conn.execute("INSERT OR IGNORE INTO settings VALUES ('caller_salt', ?)", (secrets.token_hex(32),))
            self.salt = conn.execute("SELECT value FROM settings WHERE name='caller_salt'").fetchone()[0]

    @contextmanager
    def connection(self, *, write=False, timeout=5):
        conn = sqlite3.connect(self.path, timeout=timeout)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        try:
            if write:
                conn.execute("BEGIN IMMEDIATE")
            with conn:
                yield conn
        finally:
            conn.close()

    def write_healthy(self):
        """Exercise the real write transaction without leaving a probe row behind."""
        try:
            with self.connection(write=True, timeout=0.25) as conn:
                conn.execute("INSERT OR REPLACE INTO settings VALUES ('preflight_write_probe', 'ok')")
                conn.rollback()
            return True
        except sqlite3.Error:
            return False

    def caller_hash(self, identity):
        return hashlib.sha256(f"{self.salt}:caller:{identity}".encode()).hexdigest()

    def ticket(self, caller_hash):
        with self.connection() as conn:
            row = conn.execute("SELECT data_json FROM tickets WHERE caller_hash=?", (caller_hash,)).fetchone()
        return json.loads(row[0]) if row else None

    def log_tool(self, caller_hash, call_sid, name, args, result, status, latency_ms):
        with self.connection(write=True) as conn:
            conn.execute(
                "INSERT INTO tool_calls(caller_hash, call_sid, name, args_json, result_json, status, latency_ms)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                (caller_hash, call_sid, name, encode(args), encode(result), status, latency_ms),
            )

    def transcript(self, caller_hash, call_sid, index, role, text, language, latency=None):
        with self.connection(write=True) as conn:
            conn.execute(
                "INSERT INTO transcripts(caller_hash, call_sid, turn_index, role, text, language, latency_ms)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                (caller_hash, call_sid, index, role, text, language, latency),
            )

    def update_transcript(self, caller_hash, call_sid, index, text, tail="", latency=None):
        with self.connection(write=True) as conn:
            conn.execute(
                "UPDATE transcripts SET text=?, interrupted_tail=?, latency_ms=COALESCE(?, latency_ms)"
                " WHERE caller_hash=? AND call_sid=? AND turn_index=?",
                (text, tail, latency, caller_hash, call_sid, index),
            )

    def event(self, caller_hash, call_sid, kind, **data):
        with self.connection(write=True) as conn:
            conn.execute(
                "INSERT INTO protocol_events(caller_hash, call_sid, type, data_json) VALUES (?, ?, ?, ?)",
                (caller_hash, call_sid, kind, encode(data)),
            )

    def dashboard(self, caller_hash, call_sid):
        with self.connection() as conn:
            conn.execute("BEGIN")
            ticket = conn.execute("SELECT data_json FROM tickets WHERE caller_hash=?", (caller_hash,)).fetchone()
            revisions = conn.execute(
                "SELECT ticket_id, rev, changes_json, snapshot_json, created_at FROM ticket_revisions"
                " WHERE caller_hash=? ORDER BY rev", (caller_hash,),
            ).fetchall()
            # The driver's texts: each dispatch card, then what followed it.
            sms = conn.execute(
                "SELECT ticket_id, rev, body, status, created_at, 'dispatch' AS kind, 0 AS later, id FROM sms_log"
                " WHERE caller_hash=?1 UNION ALL"
                " SELECT ticket_id, rev, body, status, created_at, kind, 1 AS later, id FROM sms_notices"
                " WHERE caller_hash=?1 AND audience='driver' ORDER BY rev, later, id", (caller_hash,),
            ).fetchall()
            offers = conn.execute(
                "SELECT ticket_id, rev, vendor_id, vendor_name, status, quoted_eta_min, eta_min,"
                " code AS reply_code, superseded_by_rev, replied_via, offered_at, replied_at FROM vendor_offers"
                " WHERE caller_hash=? ORDER BY id", (caller_hash,),
            ).fetchall()
            vendor_sms = conn.execute(
                "SELECT ticket_id, rev, body, status, created_at, kind FROM sms_notices"
                " WHERE caller_hash=? AND audience='vendor' ORDER BY id", (caller_hash,),
            ).fetchall()
            tools = conn.execute(
                "SELECT name, args_json, result_json, status, latency_ms, created_at FROM tool_calls"
                " WHERE caller_hash=? AND call_sid=? ORDER BY id", (caller_hash, call_sid),
            ).fetchall()
            transcripts = conn.execute(
                "SELECT turn_index, role, text, interrupted_tail, language, latency_ms, created_at FROM transcripts"
                " WHERE caller_hash=? AND call_sid=? ORDER BY turn_index", (caller_hash, call_sid),
            ).fetchall()
            events = conn.execute(
                "SELECT type, data_json, created_at FROM protocol_events"
                " WHERE caller_hash=? AND call_sid=? ORDER BY id", (caller_hash, call_sid),
            ).fetchall()

        def serialize(rows):
            records = []
            for row in rows:
                record = {}
                for key in row.keys():
                    if key in ("later", "id"):
                        continue
                    first, *rest = key.removesuffix("_json").split("_")
                    name = first + "".join(piece.title() for piece in rest)
                    record[name] = json.loads(row[key]) if key.endswith("_json") else row[key]
                records.append(record)
            return records

        return {
            "activeTicket": json.loads(ticket[0]) if ticket else None,
            "revisions": serialize(revisions), "smsLog": serialize(sms),
            "toolCalls": serialize(tools), "transcripts": serialize(transcripts),
            "protocolEvents": serialize(events),
            "vendorOffers": serialize(offers), "vendorMessages": serialize(vendor_sms),
        }

    def shift_records(self, since):
        """Tickets and supervisor escalations touched since a UTC 'YYYY-MM-DD HH:MM:SS' stamp."""
        with self.connection() as conn:
            conn.execute("BEGIN")
            tickets = []
            for row in conn.execute(
                "SELECT caller_hash, data_json, updated_at FROM tickets WHERE updated_at >= ?", (since,),
            ).fetchall():
                caller = (row["caller_hash"],)
                tickets.append({
                    "callerHash": row["caller_hash"], "updatedAt": row["updated_at"],
                    "ticket": json.loads(row["data_json"]),
                    # The history may reach back past `since`: a ticket keeps its first booking.
                    "snapshots": [json.loads(item[0]) for item in conn.execute(
                        "SELECT snapshot_json FROM ticket_revisions WHERE caller_hash=? ORDER BY rev", caller,
                    )],
                    "events": [dict(item) for item in conn.execute(
                        "SELECT call_sid AS callSid, type, created_at AS createdAt FROM protocol_events"
                        " WHERE caller_hash=? AND type IN ('setup', 'prompt', 'dtmf', 'language') ORDER BY id", caller,
                    )],
                    "languages": [item[0] for item in conn.execute(
                        "SELECT language FROM transcripts WHERE caller_hash=? ORDER BY id", caller,
                    )],
                })
            escalations = [
                {"callerHash": row["caller_hash"], "packet": json.loads(row["result_json"])["handoffPacket"]}
                for row in conn.execute(
                    "SELECT caller_hash, result_json FROM tool_calls"
                    " WHERE name='escalate_warm_handoff' AND created_at >= ? ORDER BY id", (since,),
                )
            ]
        return {"tickets": tickets, "escalations": escalations}

    def offer_id(self, ticket_id, rev):
        with self.connection() as conn:
            row = conn.execute("SELECT id FROM vendor_offers WHERE ticket_id=? AND rev=?", (ticket_id, rev)).fetchone()
        return row["id"] if row else None

    def sms_owner(self, table, row_id):
        """The caller a text belongs to. `table` is one of fleet.SMS_TABLES' values."""
        with self.connection() as conn:
            row = conn.execute(f"SELECT caller_hash FROM {table} WHERE id=?", (row_id,)).fetchone()
        return row["caller_hash"] if row else None

    def save_briefing(self, summary):
        reference = secrets.token_hex(24)
        now = time.time()
        with self.connection(write=True) as conn:
            conn.execute("DELETE FROM handoff_briefings WHERE expires_at <= ?", (now,))
            conn.execute("INSERT INTO handoff_briefings VALUES (?, ?, ?)", (reference, summary, now + 300))
        return reference

    def handoff_briefing(self, reference):
        with self.connection() as conn:
            row = conn.execute(
                "SELECT summary FROM handoff_briefings WHERE id=? AND expires_at > ?",
                (reference, time.time()),
            ).fetchone()
        return row["summary"] if row else None

    def reset_caller(self, caller_hash):
        with self.connection(write=True) as conn:
            for table in ("tickets", "ticket_revisions", "tool_calls", "sms_log", "sms_notices", "vendor_offers",
                          "transcripts", "protocol_events", "callers"):
                conn.execute(f"DELETE FROM {table} WHERE caller_hash=?", (caller_hash,))

    def allow_outbound(self, ip, destination, limit, *, window=3600, scope="ip"):
        ip_hash = hashlib.sha256(f"{self.salt}:{scope}:{ip}".encode()).hexdigest()
        # A scope without a destination counts only its own per-IP rows.
        destination_hash = self.caller_hash(destination) if destination is not None else ip_hash
        with self.connection(write=True) as conn:
            now = time.time()
            conn.execute("DELETE FROM rate_limits WHERE created_at <= ?", (now - window,))
            ip_count, destination_count = conn.execute(
                "SELECT COUNT(CASE WHEN ip_hash=? THEN 1 END), COUNT(CASE WHEN destination_hash=? THEN 1 END)"
                " FROM rate_limits", (ip_hash, destination_hash),
            ).fetchone()
            if max(ip_count, destination_count) >= limit:
                return False
            conn.execute(
                "INSERT INTO rate_limits(ip_hash, destination_hash, created_at) VALUES (?, ?, ?)",
                (ip_hash, destination_hash, now),
            )
            return True

    def allow_voice_token(self, ip, limit, *, window=3600):
        return self.allow_outbound(ip, None, limit, window=window, scope="voice-token")
