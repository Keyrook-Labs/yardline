"""Server-side timings for ConversationRelay and the guided simulator."""

import math
from dataclasses import dataclass, field

from .db import elapsed_ms


@dataclass
class TurnTiming:
    started: float
    input: str
    turn_index: int | None = None
    first_token_ms: int | None = None
    tool_spans: list = field(default_factory=list)

    def sample(self, outcome, total_ms):
        return {
            "turnIndex": self.turn_index, "input": self.input, "outcome": outcome,
            "speechEndToFirstTokenMs": self.first_token_ms if self.input == "speech" else None,
            "toolExecMs": sum(span["durationMs"] for span in self.tool_spans),
            "toolSpans": self.tool_spans.copy(), "totalTurnMs": total_ms,
        }

    def record_tool(self, started):
        self.tool_spans.append({
            "offsetMs": round((started - self.started) * 1000), "durationMs": elapsed_ms(started),
        })


def percentiles(values):
    values = sorted(value for value in values if value is not None)
    n = len(values)
    return {
        "samples": n,
        "p50Ms": values[math.ceil(n * 0.50) - 1] if n else None,
        "p95Ms": values[math.ceil(n * 0.95) - 1] if n else None,
    }


def voice_telemetry(logs, source):
    """One ledger projection for state and audit, including older calls without samples."""
    turns, cutovers, recoveries, reprompts = [], [], [], []
    for event in logs["protocolEvents"]:
        if event["type"] == "turn_timing":
            turns.append(event["data"])
        elif event["type"] == "barge_in_timing":
            cutovers.append(event["data"])
        elif event["type"] == "error_recovery":
            recoveries.append(event["data"])
        elif event["type"] == "idle_reprompt":
            reprompts.append(event["data"])

    summary = {key: percentiles(turn[key] for turn in turns) for key in (
        "speechEndToFirstTokenMs", "toolExecMs", "totalTurnMs",
    )}
    summary["bargeInCutoverMs"] = percentiles(cutover["bargeInCutoverMs"] for cutover in cutovers)
    offers = logs["vendorOffers"]
    # A void counts once, when the replacement revision also has an offer in the dispatch ledger.
    offered = {(offer["ticketId"], offer["rev"]) for offer in offers}
    redispatches = sum(offer["status"] == "superseded" and
                       (offer["ticketId"], offer["supersededByRev"]) in offered for offer in offers)
    return {
        "source": source, "turns": turns, "bargeIns": cutovers, "summary": summary,
        "revisionVoidRedispatchCount": redispatches,
        "errorRecoveryCount": len(recoveries),
        "errorRecoveries": recoveries,
        "silenceRepromptCount": len(reprompts),
        "silenceReprompts": reprompts,
    }
