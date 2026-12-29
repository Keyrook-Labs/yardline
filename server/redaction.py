"""Masking shared by the live console filter (fleet.py) and the audit export (audit.py).

An invisible character hides nothing: every rule also matches across it, and it is dropped afterwards.
"""

import os
import re

PIN_MASK = "••••"
SECRET_VARS = (
    "TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SECRET", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY", "CONSOLE_API_KEY", "OUTBOUND_API_KEY",
)
# Code points that render as nothing: controls other than tabs and line breaks, Unicode format characters
# (zero-width space, soft hyphen, byte order mark, bidi marks, tags) and the other default-ignorables.
INVISIBLE = re.compile(
    r"[\x00-\x08\x0e-\x1f\x7f-\x9f\u00ad\u034f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u115f\u1160"
    r"\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0"
    r"\ufff0-\ufffb\U000110bd\U000110cd\U00013430-\U0001343f\U0001bca0-\U0001bca3\U0001d173-\U0001d17a"
    r"\U000e0000-\U000e0fff]"
)
# More of the same token, hidden behind invisible characters.
HIDDEN_TAIL = re.compile(f"(?:{INVISIBLE.pattern})+[A-Za-z0-9]")
# No-break, thin and ideographic spaces read as a space, so they must separate digits like one.
ODD_SPACE = re.compile(r"[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]")
# Each SPLIT_ pattern is used on text with its invisible characters taken out. That can glue a word, or a
# second number, onto a match, so none of them lets a neighboring letter excuse it.
CREDENTIAL_SHAPES = (
    r"(?:"
    r"(AC|SK|CA)(?=[A-Za-z]{0,64}[0-9])[A-Za-z0-9]{16,}"  # Twilio account, API key and call SIDs
    r"|(sk-)[A-Za-z0-9_-]{8,}"  # OpenAI and Anthropic keys
    r"|(AIza)[A-Za-z0-9_-]{20,}"  # Google API keys
    # JWTs such as Voice SDK tokens. Bounded segments keep hostile input from going quadratic.
    r"|eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{4,1024}"
    r")"
)
SPLIT_CREDENTIAL = re.compile(CREDENTIAL_SHAPES)
CREDENTIAL = re.compile(r"(?<![A-Za-z0-9])" + CREDENTIAL_SHAPES)
SPLIT_BEARER = re.compile(r"(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}", re.I)
BEARER = re.compile(r"\b" + SPLIT_BEARER.pattern, re.I)


def visible(text):
    """`text` as a reader sees it."""
    return ODD_SPACE.sub(" ", INVISIBLE.sub("", text))


def _rewrite(pattern, replace, reading, at, text):
    """Applies matches found in `reading` to `text`. `at[i]` is where reading[i] sits in `text`."""
    pieces, done = [], 0
    for match in pattern.finditer(reading):
        pieces += text[done:at[match.start()]], match.expand(replace) if isinstance(replace, str) else replace(match)
        done = at[match.end() - 1] + 1
    return "".join(pieces) + text[done:]


def across(pattern, replace, text):
    """pattern.sub() as if `text` had no invisible characters. Those outside a match stay where they are."""
    if not INVISIBLE.search(text):
        return text
    at = [index for index, char in enumerate(text) if not INVISIBLE.match(char)]
    return _rewrite(pattern, replace, "".join(text[index] for index in at), at, text)


def spaced(pattern, replace, text):
    """pattern.sub() with each invisible character read as a space, so it can stand in for one:
    "four\\u200beight". Characters outside a match stay where they are."""
    if not INVISIBLE.search(text):
        return text
    return _rewrite(pattern, replace, INVISIBLE.sub(" ", text), range(len(text)), text)


def mask(pattern, replace, text, *, split=None):
    """One rule over the three readings of invisible characters: as nothing, as spaces, and as typed.
    So one of them can neither hide a match nor cost one."""
    text = spaced(pattern, replace, across(split or pattern, replace, text))
    return pattern.sub(replace, text)


def mask_credentials(text):
    for name in SECRET_VARS:
        secret = visible(os.getenv(name, ""))
        if len(secret) >= 8:
            text = mask(re.compile(re.escape(secret)), lambda _: "[redacted secret]", text)
    text = mask(BEARER, lambda match: f"{match[1]} [redacted]", text, split=SPLIT_BEARER)

    def keep_prefix(match):
        prefix = match[1] or match[2] or match[3]
        return prefix + PIN_MASK if prefix else "[redacted token]"

    return mask(CREDENTIAL, keep_prefix, text, split=SPLIT_CREDENTIAL)
