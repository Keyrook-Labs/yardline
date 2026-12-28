"""Twilio request validation and credentials."""

import hmac
import os
import re
from urllib.parse import urlsplit, urlunsplit

from twilio.http.http_client import TwilioHttpClient
from twilio.jwt.access_token import AccessToken
from twilio.jwt.access_token.grants import VoiceGrant
from twilio.request_validator import RequestValidator
from twilio.rest import Client


def valid_e164(value):
    return isinstance(value, str) and re.fullmatch(r"\+[1-9][0-9]{1,14}", value) is not None


def valid_session_id(value):
    return isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", value) is not None


def env_enabled(name):
    return os.getenv(name, "").lower() in {"1", "true", "yes", "on"}


# Browsers cannot set headers on a WebSocket upgrade, so a key may ride in a subprotocol.
KEY_SUBPROTOCOLS = ("auth.", "yardkey.")
CONSOLE_SUBPROTOCOL = "yardline"


def check_key(connection, env_name, header, *, required=False):
    key = os.getenv(env_name, "")
    if not key:
        return not required
    provided = connection.headers.get(header, "")
    if not provided and connection.headers.get("authorization", "").lower().startswith("bearer "):
        provided = connection.headers["authorization"][7:]
    if not provided and connection.scope.get("type") == "websocket":
        provided = next((value.split(".", 1)[1] for value in connection.scope.get("subprotocols", [])
                         if value.startswith(KEY_SUBPROTOCOLS)), "")
    return hmac.compare_digest(key.encode(), provided.encode())


def public_url(connection, *, websocket=False, path=None):
    base = os.getenv("PUBLIC_BASE_URL", "").strip().rstrip("/")
    if base:
        parts = urlsplit(base)
        scheme = "wss" if websocket else parts.scheme
        # The configured external prefix may be stripped by the reverse proxy.
        prefix = parts.path.rstrip("/")
        request_path = path or connection.scope.get("raw_path", connection.url.path.encode()).decode("ascii")
        external_path = request_path if not path and request_path.startswith(prefix + "/") else prefix + request_path
        query = "" if path else connection.scope.get("query_string", b"").decode("ascii")
        return urlunsplit((scheme, parts.netloc, external_path, query, ""))
    url = connection.url
    scheme = ("wss" if url.scheme in {"https", "wss"} else "ws") if websocket else url.scheme
    raw_path = connection.scope.get("raw_path", url.path.encode()).decode("ascii")
    query = "" if path else connection.scope.get("query_string", b"").decode("ascii")
    return urlunsplit((scheme, url.netloc, path or raw_path, query, ""))


def validate_twilio_signature(url, params, signature, auth_token):
    if not auth_token or not signature or not signature.isascii():
        return False
    validator = RequestValidator(auth_token)
    # Also accept an exact explicit port, in addition to the SDK's normalized URLs.
    return hmac.compare_digest(validator.compute_signature(url, params), signature) or validator.validate(
        url, params, signature
    )


def signature_required():
    """True when Twilio webhooks and relay upgrades must carry a valid X-Twilio-Signature."""
    mode = os.getenv("ENFORCE_TWILIO_SIGNATURE", "auto").lower()
    return mode not in {"0", "false", "no", "off"} and (mode != "auto" or bool(os.getenv("TWILIO_AUTH_TOKEN")))


def authorized_twilio(connection, params=None, *, websocket=False):
    token = os.getenv("TWILIO_AUTH_TOKEN", "")
    if not signature_required():
        return True
    url = public_url(connection, websocket=websocket)
    signature = connection.headers.get("X-Twilio-Signature")
    if validate_twilio_signature(url, params, signature, token):
        return True
    # Twilio documents a trailing-slash variant for signed WSS handshakes.
    if websocket:
        parts = urlsplit(url)
        if not parts.path.endswith("/"):
            url = urlunsplit(parts._replace(path=parts.path + "/"))
            return validate_twilio_signature(url, params, signature, token)
    return False


def mint_voice_token(identity, ttl=900):
    names = ("TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "TWILIO_TWIML_APP_SID")
    sid, key, secret, app_sid = (os.getenv(name) for name in names)
    if not all((sid, key, secret, app_sid)):
        return None
    token = AccessToken(sid, key, secret, identity=identity, ttl=ttl)
    token.add_grant(VoiceGrant(outgoing_application_sid=app_sid, incoming_allow=False))
    return token.to_jwt()


def twilio_client():
    sid = os.getenv("TWILIO_ACCOUNT_SID")
    auth = os.getenv("TWILIO_AUTH_TOKEN")
    number = os.getenv("TWILIO_PHONE_NUMBER")
    if sid and auth and valid_e164(number):
        return Client(sid, auth, http_client=TwilioHttpClient(timeout=5)), number
    return None, None
