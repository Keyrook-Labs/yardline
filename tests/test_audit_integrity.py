"""SHA-256 tamper-evident audit seal verification for yardline.audit/v1."""

from __future__ import annotations

import copy

from server.audit import seal_audit, verify_audit_integrity


def test_yardline_audit_seal_detects_single_field_tamper():
    raw = {
        "schema": "yardline.audit/v1",
        "generatedAt": "2026-12-30T14:00:00Z",
        "ticket": {"ticketId": "DSP-8421", "priority": "critical", "etaMin": 19},
    }
    sealed = seal_audit(raw)
    assert sealed["integrity"]["algorithm"] == "SHA-256"
    assert len(sealed["integrity"]["canonicalSha256"]) == 64
    assert verify_audit_integrity(sealed) is True

    tampered = copy.deepcopy(sealed)
    tampered["ticket"]["etaMin"] = 18
    assert verify_audit_integrity(tampered) is False
    assert verify_audit_integrity(raw) is False
