"""ConversationRelay call state and live console fan-out."""

import asyncio
import json
import logging
import math
import os
import re
import time
from collections import deque
from contextlib import aclosing, suppress
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from uuid import uuid4

from anyio import CancelScope
from fastapi import WebSocket, WebSocketDisconnect

from .acceptance import answer_offer, cancel_text, offer_text, open_offer, vendor_number
from .audit import MAX_FRAME, WIRE_LIMIT, build_audit, redact_partial_prompt, redact_text, speaker_event, wire_record
from .db import elapsed_ms, encode
from .fleet import (
    COVERAGE, PIN_LOCKOUT_SECONDS, PIN_MAX_ATTEMPTS, REEFER_LIMIT_F, REEFER_SPECIALIST, UNITS, VENDOR_LABELS,
    VENDORS, DispatchState, cold_chain_breach, create_or_update_dispatch, deliver_sms, eligible_vendors,
    escalate_warm_handoff, find_nearest_vendors, lookup_unit_telemetry, merge_issues, plan_turn, protect_transcript,
    queue_sms_card, queue_sms_notice, record_sms_status, spoken_unit, verify_driver,
)
from .llm import StreamingLLM
from .redaction import mask_credentials
from .shift_summary import build_shift_summary, shift_start
from .telemetry import TurnTiming, voice_telemetry
from .twilio_security import CONSOLE_SUBPROTOCOL, valid_e164, valid_session_id

logger = logging.getLogger(__name__)

EMPTY_LOGS = {
    "activeTicket": None, "revisions": [], "smsLog": [], "toolCalls": [],
    "transcripts": [], "protocolEvents": [], "vendorOffers": [], "vendorMessages": [],
}
GREETINGS = {
    "en-US": "Yardline fleet dispatch. Say or enter your four-digit driver PIN, or tell me if this is an emergency.",
    "es-US": "Central de flota Yardline. Diga o marque su PIN de cuatro dígitos, o dígame si es una emergencia.",
}
# Twilio callbacks can be retried or overtake the send of the end frame.
TRANSFER_TRANSITIONS = {
    "announcing": {"bridging", "no_number", "answered", "completed", "unavailable"},
    "bridging": {"answered", "completed", "unavailable"},
    "answered": {"completed", "unavailable"},
}
ERROR_RECOVERIES = {
    "en-US": "Dispatch here—you broke up on the highway. Say that again, or key your four-digit driver PIN on the keypad.",
    "es-US": "Aquí la central—se cortó la señal en carretera. Repítame eso, o marque su PIN de cuatro dígitos en el teclado.",
}
ERROR_RECOVERY_COOLDOWN_S = 3.0
MAX_CONSECUTIVE_ERROR_RECOVERIES = 3
DEFAULT_SILENCE_REPROMPT_SEC = 14.0
MAX_CONSECUTIVE_SILENCE_REPROMPTS = 2
SILENCE_REPROMPTS = {
    "unverified": {
        "en-US": "Dispatch checking in. Are you still on the shoulder? Key in your four-digit driver PIN, or tell me if this is an emergency.",
        "es-US": "Aquí la central. ¿Sigue en el acotamiento? Marque su PIN de conductor de cuatro dígitos o dígame si es una emergencia.",
    },
    "verified": {
        "en-US": "Driver, are you still with me? Tell me your I-80 milepost, which way you're headed, and what broke down.",
        "es-US": "Conductor, ¿sigue en línea? Dígame en qué milla de la I-80 está, en qué dirección va y qué avería tiene.",
    },
    "ticket": {
        "en-US": "Your dispatch is logged. Do you need an update, a different vendor, or a supervisor?",
        "es-US": "Su despacho ya está registrado. ¿Necesita saber cómo va, cambiar de proveedor o hablar con un supervisor?",
    },
}
# How long after booking the driver's number may still be used to text a vendor's answer. Memory only.
REPLY_NUMBER_TTL_SECONDS = 2 * 60 * 60
# How a fault that needs a second unit is named aloud, in English and Spanish.
SERVICE_NAMES = {
    "tire": ("tire", "la llanta"), "tow": ("tow", "la grúa"), "mechanical": ("engine", "el motor"),
    "battery": ("battery", "la batería"), "reefer": ("reefer", "el refrigerador"),
}
# The browser simulator's namespace. Twilio issues CA... and VX... IDs, never this one.
SIM_ID = re.compile(r"SIM-[A-Za-z0-9_-]{1,60}")


def playback_seconds(text):
    """A generous estimate of how long the caller needs to hear `text` in a neural voice."""
    return len(text) / 13 + 1.2


@dataclass(frozen=True)
class Escalation:
    """Dispatch could not book a qualified vendor: say `spoken`, then transfer."""

    reason: str
    spoken: str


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
    # A phone call. Its opaque session alias is what "Watch Live Calls" shows, never the call SID.
    live_id: str | None = None
    # The caller's number masked to its last four digits; it outlives `number` for the shift brief.
    caller: str | None = None
    handoff: dict | None = None
    # announcing, bridging, answered, completed, unavailable, no_number, simulated or follow_up.
    handoff_status: str | None = None
    latency: dict = field(default_factory=dict)
    turn_timing: TurnTiming | None = field(default=None, repr=False)
    # When the speech already sent should have finished playing (time.monotonic()).
    audio_until: float = field(default=0.0, repr=False)
    transcript: list = field(default_factory=list)
    partial_prompt: str | None = field(default=None, repr=False)
    hint: str | None = None
    # The caller's setup frame named a language, so the driver profile must not override it.
    language_requested: bool = False
    digits: str = field(default="", repr=False)
    pending: dict = field(default_factory=dict)
    task: asyncio.Task | None = field(default=None, repr=False)
    # Redacted wire frames for the audit export, timed from the start of the call.
    started: float = field(default_factory=time.monotonic, repr=False)
    frames: deque = field(default_factory=lambda: deque(maxlen=WIRE_LIMIT), repr=False)
    frame_count: int = 0
    last_error_recovery_at: float = field(default=-1e9, repr=False)
    consecutive_error_recoveries: int = field(default=0, repr=False)
    consecutive_silence_reprompts: int = field(default=0, repr=False)
    silence_timer: asyncio.TimerHandle | None = field(default=None, repr=False)
    active_speakers: set[str] = field(default_factory=set, repr=False)
    agent_speaking_events: int = field(default=0, repr=False)
    agent_speaking_changed: asyncio.Event = field(default_factory=asyncio.Event, repr=False)


class LiveCallProtected(Exception):
    """Only the operator may reset a caller who reached Yardline on a Twilio socket."""


class ConsoleLiveHub:
    def __init__(self):
        self.listeners = {}
        self.sessions = {}
        # "Watch Live Calls" consoles follow the newest phone call, whatever its session ID.
        self.watchers = set()
        self.live = None

    def subscribe(self, session_id):
        queue = asyncio.Queue(maxsize=1)
        self.listeners.setdefault(session_id, set()).add(queue)
        return queue

    def unsubscribe(self, session_id, queue):
        self.listeners[session_id].discard(queue)
        if not self.listeners[session_id]:
            del self.listeners[session_id]

    def watch(self):
        queue = asyncio.Queue(maxsize=1)
        self.watchers.add(queue)
        return queue

    def unwatch(self, queue):
        self.watchers.discard(queue)

    def follow(self, call):
        """Points every watcher at `call`, or back to listening when it is None."""
        self.live = call
        self._signal(self.watchers)

    @staticmethod
    def _signal(queues):
        for queue in queues:
            if queue.empty():
                queue.put_nowait(None)

    def publish(self, session_ids):
        # Publish invalidation signals. Each console reads one coherent snapshot.
        for session_id in session_ids:
            self._signal(self.listeners.get(session_id, ()))

    def publish_call(self, call):
        self.publish(key for key, value in self.sessions.items() if value is call)
        if call is self.live:
            self._signal(self.watchers)


class Relay:
    def __init__(self, db, *, llm=None):
        self.db = db
        self.hub = ConsoleLiveHub()
        self.llm = llm or StreamingLLM()
        self.resetting = set()
        self.connections = {}
        # Consecutive failed PINs per caller hash; survives redials within this process.
        self.pin_guard = {}
        # Background texts, chained per caller so they leave in order.
        self.outbox = {}
        # Driver numbers that may still be texted a vendor's answer, with their expiry.
        self.reply_numbers = {}
        self.clock = time.time
        try:
            timeout = float(os.getenv("YARDLINE_SILENCE_REPROMPT_SEC", DEFAULT_SILENCE_REPROMPT_SEC))
        except ValueError:
            timeout = DEFAULT_SILENCE_REPROMPT_SEC
        self.silence_reprompt_sec = timeout if math.isfinite(timeout) and timeout >= 0 else DEFAULT_SILENCE_REPROMPT_SEC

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
        # Keypad digits never leave the server, not even part of a PIN: consoles get the count.
        state_dict["pin_digits_entered"] = len(call.digits) if call else 0
        registered = vendor_number() is not None
        offers = [{**offer, "replyCode": None if registered else offer["replyCode"]} for offer in logs["vendorOffers"]]
        return {
            "sessionId": session_id, "active": bool(call and call.active), "state": state_dict,
            "partialPrompt": call.partial_prompt if call else None,
            "unit": call.unit if call else None, "vendors": find_nearest_vendors(state.milepost)["vendors"],
            **logs, "vendorOffers": offers, "vendorPhoneRegistered": registered,
            "handoffPacket": call.handoff if call else None, "handoffStatus": call.handoff_status if call else None,
            "latency": call.latency if call else {}, "hmacVerified": bool(call and call.hmac_verified),
            "voiceTelemetry": voice_telemetry(logs, self.telemetry_source(call)),
        }

    @staticmethod
    def telemetry_source(call):
        return ("simulator" if call.simulated else "conversationRelay") if call else None

    def audit(self, session_id, *, version):
        call = self.hub.sessions.get(session_id)
        logs = self.db.dashboard(call.caller_hash, call.call_sid) if call else EMPTY_LOGS
        return build_audit(session_id, call, logs, version=version, llm_provider=self.llm.provider,
                           telemetry=voice_telemetry(logs, self.telemetry_source(call)))

    def shift_summary(self, *, version):
        now = datetime.now(timezone.utc)
        # Calls behind the live flag and caller mask. A call can sit under several session aliases.
        calls = {id(call): call for call in [*self.hub.sessions.values(), *self.connections.values()]}
        return build_shift_summary(self.db.shift_records(shift_start(now)), list(calls.values()),
                                   version=version, now=now)

    async def reset(self, session_id, *, operator=False):
        """Ends the caller's calls and deletes their records. Without the operator key, simulator callers only."""
        call = self.hub.sessions.get(session_id)
        if not call:
            return self.snapshot(session_id)
        caller_hash = call.caller_hash
        held = [*self.hub.sessions.values(), *self.connections.values()]
        if not operator and any(item.caller_hash == caller_hash and not item.simulated for item in held):
            raise LiveCallProtected
        self.resetting.add(caller_hash)
        self.reply_numbers.pop(caller_hash, None)
        aliases = [key for key, value in self.hub.sessions.items() if value.caller_hash == caller_hash]
        try:
            for key in aliases:
                del self.hub.sessions[key]
            calls = [item for item in self.connections.values() if item.caller_hash == caller_hash]
            for current in calls:
                current.active = False
                current.partial_prompt = None
                self.stop_silence_timer(current)
            for current in calls:
                await self.cancel(current)
                with suppress(RuntimeError, WebSocketDisconnect):
                    await current.ws.close(code=1000)
            pending = self.outbox.get(caller_hash)
            if pending:
                await asyncio.gather(pending, return_exceptions=True)
            self.db.reset_caller(caller_hash)
            self.pin_guard.pop(caller_hash, None)
        finally:
            self.resetting.discard(caller_hash)
            self.hub.publish(aliases)
            if self.hub.live and self.hub.live.caller_hash == caller_hash:
                self.hub.follow(None)
        return self.snapshot(session_id)

    async def console(self, ws, session_id):
        queue = self.hub.subscribe(session_id)
        try:
            await self._feed(ws, queue, lambda: self.snapshot(session_id))
        finally:
            self.hub.unsubscribe(session_id, queue)

    def live_message(self):
        """What "Watch Live Calls" shows: the newest phone call, or nothing while listening."""
        call = self.hub.live
        return {
            "type": "live", "snapshot": self.snapshot(call.live_id) if call else None,
            "caller": call.caller if call else None,
        }

    async def watch(self, ws):
        queue = self.hub.watch()
        try:
            await self._feed(ws, queue, self.live_message)
        finally:
            self.hub.unwatch(queue)

    async def _feed(self, ws, queue, message):
        """Sends `message()` now and after every signal on `queue` until the browser leaves."""
        # A browser that offers subprotocols drops the socket unless the server selects one.
        offered = ws.scope.get("subprotocols", [])
        await ws.accept(subprotocol=CONSOLE_SUBPROTOCOL if CONSOLE_SUBPROTOCOL in offered else None)
        receive = asyncio.create_task(ws.receive())
        update = asyncio.create_task(queue.get())
        try:
            await ws.send_json(message())
            while True:
                done, _ = await asyncio.wait((receive, update), return_when=asyncio.FIRST_COMPLETED)
                if receive in done:
                    if receive.result()["type"] == "websocket.disconnect":
                        break
                    receive = asyncio.create_task(ws.receive())
                if update in done:
                    await ws.send_json(message())
                    update = asyncio.create_task(queue.get())
        except WebSocketDisconnect:
            pass
        finally:
            for task in (receive, update):
                task.cancel()
            with CancelScope(shield=True):
                await asyncio.gather(receive, update, return_exceptions=True)

    def calls(self):
        return [*self.hub.sessions.values(), *self.connections.values()]

    def caller_call(self, caller_hash):
        """The caller's call on the line, or else their latest one."""
        found = [call for call in self.calls() if call.caller_hash == caller_hash]
        return next((call for call in found if call.active), found[-1] if found else None)

    def find_call(self, call_sid):
        return self.connections.get(call_sid) or next(
            (call for call in self.hub.sessions.values() if call.call_sid == call_sid), None)

    def set_handoff_status(self, call_sid, status):
        call = self.find_call(call_sid)
        if call and call.handoff and status in TRANSFER_TRANSITIONS.get(call.handoff_status, ()):
            call.handoff_status = status
            self.event(call, "transfer", status=status)
        return call

    def publish_caller(self, caller_hash):
        for call in {id(call): call for call in self.calls() if call.caller_hash == caller_hash}.values():
            self.hub.publish_call(call)

    def record_tool(self, caller_hash, call_sid, name, args, result):
        """A tool run outside a turn, such as after a vendor's reply."""
        status = "error" if result.get("error") else result.get("status", "ok")
        self.db.log_tool(caller_hash, call_sid, name, args, result, status, result["latencyMs"])
        call = self.caller_call(caller_hash)
        if call:
            call.state.toolCount += 1
        self.publish_caller(caller_hash)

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
        started = time.perf_counter()
        try:
            result = execute()
        finally:
            if call.turn_timing:
                call.turn_timing.record_tool(started)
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

    async def recover_from_error(self, call, code, reason, started):
        line = ERROR_RECOVERIES.get(call.state.language, ERROR_RECOVERIES["en-US"])
        self.event(call, "error_recovery", code=code, reason=reason, recoveryMs=elapsed_ms(started))
        await self.speak(call, line, started, deterministic=True)

    @staticmethod
    def stop_silence_timer(call):
        if call.silence_timer is not None:
            call.silence_timer.cancel()
            call.silence_timer = None

    def can_reprompt(self, call):
        return (
            call.active and call.handoff is None and not self.transfer_pending(call)
            and not call.active_speakers
            and call.partial_prompt is None and (call.task is None or call.task.done())
            and call.consecutive_silence_reprompts < MAX_CONSECUTIVE_SILENCE_REPROMPTS
        )

    def arm_silence_timer(self, call):
        if not self.silence_reprompt_sec or call.silence_timer is not None or not self.can_reprompt(call):
            return
        # The caller gets the full quiet interval after the queued reply finishes playing.
        delay = max(0.0, call.audio_until - time.monotonic()) + self.silence_reprompt_sec

        def expired():
            call.silence_timer = None
            self.check_in(call, "timer")

        call.silence_timer = asyncio.get_running_loop().call_later(delay, expired)

    def check_in(self, call, trigger):
        if not self.can_reprompt(call):
            return
        if trigger == "simulator":
            # The drill advances past estimated playback and the quiet interval.
            call.audio_until = 0
        self.start(call, self.idle_reprompt, call, trigger)

    async def idle_reprompt(self, call, trigger):
        if not call.active or call.handoff or call.partial_prompt is not None:
            return
        context = "unverified"
        if call.state.verified:
            ticket = self.db.ticket(call.caller_hash)
            context = "ticket" if ticket and ticket["unitId"] == call.state.unitId else "verified"
        language = call.state.language
        call.consecutive_silence_reprompts += 1
        self.event(call, "idle_reprompt", trigger=trigger, context=context, language=language,
                   consecutiveCount=call.consecutive_silence_reprompts)
        await self.speak(call, SILENCE_REPROMPTS[context][language], time.perf_counter(),
                         deterministic=True, idle_reprompt=True)

    def append(self, call, role, text, latency=None):
        index = len(call.transcript)
        self.db.transcript(call.caller_hash, call.call_sid, index, role, text, call.state.language, latency)
        entry = {"index": index, "role": role, "text": text, "interrupted_tail": "", "rolled_back": False}
        call.transcript.append(entry)
        return entry

    async def speak(self, call, text, started, *, deterministic=False, interruptible=True, idle_reprompt=False):
        timing = call.turn_timing
        call.audio_until = max(time.monotonic(), call.audio_until) + playback_seconds(text)
        first = True
        entry = None
        previous = None
        frames = 0
        # Keep a single token of lookahead so the final spoken token carries last=true.
        async with aclosing(self.llm.stream(text, call.state.language, deterministic=deterministic)) as stream:
            async def send(token, last):
                nonlocal first, entry, frames
                frame = {"type": "text", "token": token, "last": last}
                if first and call.simulated and idle_reprompt:
                    frame["idleReprompt"] = True
                if not interruptible:
                    frame.update(interruptible=False, preemptible=False)
                await self.send(call, frame)
                sent_ms = elapsed_ms(started) if first or last else None
                frames += 1
                if first:
                    call.latency["firstTokenMs"] = sent_ms
                    if timing:
                        timing.first_token_ms = sent_ms
                    entry = self.append(call, "assistant", "", sent_ms)
                    entry["input_turn_index"] = timing.turn_index if timing else None
                    first = False
                entry["text"] += token
                self.db.update_transcript(call.caller_hash, call.call_sid, entry["index"], entry["text"])
                if last:
                    call.latency["turnMs"] = sent_ms
                    if timing:
                        self.finish_turn(call, "completed", sent_ms)
                self.hub.publish_call(call)

            async for token in stream:
                if previous is not None:
                    await send(previous, False)
                previous = token
            if previous is not None:
                await send(previous, True)
                self.event(call, "text", token=entry["text"], last=True, frames=frames)

    async def cancel(self, call):
        self.stop_silence_timer(call)
        if call.task:
            task, call.task = call.task, None
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    def transfer_pending(self, call):
        """True while the handoff notice is still playing ahead of `end`."""
        return call.handoff is not None and call.task is not None and not call.task.done()

    async def interrupt(self, call, frame, *, received_at):
        if self.transfer_pending(call):
            # The notice is sent as non-interruptible. A stray report must not cut the transfer short.
            self.event(call, "interrupt_ignored")
            return
        await self.cancel(call)
        call.audio_until = 0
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
        rolled_back = entry is not None and not entry["rolled_back"]
        if rolled_back:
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
        if rolled_back:
            self.event(call, "barge_in_timing", turnIndex=entry.get("input_turn_index"),
                       bargeInCutoverMs=elapsed_ms(received_at))

    async def end_handoff(self, call):
        if not call.active:
            return
        packet = call.handoff
        frame = {"type": "end", "handoffData": encode(packet)}
        await call.ws.send_json(frame)
        self.record(call, "out", frame)
        call.active = False
        # Twilio dials the supervisor from here. The simulator has no phone leg to dial.
        dials = valid_e164(os.getenv("SUPERVISOR_TRANSFER_NUMBER"))
        if call.handoff_status == "announcing":
            call.handoff_status = "simulated" if call.simulated else "bridging" if dials else "no_number"
        self.event(call, "end", severity=packet["severity"], ticketId=packet["ticketId"])

    handoff_speaker_grace_ceiling_sec = 12.0

    async def wait_for_handoff_playback(self, call, events_before):
        now = time.monotonic()
        estimated = max(0.0, call.audio_until - now)
        if call.simulated:
            await asyncio.sleep(estimated)
            return

        # Twilio may start playback *after* the last token. Recheck both edges
        # against fixed deadlines so duplicate events cannot prolong the call.
        fallback = now + estimated
        ceiling = now + min(max(0.05, self.handoff_speaker_grace_ceiling_sec), estimated + 3.0)
        while call.active:
            speaking = "agentSpeaking" in call.active_speakers
            if not speaking and call.agent_speaking_events > events_before:
                return
            remaining = (ceiling if speaking else min(fallback, ceiling)) - time.monotonic()
            if remaining <= 0:
                return
            call.agent_speaking_changed.clear()
            try:
                async with asyncio.timeout(remaining):
                    await call.agent_speaking_changed.wait()
            except TimeoutError:
                # An "on" may have arrived in the same loop tick as the estimate.
                continue

    async def hand_off(self, call, ticket, reason, severity, spoken, started):
        """Escalates, speaks the whole notice, then returns the call to Twilio for the supervisor."""
        if not call.active or call.handoff is not None:
            return
        packet = self.tool(call, "escalate_warm_handoff", {
            "reason": reason, "severity": severity,
        }, lambda: escalate_warm_handoff(ticket, call.state, reason, severity))["handoffPacket"]
        call.handoff, call.handoff_status = packet, "announcing"
        events_before = call.agent_speaking_events
        call.partial_prompt = None
        call.digits = ""
        try:
            await self.speak(call, spoken, started, deterministic=True, interruptible=False)
            await self.wait_for_handoff_playback(call, events_before)
            await self.end_handoff(call)
        finally:
            # A cancelled announcement or failed send never reached the dial step.
            # Preserve a real callback if it overtook completion of the send.
            if call.handoff_status == "announcing":
                call.active = False
                call.handoff_status = "follow_up"
                self.hub.publish_call(call)

    # Texts and vendor offers. Nothing here makes a caller wait on Twilio.

    def deliver_later(self, caller_hash, work):
        """Runs `work()` in the background, after the caller's earlier texts."""
        previous = self.outbox.get(caller_hash)

        async def run():
            if previous:
                await asyncio.gather(previous, return_exceptions=True)
            await work()

        task = asyncio.create_task(run())
        self.outbox[caller_hash] = task
        task.add_done_callback(lambda done: self.outbox.get(caller_hash) is done and self.outbox.pop(caller_hash))

    async def drain(self):
        await asyncio.gather(*self.outbox.values(), return_exceptions=True)

    async def deliver(self, card, number):
        try:
            return await asyncio.to_thread(deliver_sms, self.db, card, number)
        except Exception:
            # Twilio errors can embed request URLs and numbers.
            logger.error("SMS delivery failed")
            record_sms_status(self.db, card["table"], card["rowId"], "sms_failed")
            return {**card, "status": "sms_failed"}

    def text_driver(self, caller_hash, call_sid, ticket, number):
        """Queues the revision's dispatch card. Returns the card with its status so far."""
        card = queue_sms_card(self.db, caller_hash, ticket, number)
        args = {"ticketId": ticket["ticketId"], "rev": ticket["rev"], "recipientRedacted": True}

        def log(result):
            self.record_tool(caller_hash, call_sid, "send_sms_dispatch_card", args, {
                "body": result["body"], "status": result["status"], "latencyMs": result["latencyMs"],
            })

        if card["status"] != "sending":
            log(card)
            return card

        async def send():
            result = await self.deliver(card, number)
            log(result)
            self.db.event(caller_hash, call_sid, "sms_status", ticketId=ticket["ticketId"], rev=ticket["rev"],
                          status=result["status"])
            self.publish_caller(caller_hash)

        self.deliver_later(caller_hash, send)
        self.publish_caller(caller_hash)
        return card

    def text_notice(self, caller_hash, ticket_id, rev, audience, kind, body, number):
        card = queue_sms_notice(self.db, caller_hash, ticket_id, rev, audience, kind, body, number)
        if card and card["status"] == "sending":
            async def send():
                await self.deliver(card, number)
                self.publish_caller(caller_hash)

            self.deliver_later(caller_hash, send)
        self.publish_caller(caller_hash)

    def offer_to_vendor(self, caller_hash, call_sid, ticket):
        """Offers a new revision and stands down every vendor whose offer it voids. Returns the voided offers."""
        offer, voided = open_offer(self.db, caller_hash, call_sid, ticket)
        number = vendor_number()
        for old in voided:
            self.db.event(caller_hash, call_sid, "vendor_superseded", ticketId=old["ticket_id"], rev=old["rev"],
                          vendorName=old["vendor_name"], was=old["status"], supersededByRev=ticket["rev"])
            self.text_notice(caller_hash, old["ticket_id"], old["rev"], "vendor", "cancel",
                             cancel_text(old["ticket_id"], old["rev"], ticket["rev"]), number)
        self.text_notice(caller_hash, ticket["ticketId"], ticket["rev"], "vendor", "offer",
                         offer_text(ticket, offer), number)
        return voided

    def driver_number(self, caller_hash):
        """The driver's number, while it may still be used to text a vendor's answer."""
        number, expires = self.reply_numbers.get(caller_hash, (None, 0))
        if number and time.monotonic() > expires:
            del self.reply_numbers[caller_hash]
            return None
        return number

    async def vendor_reply(self, offer_id, decision, eta_min, via):
        """Applies a vendor's answer from SMS or the simulator. Returns (outcome, offer)."""
        started = time.perf_counter()
        outcome, offer, ticket = answer_offer(self.db, offer_id, decision, eta_min, via)
        if offer is None:
            return outcome, None
        caller_hash, call_sid = offer["caller_hash"], offer["call_sid"]
        self.db.event(caller_hash, call_sid, "vendor_reply", ticketId=offer["ticket_id"], rev=offer["rev"],
                      vendorName=offer["vendor_name"], decision=decision, outcome=outcome, via=via)
        if ticket:
            self.record_tool(caller_hash, call_sid, "record_vendor_reply", {
                "ticketId": offer["ticket_id"], "rev": offer["rev"], "decision": decision, "via": via,
            }, {"status": outcome, "vendorName": offer["vendor_name"], "etaMin": ticket["etaMin"],
                "latencyMs": elapsed_ms(started)})
            if outcome == "accepted":
                self.text_notice(
                    caller_hash, ticket["ticketId"], ticket["rev"], "driver", "accepted",
                    f"YARDLINE {ticket['ticketId']} Rev {ticket['rev']}: {ticket['vendorName']} accepted. "
                    f"ETA {ticket['etaMin']} min.", self.driver_number(caller_hash),
                )
            else:
                await self.cascade(caller_hash, call_sid, ticket)
        self.publish_caller(caller_hash)
        return outcome, offer

    async def cascade(self, caller_hash, call_sid, ticket):
        """After a decline: the next qualified vendor, or a supervisor. A cold chain keeps its certification rule."""
        cold_chain = ticket.get("reeferAlarm", False) or cold_chain_breach(ticket.get("reeferTempF"))
        args = {"milepost": ticket["milepost"], "issueType": ticket["issueType"]}
        ranked = find_nearest_vendors(ticket["milepost"], ticket["issueType"])
        self.record_tool(caller_hash, call_sid, "find_nearest_vendors", args, ranked)
        eligible = eligible_vendors(ranked["vendors"], cold_chain=cold_chain, declined=ticket["declinedVendorIds"])
        if eligible:
            unit_id, vendor_id = ticket["unitId"], eligible[0]["vendorId"]
            booked = create_or_update_dispatch(
                self.db, caller_hash, unit_id, ticket["milepost"], ticket["direction"], ticket["issueType"],
                vendor_id, ticket["priority"], reefer_temp=ticket.get("reeferTempF"),
                reefer_alarm=ticket.get("reeferAlarm", False),
            )
            self.record_tool(caller_hash, call_sid, "create_or_update_dispatch",
                             {**args, "unitId": unit_id, "vendorId": vendor_id}, booked)
            self.offer_to_vendor(caller_hash, call_sid, booked)
            self.text_driver(caller_hash, call_sid, booked, self.driver_number(caller_hash))
            return
        reason = ("Cold-chain breach: no certified reefer technician left" if cold_chain
                  else "Every qualified vendor declined")
        self.text_notice(
            caller_hash, ticket["ticketId"], ticket["rev"], "driver", "declined",
            f"YARDLINE {ticket['ticketId']}: {ticket['vendorName']} declined and no other vendor qualifies. "
            "A supervisor has to take it.", self.driver_number(caller_hash),
        )
        call = self.caller_call(caller_hash)
        # Only the verified driver is transferred, never someone who has just redialed and not keyed a PIN.
        if call and call.active and call.state.unitId == ticket["unitId"] and not call.handoff:
            spoken = (
                f"{ticket['vendorName']} no puede atender y no queda otro proveedor. Le paso con el supervisor."
                if call.state.language == "es-US" else
                f"{ticket['vendorName']} declined and no other vendor qualifies. I'm passing you to the supervisor."
            )
            await self.cancel(call)
            self.start(call, self.hand_off, call, ticket, reason, "URGENT", spoken, time.perf_counter())
            return
        unit = UNITS[ticket["unitId"]]
        state = DispatchState(
            verified=True, unitId=ticket["unitId"], driverName=unit["driverName"], corridor=ticket["corridor"],
            milepost=ticket["milepost"], direction=ticket["direction"], issueType=ticket["issueType"],
            reeferTempF=ticket.get("reeferTempF"),
        )
        result = escalate_warm_handoff(ticket, state, reason, "URGENT")
        self.record_tool(caller_hash, call_sid, "escalate_warm_handoff",
                         {"reason": reason, "severity": "URGENT"}, result)
        # Keep the packet Twilio received: Dial fallback still needs its original severity after end.
        if call and not call.active and call.handoff is None:
            call.handoff, call.handoff_status = result["handoffPacket"], "follow_up"

    def finish_turn(self, call, outcome, total_ms):
        timing, call.turn_timing = call.turn_timing, None
        self.event(call, "turn_timing", **timing.sample(outcome, total_ms))

    async def turn(self, call, text, *, received_at, dtmf=None):
        call.turn_timing = TurnTiming(received_at, "speech" if dtmf is None else "keypad")
        outcome = "failed"
        try:
            await self.respond(call, text, received_at, dtmf=dtmf)
        except asyncio.CancelledError:
            outcome = "cancelled"
            raise
        finally:
            if call.turn_timing:
                self.finish_turn(call, outcome, elapsed_ms(received_at))

    async def respond(self, call, text, started, *, dtmf):
        state = call.state
        plan = plan_turn(text, state, dtmf=dtmf)
        await self.set_language(call, plan.language)
        spanish = state.language == "es-US"
        entry = self.append(call, "user", "[DTMF PIN]" if dtmf is not None else protect_transcript(text))
        call.turn_timing.turn_index = entry["index"]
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
                state.reeferAlarm = call.unit["reeferAlarm"]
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
            state.reeferAlarm = state.reeferAlarm or ticket.get("reeferAlarm", False)

        issue = plan.issue
        # An escalation adds to the known fault: smoke from the reefer keeps the blown tire on record.
        if issue and (plan.additive_issue or plan.handoff_reason) and state.issueType:
            issue = merge_issues(issue, state.issueType)
        corrections = {
            "milepost": plan.milepost, "direction": plan.direction, "issueType": issue,
            "vendorId": plan.vendor_id, "faster": plan.faster or None, "switchVendor": plan.switch_vendor or None,
            "reeferTempF": plan.reefer_temp, "reeferTech": plan.reefer_tech or None,
            "reeferAlarm": plan.reefer_alarm or None,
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
        state.reeferAlarm = state.reeferAlarm or changes.get("reeferAlarm", False)

        if plan.handoff_reason:
            if plan.severity == "EMERGENCY":
                response = (
                    "Si hay peligro inmediato, llame al 911. Voy a pasar el reporte al supervisor."
                    if spanish else "If there is immediate danger, call 911. I'm passing the report to the supervisor."
                )
            else:
                response = "Voy a pasar el reporte al supervisor." if spanish else "I'm passing the report to the supervisor."
            await self.hand_off(call, ticket, plan.handoff_reason, plan.severity, prefix + response, started)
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
            response = self.dispatch(call, ticket, changes, spanish)
            if isinstance(response, Escalation):
                await self.hand_off(call, ticket, response.reason, "URGENT", prefix + response.spoken, started)
                return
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

    def dispatch(self, call, old, changes, spanish):
        """Books the incident as it now stands. Returns what to say, or an Escalation."""
        state = call.state
        start, end = COVERAGE
        if not start <= state.milepost <= end:
            return (
                f"Esa milla está fuera del tramo {start} a {end}. ¿Puede confirmar su ubicación?"
                if spanish else f"That milepost is outside the {start} to {end} corridor. Can you confirm your location?"
            )
        warm = cold_chain_breach(state.reeferTempF)
        cold_chain = warm or state.reeferAlarm
        if cold_chain:
            # A warm load or a reefer alarm makes the reefer a fault, whatever else was reported.
            state.issueType = merge_issues(state.issueType, "reefer")
        args = {"milepost": state.milepost, "issueType": state.issueType}
        ranked = self.tool(call, "find_nearest_vendors", args, lambda: find_nearest_vendors(state.milepost, state.issueType))
        declined = old.get("declinedVendorIds", []) if old else []
        eligible = {vendor["vendorId"]: vendor for vendor in
                    eligible_vendors(ranked["vendors"], cold_chain=cold_chain, declined=declined)}
        if not eligible:
            if cold_chain:
                return Escalation("Cold-chain breach: no certified reefer technician in range", (
                    "No hay un técnico certificado disponible para esa milla y no voy a enviar uno sin certificar. "
                    "Le paso con el supervisor de cadena de frío."
                    if spanish else
                    "No certified reefer technician is available for that milepost, and I won't send an uncertified one. "
                    "I'm passing you to the cold-chain supervisor."
                ))
            if declined:
                return Escalation("Every qualified vendor declined", (
                    "No queda ningún proveedor disponible. Le paso con el supervisor."
                    if spanish else "No qualified vendor is left. I'm passing you to the supervisor."
                ))
            return (
                "Ningún proveedor cubre todos esos servicios. Pida un supervisor para coordinar la asistencia."
                if spanish else "No vendor covers all those services. Ask for a supervisor to coordinate assistance."
            )
        requested = changes.get("vendorId")
        certified = {key: vendor for key, vendor in eligible.items() if REEFER_SPECIALIST in vendor["services"]}
        # A spoken request for a reefer technician also narrows the choice.
        matches = certified if certified and state.reeferTech and not requested else eligible
        if requested and requested not in matches:
            if requested in declined:
                label = VENDOR_LABELS[requested]
                return f"{label} ya rechazó este trabajo." if spanish else f"{label} already declined this job."
            if cold_chain and REEFER_SPECIALIST not in VENDORS[requested]["services"]:
                if warm:
                    return (
                        f"Con la carga a {REEFER_LIMIT_F} grados o más solo envío un técnico certificado de refrigeración."
                        if spanish else
                        f"With cargo at {REEFER_LIMIT_F} degrees or more I only send a certified reefer technician."
                    )
                return (
                    "Con una alarma del refrigerador activa solo envío un técnico certificado de refrigeración."
                    if spanish else "With a reefer alarm active I only send a certified reefer technician."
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
        elif previous in matches and old["milepost"] == state.milepost:
            selected = previous
        else:
            # A new location is ranked afresh, so a closer vendor takes over.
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
            reefer_alarm=state.reeferAlarm,
        ))
        voided, card = [], None
        if ticket["changed"]:
            if call.number:
                self.reply_numbers[call.caller_hash] = (call.number, time.monotonic() + REPLY_NUMBER_TTL_SECONDS)
            voided = self.offer_to_vendor(call.caller_hash, call.call_sid, ticket)
            card = self.text_driver(call.caller_hash, call.call_sid, ticket, call.number)
        return self.confirmation(call, old, ticket, voided, card, spanish)

    def confirmation(self, call, old, ticket, voided, card, spanish):
        """The spoken dispatch. It never claims an acceptance or a delivery that hasn't happened."""
        state = call.state
        rev, selected = ticket["rev"], ticket["vendorId"]
        previous = old["vendorId"] if old else None
        lead = ""
        if ticket["changed"] and REEFER_SPECIALIST in VENDORS[selected]["services"]:
            degrees = state.reeferTempF
            if cold_chain_breach(degrees) and (selected != previous or degrees != old.get("reeferTempF")):
                lead = (f"La carga llegó a {degrees} grados y el límite es {REEFER_LIMIT_F}. " if spanish
                        else f"Cargo is at {degrees} degrees and the limit is {REEFER_LIMIT_F}. ")
                if selected != previous:
                    lead += "Envío un técnico certificado. " if spanish else "Sending a certified technician. "
            elif state.reeferAlarm and selected != previous:
                lead = ("Alarma del refrigerador activa: envío un técnico certificado. " if spanish
                        else "Reefer alarm active: sending a certified technician. ")
        identifier = f"{ticket['ticketId']}, {'revisión' if spanish else 'revision'} {rev}"
        location = f"{state.corridor}, {'milla' if spanish else 'milepost'} {state.milepost} {state.direction}"
        eta = f"{ticket['etaMin']} {'minutos' if spanish else 'minutes'}"
        if ticket.get("vendorStatus") == "accepted":
            standing = "confirmado por el proveedor" if spanish else "accepted by the vendor"
        elif any(offer["status"] == "accepted" and offer["vendor_id"] == selected for offer in voided):
            # The same vendor had said yes to the old job, not to this one.
            standing = "pendiente de nueva confirmación" if spanish else "pending their new acceptance"
        else:
            standing = "pendiente de su confirmación" if spanish else "pending their acceptance"
        response = (
            f"{lead}Reporte {identifier}. {ticket['vendorName']}, llegada estimada en {eta} a {location}, {standing}."
            if spanish else
            f"{lead}Dispatch {identifier}. {ticket['vendorName']}, estimated arrival in {eta} at {location}, {standing}."
        )
        if not ticket["changed"]:
            return response + (" El reporte sigue igual." if spanish else " The dispatch is unchanged.")
        if voided and voided[-1]["vendor_id"] != selected:
            old_rev, label = voided[-1]["rev"], VENDOR_LABELS[voided[-1]["vendor_id"]]
            response += (f" La revisión {old_rev} de {label} queda cancelada." if spanish
                         else f" {label}'s revision {old_rev} is cancelled.")
        if ticket["secondaryServices"]:
            names = [SERVICE_NAMES[service][spanish] for service in ticket["secondaryServices"]]
            joined = (" y " if spanish else " and ").join(names)
            response += (f" Falta otra unidad para {joined}, aún sin reservar." if spanish
                         else f" A second unit is still needed for the {joined}; it isn't booked yet.")
        if card["status"] == "simulated_sms":
            return response + (" La tarjeta está en la consola." if spanish else " The dispatch card is in the console.")
        return response + (" Le envío la tarjeta por mensaje." if spanish else " I'm texting you the dispatch card.")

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
        if call_sid in self.connections:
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
        # A WebRTC call has a "client:" identity, so only a phone call gets a live alias.
        phone = not simulated and number is not None and frame.get("callType") in (None, "PSTN")
        if phone:
            call.live_id = call.live_id or f"LIVE-{uuid4().hex[:20]}"
            aliases.add(call.live_id)
        requested = params.get("language")
        if isinstance(requested, str) and requested in GREETINGS and not call.transcript:
            call.state.language, call.language_requested = requested, True
        for alias in aliases:
            self.hub.sessions[alias] = call
        self.connections[call_sid] = call
        self.sync_pin(call)
        self.record(call, "in", frame)
        if phone:
            self.hub.follow(call)
        self.event(call, "setup", sessionId=mask_credentials(session_id), reconnected=call is previous)
        if not call.transcript:
            self.start(call, self.greet, call)
        else:
            self.arm_silence_timer(call)
        return call

    def start(self, call, handler, *args, **kwargs):
        if not call.active:
            return
        self.stop_silence_timer(call)

        async def run():
            try:
                await handler(*args, **kwargs)
            except WebSocketDisconnect:
                pass
            except Exception:
                # Provider and Twilio exceptions can embed request URLs or credentials.
                logger.error("ConversationRelay turn failed")
                self.event(call, "turn_error")
            finally:
                if call.task is asyncio.current_task():
                    call.task = None
                    self.arm_silence_timer(call)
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
                    received_at = time.perf_counter()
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
                if not call.active:
                    continue
                self.record(call, "in", frame)
                if call.handoff and kind in ("prompt", "dtmf", "interrupt"):
                    if kind == "interrupt":
                        self.event(call, "interrupt_ignored")
                    continue
                driver_input = kind in ("dtmf", "interrupt") or (kind == "prompt" and frame.get("last", True) is True)
                if driver_input:
                    self.stop_silence_timer(call)
                    call.consecutive_silence_reprompts = 0
                    if call.partial_prompt is not None:
                        call.partial_prompt = None
                        self.hub.publish_call(call)
                if kind == "prompt" and frame.get("last") is False:
                    utterance = frame.get("voicePrompt")
                    if isinstance(utterance, str) and utterance.strip():
                        self.stop_silence_timer(call)
                        call.partial_prompt = (redact_partial_prompt(utterance).strip() or None
                                               if len(utterance) <= MAX_FRAME else "[redacted]")
                        self.hub.publish_call(call)
                elif kind == "prompt" and driver_input:
                    utterance = frame.get("voicePrompt")
                    if isinstance(utterance, str) and utterance.strip():
                        call.consecutive_error_recoveries = 0
                        await self.cancel(call)
                        # The caller talking over a reply stops its playback.
                        call.audio_until = 0
                        lang = frame.get("lang")
                        self.event(call, "prompt", voicePrompt=protect_transcript(utterance[:8192]),
                                   lang=lang if isinstance(lang, str) and lang in GREETINGS else None, last=True)
                        self.start(call, self.turn, call, utterance[:8192], received_at=received_at)
                elif kind == "dtmf":
                    digit = frame.get("digit")
                    # Keys are PIN digits, so the record keeps only the fact of a press.
                    self.event(call, "dtmf", digit="•")
                    if digit == "*":
                        call.digits = ""
                    elif isinstance(digit, str) and len(digit) == 1 and digit in "0123456789":
                        call.digits += digit
                    if len(call.digits) == 4 or (digit == "#" and call.digits):
                        call.consecutive_error_recoveries = 0
                        pin, call.digits = call.digits, ""
                        await self.cancel(call)
                        self.start(call, self.turn, call, "", received_at=received_at, dtmf=pin)
                elif kind == "interrupt":
                    await self.interrupt(call, frame, received_at=received_at)
                elif not call.simulated and kind == "info" and (event := speaker_event(frame)):
                    speaker, value = event
                    if value == "on":
                        call.active_speakers.add(speaker)
                        self.stop_silence_timer(call)
                    else:
                        call.active_speakers.discard(speaker)
                    if speaker == "agentSpeaking":
                        if value == "on":
                            call.agent_speaking_events += 1
                        elif not call.handoff:
                            call.audio_until = 0.0
                        call.agent_speaking_changed.set()
                elif call.simulated and kind == "info" and frame.get("event") == "silence_timeout":
                    self.check_in(call, "simulator")
                elif kind == "error":
                    code = frame.get("code")
                    safe_code = code if type(code) is int else None
                    raw_desc = str(frame.get("description") or "line glitch")
                    safe_desc = mask_credentials(redact_text(raw_desc))[:120]
                    self.event(call, "error", code=safe_code, description=safe_desc)
                    now_mono = time.monotonic()
                    can_recover = (
                        not call.handoff
                        and not self.transfer_pending(call)
                        and (now_mono - call.last_error_recovery_at) >= ERROR_RECOVERY_COOLDOWN_S
                        and call.consecutive_error_recoveries < MAX_CONSECUTIVE_ERROR_RECOVERIES
                    )
                    if can_recover:
                        call.last_error_recovery_at = now_mono
                        call.consecutive_error_recoveries += 1
                        await self.cancel(call)
                        call.audio_until = 0
                        self.start(call, self.recover_from_error, call, safe_code, safe_desc, received_at)
                self.arm_silence_timer(call)
        except WebSocketDisconnect:
            pass
        finally:
            if call:
                call.active = False
                call.partial_prompt = None
                call.active_speakers.clear()
                call.audio_until = 0.0
                with CancelScope(shield=True):
                    await self.cancel(call)
                call.number = None
                call.digits = ""
                self.connections.pop(call.call_sid, None)
                if any(value is call for value in self.hub.sessions.values()):
                    self.event(call, "disconnect")
