"""ConversationRelay call state and live console fan-out."""

import asyncio
import json
import logging
import math
import re
import time
from collections import deque
from contextlib import aclosing, suppress
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from uuid import uuid4

from anyio import CancelScope
from fastapi import WebSocket, WebSocketDisconnect

from .audit import WIRE_LIMIT, build_audit, redact_text, wire_record
from .db import elapsed_ms, encode
from .fleet import (
    COVERAGE, PIN_LOCKOUT_SECONDS, PIN_MAX_ATTEMPTS, REEFER_LIMIT_F, REEFER_SPECIALIST, DispatchState,
    cold_chain_breach, create_or_update_dispatch, escalate_warm_handoff, find_nearest_vendors,
    lookup_unit_telemetry, merge_issues, plan_turn, protect_transcript, send_sms_dispatch_card, spoken_unit,
    verify_driver,
)
from .llm import StreamingLLM
from .shift_summary import build_shift_summary, shift_start
from .twilio_security import CONSOLE_SUBPROTOCOL, valid_e164, valid_session_id

logger = logging.getLogger(__name__)

EMPTY_LOGS = {
    "activeTicket": None, "revisions": [], "smsLog": [], "toolCalls": [],
    "transcripts": [], "protocolEvents": [],
}
GREETINGS = {
    "en-US": "Yardline fleet dispatch. Say or enter your four-digit driver PIN, or tell me if this is an emergency.",
    "es-US": "Central de flota Yardline. Diga o marque su PIN de cuatro dígitos, o dígame si es una emergencia.",
}
# The browser simulator's namespace. Twilio issues CA... and VX... IDs, never this one.
SIM_ID = re.compile(r"SIM-[A-Za-z0-9_-]{1,60}")


def sim_setup_frame(frame):
    """What the relay keeps of a simulator's setup frame, or None to refuse the socket.

    Every ID must be empty or start with SIM-, so a simulator cannot name a phone or WebRTC call.
    Caller fields are dropped for the same reason: a phone number would let it act as that caller.
    """
    params = frame.get("customParameters")
    params = params if isinstance(params, dict) else {}
    ids = (frame.get("callSid"), frame.get("sessionId"), params.get("sessionId"))
    if any(value not in (None, "") and not (isinstance(value, str) and SIM_ID.fullmatch(value)) for value in ids):
        return None
    call_sid = ids[0] or f"SIM-{uuid4().hex}"
    custom = {"sessionId": ids[2] or ids[1] or call_sid}
    if "language" in params:
        custom["language"] = params["language"]
    return {"type": "setup", "callSid": call_sid, "customParameters": custom}


@dataclass
class Call:
    caller_hash: str
    call_sid: str
    number: str | None = field(repr=False)
    ws: WebSocket = field(repr=False)
    state: DispatchState = field(default_factory=DispatchState)
    unit: dict | None = None
    active: bool = True
    hmac_verified: bool = False
    # Opened on /ws/sim by the browser, never on the Twilio socket.
    simulated: bool = False
    # The caller's number masked to its last four digits; it outlives `number` for the shift brief.
    caller: str | None = None
    handoff: dict | None = None
    latency: dict = field(default_factory=dict)
    transcript: list = field(default_factory=list)
    hint: str | None = None
    # The caller's setup frame named a language, so the driver profile must not override it.
    language_requested: bool = False
    digits: str = field(default="", repr=False)
    pending: dict = field(default_factory=dict)
    task: asyncio.Task | None = field(default=None, repr=False)
    sms_task: asyncio.Task | None = field(default=None, repr=False)
    # Redacted wire frames for the audit export, timed from the start of the call.
    started: float = field(default_factory=time.monotonic, repr=False)
    frames: deque = field(default_factory=lambda: deque(maxlen=WIRE_LIMIT), repr=False)
    frame_count: int = 0


class ConsoleLiveHub:
    def __init__(self):
        self.listeners = {}
        self.sessions = {}

    def subscribe(self, session_id):
        queue = asyncio.Queue(maxsize=1)
        self.listeners.setdefault(session_id, set()).add(queue)
        return queue

    def unsubscribe(self, session_id, queue):
        self.listeners[session_id].discard(queue)
        if not self.listeners[session_id]:
            del self.listeners[session_id]

    def publish(self, session_ids):
        # Publish invalidation signals. Each console reads one coherent snapshot.
        for session_id in session_ids:
            for queue in self.listeners.get(session_id, ()):
                if queue.empty():
                    queue.put_nowait(None)

    def publish_call(self, call):
        self.publish(key for key, value in self.sessions.items() if value is call)


class Relay:
    def __init__(self, db, *, llm=None):
        self.db = db
        self.hub = ConsoleLiveHub()
        self.llm = llm or StreamingLLM()
        self.resetting = set()
        self.connections = {}
        # Consecutive failed PINs per caller hash; survives redials within this process.
        self.pin_guard = {}
        self.clock = time.time

    def sync_pin(self, call):
        guard = self.pin_guard.get(call.caller_hash, {})
        call.state.pinAttemptsRemaining = PIN_MAX_ATTEMPTS - guard.get("failures", 0)
        call.state.pinLockedUntil = guard.get("locked_until")

    def pin_lock_remaining(self, call):
        """Seconds left on this caller's PIN lockout, or 0. Clears an expired lockout."""
        guard = self.pin_guard.get(call.caller_hash)
        now = self.clock()
        if guard and guard["locked_until"] is not None and guard["locked_until"] <= now:
            del self.pin_guard[call.caller_hash]
            guard = None
        self.sync_pin(call)
        return math.ceil(guard["locked_until"] - now) if guard and guard["locked_until"] is not None else 0

    def record_pin(self, call, verified):
        """Returns the lockout length in seconds when this failure starts one, else 0."""
        if verified:
            self.pin_guard.pop(call.caller_hash, None)
            self.sync_pin(call)
            return 0
        guard = self.pin_guard.setdefault(call.caller_hash, {"failures": 0, "locked_until": None})
        guard["failures"] = min(PIN_MAX_ATTEMPTS, guard["failures"] + 1)
        if guard["failures"] >= PIN_MAX_ATTEMPTS:
            guard["locked_until"] = self.clock() + PIN_LOCKOUT_SECONDS
        self.sync_pin(call)
        return PIN_LOCKOUT_SECONDS if guard["locked_until"] is not None else 0

    def snapshot(self, session_id):
        call = self.hub.sessions.get(session_id)
        if call:
            self.pin_lock_remaining(call)
        state = call.state if call else DispatchState()
        logs = self.db.dashboard(call.caller_hash, call.call_sid) if call else EMPTY_LOGS
        state_dict = asdict(state)
        state_dict["pinBuffer"] = call.digits if call else ""
        return {
            "sessionId": session_id, "active": bool(call and call.active), "state": state_dict,
            "unit": call.unit if call else None, "vendors": find_nearest_vendors(state.milepost)["vendors"],
            **logs, "handoffPacket": call.handoff if call else None, "latency": call.latency if call else {},
            "hmacVerified": bool(call and call.hmac_verified),
        }

    def audit(self, session_id, *, version):
        call = self.hub.sessions.get(session_id)
        logs = self.db.dashboard(call.caller_hash, call.call_sid) if call else EMPTY_LOGS
        return build_audit(session_id, call, logs, version=version, llm_provider=self.llm.provider)

    def shift_summary(self, *, version):
        now = datetime.now(timezone.utc)
        # Calls behind the live flag and caller mask. A call can sit under several session aliases.
        calls = {id(call): call for call in [*self.hub.sessions.values(), *self.connections.values()]}
        return build_shift_summary(self.db.shift_records(shift_start(now)), list(calls.values()),
                                   version=version, now=now)

    async def reset(self, session_id):
        call = self.hub.sessions.get(session_id)
        if not call:
            return self.snapshot(session_id)
        caller_hash = call.caller_hash
        self.resetting.add(caller_hash)
        aliases = [key for key, value in self.hub.sessions.items() if value.caller_hash == caller_hash]
        try:
            for key in aliases:
                del self.hub.sessions[key]
            calls = [item for item in self.connections.values() if item.caller_hash == caller_hash]
            for current in calls:
                current.active = False
                await self.cancel(current)
                if current.sms_task:
                    await asyncio.gather(current.sms_task, return_exceptions=True)
                with suppress(RuntimeError, WebSocketDisconnect):
                    await current.ws.close(code=1000)
            self.db.reset_caller(caller_hash)
            self.pin_guard.pop(caller_hash, None)
        finally:
            self.resetting.discard(caller_hash)
            self.hub.publish(aliases)
        return self.snapshot(session_id)

    async def console(self, ws, session_id):
        # A browser that offers subprotocols drops the socket unless the server selects one.
        offered = ws.scope.get("subprotocols", [])
        await ws.accept(subprotocol=CONSOLE_SUBPROTOCOL if CONSOLE_SUBPROTOCOL in offered else None)
        queue = self.hub.subscribe(session_id)
        receive = asyncio.create_task(ws.receive())
        update = asyncio.create_task(queue.get())
        try:
            await ws.send_json(self.snapshot(session_id))
            while True:
                done, _ = await asyncio.wait((receive, update), return_when=asyncio.FIRST_COMPLETED)
                if receive in done:
                    if receive.result()["type"] == "websocket.disconnect":
                        break
                    receive = asyncio.create_task(ws.receive())
                if update in done:
                    await ws.send_json(self.snapshot(session_id))
                    update = asyncio.create_task(queue.get())
        except WebSocketDisconnect:
            pass
        finally:
            self.hub.unsubscribe(session_id, queue)
            for task in (receive, update):
                task.cancel()
            with CancelScope(shield=True):
                await asyncio.gather(receive, update, return_exceptions=True)

    def event(self, call, kind, **data):
        self.db.event(call.caller_hash, call.call_sid, kind, **data)
        self.hub.publish_call(call)

    def record(self, call, direction, frame):
        call.frame_count += 1
        call.frames.append(wire_record(call.frame_count, time.monotonic() - call.started, direction, frame))

    async def send(self, call, frame):
        # Recorded first: a barge-in can cancel this task after the bytes have already left.
        self.record(call, "out", frame)
        await call.ws.send_json(frame)

    def tool(self, call, func, args, execute):
        result = execute()
        status = result.get("status", "ok")
        if result.get("error") or result.get("verified") is False:
            status = "error"
        self.db.log_tool(call.caller_hash, call.call_sid, func, args, result, status, result["latencyMs"])
        call.state.toolCount += 1
        self.hub.publish_call(call)
        return result

    async def send_language(self, call):
        language = call.state.language
        await self.send(call, {"type": "language", "ttsLanguage": language, "transcriptionLanguage": language})
        self.event(call, "language", language=language, ttsLanguage=language, transcriptionLanguage=language)

    async def set_language(self, call, language):
        if call.state.language != language:
            call.state.language = language
            await self.send_language(call)

    async def greet(self, call):
        if call.state.language != "en-US":
            await self.send_language(call)
        await self.speak(call, GREETINGS[call.state.language], time.perf_counter(), deterministic=True)

    def append(self, call, role, text, latency=None):
        index = len(call.transcript)
        self.db.transcript(call.caller_hash, call.call_sid, index, role, text, call.state.language, latency)
        entry = {"index": index, "role": role, "text": text, "interrupted_tail": "", "rolled_back": False}
        call.transcript.append(entry)
        return entry

    async def speak(self, call, text, started, *, deterministic=False):
        first = True
        entry = None
        previous = None
        frames = 0
        # Keep a single token of lookahead so the final spoken token carries last=true.
        async with aclosing(self.llm.stream(text, call.state.language, deterministic=deterministic)) as stream:
            async def send(token, last):
                nonlocal first, entry, frames
                await self.send(call, {"type": "text", "token": token, "last": last})
                frames += 1
                if first:
                    latency = elapsed_ms(started)
                    call.latency["firstTokenMs"] = latency
                    entry = self.append(call, "assistant", "", latency)
                    first = False
                entry["text"] += token
                self.db.update_transcript(call.caller_hash, call.call_sid, entry["index"], entry["text"])
                if last:
                    call.latency["turnMs"] = elapsed_ms(started)
                self.hub.publish_call(call)

            async for token in stream:
                if previous is not None:
                    await send(previous, False)
                previous = token
            if previous is not None:
                await send(previous, True)
                self.event(call, "text", token=entry["text"], last=True, frames=frames)

    async def cancel(self, call):
        if call.task:
            task, call.task = call.task, None
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def interrupt(self, call, frame):
        await self.cancel(call)
        heard = frame.get("utteranceUntilInterrupt")
        if not isinstance(heard, str):
            return
        heard = heard[:8192]
        duration = frame.get("durationUntilInterruptMs")
        self.event(call, "interrupt", utteranceUntilInterrupt=protect_transcript(heard),
                   durationUntilInterruptMs=duration if type(duration) is int else None)
        candidates = [entry for entry in reversed(call.transcript) if entry["role"] == "assistant"]
        entry = next((entry for entry in candidates if heard and entry["text"].startswith(heard)), None)
        if entry is None and candidates:
            entry = candidates[0]
        tail = ""
        if entry and not entry["rolled_back"]:
            original = entry["text"]
            prefix_length = next(
                (index for index, (left, right) in enumerate(zip(heard, original)) if left != right),
                min(len(heard), len(original)),
            )
            tail = original[prefix_length:]
            heard = protect_transcript(heard)
            self.db.update_transcript(call.caller_hash, call.call_sid, entry["index"], heard, tail)
            entry.update(text=heard, interrupted_tail=tail, rolled_back=True)
        call.state.interrupted = True
        self.event(call, "rollback", utteranceUntilInterrupt=protect_transcript(heard), interruptedTail=tail)
        if call.handoff and call.active:
            await self.end_handoff(call)

    async def end_handoff(self, call):
        packet = call.handoff
        await self.send(call, {"type": "end", "handoffData": encode(packet)})
        call.active = False
        self.event(call, "end", severity=packet["severity"], ticketId=packet["ticketId"])

    async def log_sms(self, call, ticket, previous):
        if previous:
            await asyncio.gather(previous, return_exceptions=True)
        result = await asyncio.to_thread(send_sms_dispatch_card, self.db, call.caller_hash, ticket, call.number)
        return self.tool(call, "send_sms_dispatch_card", {
            "ticketId": ticket["ticketId"], "rev": ticket["rev"], "recipientRedacted": True,
        }, lambda: result)

    async def turn(self, call, text, *, dtmf=None):
        started = time.perf_counter()
        state = call.state
        plan = plan_turn(text, state, dtmf=dtmf)
        await self.set_language(call, plan.language)
        spanish = state.language == "es-US"
        self.append(call, "user", "[DTMF PIN]" if dtmf is not None else protect_transcript(text))
        call.latency = {}
        self.hub.publish_call(call)

        if plan.unit_hint:
            call.hint = plan.unit_hint
        verified_now = False
        pin_failed = False
        pin_locked = self.pin_lock_remaining(call)
        if plan.pin is not None and pin_locked:
            self.event(call, "pin_locked", retryAfterSec=pin_locked)
        elif plan.pin is not None:
            verified = self.tool(call, "verify_driver", {"pin": "[redacted]", "unitHint": plan.unit_hint or call.hint},
                                 lambda: verify_driver(plan.pin, plan.unit_hint or call.hint))
            pin_locked = self.record_pin(call, verified["verified"])
            if verified["verified"]:
                verified_now = True
                state.verified = True
                state.unitId, state.driverName = verified["unitId"], verified["driverName"]
                call.hint = state.unitId
                call.unit = self.tool(call, "lookup_unit_telemetry", {"unitId": state.unitId},
                                      lambda: lookup_unit_telemetry(state.unitId))
                state.milepost, state.direction = call.unit["milepost"], call.unit["direction"]
                state.corridor = call.unit["corridor"]
                state.issueType = None
                state.pinMethod = "voice" if dtmf is None else "keypad"
                state.verifiedAt = int(self.clock())
                state.reeferTempF = call.unit["reeferTempF"] if call.unit["reeferAlarm"] else None
                state.reeferTech = False
                # A keypad PIN says nothing about language. Use the profile unless the caller has spoken.
                spoke = any(entry["role"] == "user" and entry["text"] != "[DTMF PIN]" for entry in call.transcript)
                if dtmf is not None and not call.language_requested and not spoke:
                    await self.set_language(call, call.unit["language"])
                    spanish = state.language == "es-US"
            else:
                pin_failed = True
                if not state.verified:
                    call.hint = None
                if pin_locked:
                    self.event(call, "pin_locked", retryAfterSec=pin_locked)

        prefix = ""
        if state.interrupted:
            prefix = "Me interrumpió. Ajusto el reporte. " if spanish else "You cut me off. I'll adjust the report. "
            state.interrupted = False

        stored = self.db.ticket(call.caller_hash)
        ticket = stored if state.verified and stored and stored["unitId"] == state.unitId else None
        if verified_now and ticket:
            state.milepost, state.direction, state.issueType = ticket["milepost"], ticket["direction"], ticket["issueType"]
            state.reeferTempF = ticket.get("reeferTempF", state.reeferTempF)

        issue = plan.issue
        # An escalation adds to the known fault: smoke from the reefer keeps the blown tire on record.
        if issue and (plan.additive_issue or plan.handoff_reason) and state.issueType:
            issue = merge_issues(issue, state.issueType)
        corrections = {
            "milepost": plan.milepost, "direction": plan.direction, "issueType": issue,
            "vendorId": plan.vendor_id, "faster": plan.faster or None, "switchVendor": plan.switch_vendor or None,
            "reeferTempF": plan.reefer_temp, "reeferTech": plan.reefer_tech or None,
        }
        call.pending.update({key: value for key, value in corrections.items() if value is not None})
        changes = call.pending.copy()
        state.milepost = changes.get("milepost", state.milepost)
        if "milepost" in changes:
            state.locationReported = True
        state.direction = changes.get("direction", state.direction)
        state.issueType = changes.get("issueType", state.issueType)
        state.reeferTempF = changes.get("reeferTempF", state.reeferTempF)
        state.reeferTech = changes.get("reeferTech", state.reeferTech)

        if plan.handoff_reason:
            packet = self.tool(call, "escalate_warm_handoff", {
                "reason": plan.handoff_reason, "severity": plan.severity,
            }, lambda: escalate_warm_handoff(ticket, state, plan.handoff_reason, plan.severity))["handoffPacket"]
            call.handoff = packet
            if plan.severity == "EMERGENCY":
                response = (
                    "Si hay peligro inmediato, llame al 911. Voy a pasar el reporte al supervisor."
                    if spanish else "If there is immediate danger, call 911. I'm passing the report to the supervisor."
                )
            else:
                response = "Voy a pasar el reporte al supervisor." if spanish else "I'm passing the report to the supervisor."
            await self.speak(call, prefix + response, started, deterministic=True)
            await self.end_handoff(call)
            return

        if pin_locked and (plan.pin is not None or not state.verified):
            response = (
                f"La entrada de PIN está bloqueada por {pin_locked} segundos tras {PIN_MAX_ATTEMPTS} intentos fallidos. "
                "Si es una emergencia, diga emergencia."
                if spanish else
                f"PIN entry is locked for {pin_locked} seconds after {PIN_MAX_ATTEMPTS} failed attempts. "
                "If this is an emergency, say emergency."
            )
            if pin_failed:
                response = ("No pude verificar ese PIN. " if spanish else "That PIN didn't verify. ") + response
        elif pin_failed:
            left = state.pinAttemptsRemaining
            if spanish:
                response = f"No pude verificar ese PIN. Le {'queda 1 intento' if left == 1 else f'quedan {left} intentos'}."
            else:
                response = f"That PIN didn't verify. {left} {'attempt' if left == 1 else 'attempts'} left."
        elif not state.verified:
            response = GREETINGS[state.language]
        elif state.issueType and changes:
            call.pending.clear()
            response = await self.dispatch(call, ticket, changes, spanish)
        elif verified_now:
            unit = spoken_unit(state.unitId)
            if ticket:
                response = (
                    f"Unidad {unit} verificada. Su reporte {ticket['ticketId']} sigue en la revisión {ticket['rev']}."
                    if spanish else f"Unit {unit} verified. Your dispatch {ticket['ticketId']} is still on revision {ticket['rev']}."
                )
            elif call.unit["reeferAlarm"]:
                degrees = call.unit["reeferTempF"]
                response = (
                    f"Unidad {unit} verificada. La telemetría marca una alarma del refrigerador a {degrees} grados. "
                    "¿Qué pasó y en qué milla está?"
                    if spanish else
                    f"Unit {unit} verified. Telemetry shows a reefer alarm at {degrees} degrees. "
                    "What happened, and at which milepost?"
                )
            else:
                response = (
                    f"Unidad {unit} verificada. ¿Qué problema tiene?"
                    if spanish else f"Unit {unit} verified. What happened on the road?"
                )
        elif plan.amendment:
            response = "¿Qué quiere corregir del reporte?" if spanish else "What should I change on the dispatch?"
        else:
            response = "Dígame qué problema tiene y en qué milla está." if spanish else "Tell me what happened and which milepost you're at."
        await self.speak(call, prefix + response, started, deterministic=bool(
            state.issueType and changes or pin_failed or pin_locked or prefix
        ))

    async def dispatch(self, call, old, changes, spanish):
        state = call.state
        start, end = COVERAGE
        if not start <= state.milepost <= end:
            return (
                f"Esa milla está fuera del tramo {start} a {end}. ¿Puede confirmar su ubicación?"
                if spanish else f"That milepost is outside the {start} to {end} corridor. Can you confirm your location?"
            )
        args = {"milepost": state.milepost, "issueType": state.issueType}
        ranked = self.tool(call, "find_nearest_vendors", args, lambda: find_nearest_vendors(state.milepost, state.issueType))
        full = {vendor["vendorId"]: vendor for vendor in ranked["vendors"] if vendor["fullMatch"]}
        if not full:
            return (
                "Ningún proveedor cubre todos esos servicios. Pida un supervisor para coordinar la asistencia."
                if spanish else "No vendor covers all those services. Ask for a supervisor to coordinate assistance."
            )
        requested = changes.get("vendorId")
        breach = cold_chain_breach(state.reeferTempF) and "reefer" in state.issueType.split("_and_")
        certified = {key: vendor for key, vendor in full.items() if REEFER_SPECIALIST in vendor["services"]}
        # Warm cargo only goes to a certified technician. A spoken request for one also narrows the choice.
        matches = certified if certified and (breach or state.reeferTech and not requested) else full
        if requested and requested not in matches:
            if requested in full:
                return (
                    f"Con la carga a {REEFER_LIMIT_F} grados o más solo envío un técnico certificado de refrigeración."
                    if spanish else
                    f"With cargo at {REEFER_LIMIT_F} degrees or more I only send a certified reefer technician."
                )
            return (
                "Ese proveedor no cubre todos los servicios. ¿Elijo el proveedor compatible más rápido?"
                if spanish else "That vendor doesn't cover all the services. Should I choose the fastest compatible vendor?"
            )
        previous = old["vendorId"] if old else None
        if requested:
            selected = requested
        elif changes.get("faster"):
            selected = next(iter(matches))
        elif changes.get("switchVendor") and previous:
            selected = next((key for key in matches if key != previous), None)
            if selected is None:
                return "No hay otro proveedor compatible." if spanish else "There is no other compatible vendor."
        elif previous in matches:
            selected = previous
        else:
            selected = next(iter(matches))
        unit = call.unit
        tool_args = {
            "unitId": state.unitId, "milepost": state.milepost, "direction": state.direction,
            "issueType": state.issueType, "vendorId": selected, "priority": unit["slaPriority"],
        }
        if state.reeferTempF is not None:
            tool_args["reeferTempF"] = state.reeferTempF
        ticket = self.tool(call, "create_or_update_dispatch", tool_args, lambda: create_or_update_dispatch(
            self.db, call.caller_hash, state.unitId, state.milepost, state.direction,
            state.issueType, selected, unit["slaPriority"], reefer_temp=state.reeferTempF,
        ))
        if ticket["changed"]:
            call.sms_task = asyncio.create_task(self.log_sms(call, ticket, call.sms_task))
            sms = await asyncio.shield(call.sms_task)
            status = sms["status"]
            if status == "sent":
                suffix = " Envié la tarjeta por mensaje." if spanish else " I sent the dispatch card by text."
            elif status == "simulated_sms":
                suffix = " La tarjeta está en la consola." if spanish else " The dispatch card is in the console."
            else:
                suffix = " No pude enviar el mensaje." if spanish else " I couldn't send the text."
        else:
            suffix = " El reporte sigue igual." if spanish else " The dispatch is unchanged."
        identifier = f"{ticket['ticketId']}, {'revisión' if spanish else 'revision'} {ticket['rev']}"
        location = f"{state.corridor}, {'milla' if spanish else 'milepost'} {state.milepost} {state.direction}"
        eta = f"{ticket['etaMin']} {'minutos' if spanish else 'minutes'}"
        lead = ""
        if breach and selected in certified and selected != previous:
            degrees = state.reeferTempF
            lead = (
                f"La carga llegó a {degrees} grados y el límite es {REEFER_LIMIT_F}. Envío un técnico certificado. "
                if spanish else
                f"Cargo is at {degrees} degrees and the limit is {REEFER_LIMIT_F}. Sending a certified technician. "
            )
        if spanish:
            return f"{lead}Reporte {identifier}. {ticket['vendorName']}, llegada estimada en {eta} a {location}.{suffix}"
        return f"{lead}Dispatch {identifier}. {ticket['vendorName']}, estimated arrival in {eta} at {location}.{suffix}"

    def setup(self, ws, frame, *, hmac_verified=False, simulated=False):
        raw_sid = frame.get("callSid")
        call_sid = raw_sid if valid_session_id(raw_sid) else uuid4().hex
        params = frame.get("customParameters")
        params = params if isinstance(params, dict) else {}
        raw_session = params.get("sessionId") or frame.get("sessionId")
        session_id = raw_session if valid_session_id(raw_session) else "demo"
        identity = frame.get("to") if not str(frame.get("from", "")).startswith("client:") and (
            str(frame.get("direction", "")).startswith("outbound") or params.get("outbound") == "true"
        ) else frame.get("from")
        number = identity if valid_e164(identity) else None
        caller_hash = self.db.caller_hash(number or (identity if isinstance(identity, str) and
                                                    identity.startswith("client:") else call_sid))
        if caller_hash in self.resetting:
            return None
        aliases = {call_sid, session_id}
        if valid_session_id(frame.get("sessionId")):
            aliases.add(frame["sessionId"])
        if not params.get("sessionId"):
            aliases.add("demo")
        if simulated:
            # A simulator never takes a session or call that a phone or WebRTC call holds, live or ended.
            holders = [self.hub.sessions.get(alias) for alias in aliases] + [self.connections.get(call_sid)]
            if any(holder and not holder.simulated for holder in holders):
                return None
        previous = self.hub.sessions.get(call_sid)
        if previous and previous.caller_hash == caller_hash:
            if previous.active or previous.handoff:
                return None
            call = previous
            call.active, call.ws, call.number = True, ws, number
        else:
            call = Call(caller_hash, call_sid, number, ws)
        call.hmac_verified, call.simulated = hmac_verified, simulated
        call.caller = redact_text(number) if number else None
        requested = params.get("language")
        if isinstance(requested, str) and requested in GREETINGS and not call.transcript:
            call.state.language, call.language_requested = requested, True
        for alias in aliases:
            self.hub.sessions[alias] = call
        self.connections[call_sid] = call
        self.sync_pin(call)
        self.record(call, "in", frame)
        self.event(call, "setup", sessionId=session_id, reconnected=call is previous)
        if not call.transcript:
            self.start(call, self.greet, call)
        return call

    def start(self, call, handler, *args, **kwargs):
        async def run():
            try:
                await handler(*args, **kwargs)
            except WebSocketDisconnect:
                pass
            except Exception:
                # Provider and Twilio exceptions can embed request URLs or credentials.
                logger.error("ConversationRelay turn failed")
                self.event(call, "turn_error")
        call.task = asyncio.create_task(run())

    async def handle(self, ws, *, hmac_verified=False, simulated=False):
        # The simulator's browser may carry the console key in a subprotocol, as the console socket does.
        offered = ws.scope.get("subprotocols", [])
        await ws.accept(subprotocol=CONSOLE_SUBPROTOCOL if CONSOLE_SUBPROTOCOL in offered else None)
        call = None
        try:
            while True:
                try:
                    frame = await ws.receive_json()
                except (ValueError, KeyError):
                    if call:
                        self.event(call, "invalid_frame")
                    continue
                if not isinstance(frame, dict):
                    continue
                kind = frame.get("type")
                if call is None:
                    if kind == "setup":
                        if simulated:
                            frame = sim_setup_frame(frame)
                        call = frame and self.setup(ws, frame, hmac_verified=hmac_verified, simulated=simulated)
                    if call is None:
                        await ws.close(code=1008)
                        return
                    continue
                self.record(call, "in", frame)
                if not call.active:
                    continue
                if kind == "prompt" and frame.get("last", True) is True:
                    utterance = frame.get("voicePrompt")
                    if isinstance(utterance, str) and utterance.strip():
                        await self.cancel(call)
                        lang = frame.get("lang")
                        self.event(call, "prompt", voicePrompt=protect_transcript(utterance[:8192]),
                                   lang=lang if isinstance(lang, str) and lang in GREETINGS else None, last=True)
                        if call.handoff:
                            await self.end_handoff(call)
                        else:
                            self.start(call, self.turn, call, utterance[:8192])
                elif kind == "dtmf":
                    digit = frame.get("digit")
                    # Keys are PIN digits, so the record keeps only the fact of a press.
                    self.event(call, "dtmf", digit="•")
                    if digit == "*":
                        call.digits = ""
                    elif isinstance(digit, str) and len(digit) == 1 and digit in "0123456789":
                        call.digits += digit
                    if len(call.digits) == 4 or (digit == "#" and call.digits):
                        pin, call.digits = call.digits, ""
                        await self.cancel(call)
                        if call.handoff:
                            await self.end_handoff(call)
                        else:
                            self.start(call, self.turn, call, "", dtmf=pin)
                elif kind == "interrupt":
                    await self.interrupt(call, frame)
                elif kind == "error":
                    code = frame.get("code")
                    self.event(call, "error", code=code if type(code) is int else None)
        except WebSocketDisconnect:
            pass
        finally:
            if call:
                with CancelScope(shield=True):
                    await self.cancel(call)
                    if call.sms_task:
                        await asyncio.gather(call.sms_task, return_exceptions=True)
                call.number = None
                call.digits = ""
                call.active = False
                self.connections.pop(call.call_sid, None)
                if any(value is call for value in self.hub.sessions.values()):
                    self.event(call, "disconnect")
