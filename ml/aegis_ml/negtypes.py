"""Coarse token types for reporting what the mined hard negatives are made of."""

from __future__ import annotations

import re

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_HEX = re.compile(r"^[0-9a-fA-F]+$")
_INTEGRITY = re.compile(r"^(sha(1|256|384|512)|md5)-[A-Za-z0-9+/=]+$")
_B64 = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")
_JWT = re.compile(r"^ey[A-Za-z0-9_-]+\.ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$")
_VERSION = re.compile(r"^v?\d+(\.\d+){1,3}([-+][\w.]+)?$")
# Every repetition must start with an upper-case letter or a separator, so a run of
# lower-case letters can be split only one way (no catastrophic backtracking).
_WORDY = re.compile(r"^[A-Za-z][a-z]+(?:[_.\-/]?[A-Z][a-z]+|[_.\-/][a-z]+)+[0-9]*$")

TYPES = (
    "uuid",
    "integrity",
    "hex_digest",
    "hex_other",
    "jwt_like",
    "base64_blob",
    "url_or_path",
    "version",
    "identifier",
    "other",
)


def negative_type(token: str) -> str:
    if _UUID.match(token):
        return "uuid"
    if _INTEGRITY.match(token):
        return "integrity"
    if _HEX.match(token):
        return "hex_digest" if len(token) in (32, 40, 56, 64, 96, 128) else "hex_other"
    if _JWT.match(token):
        return "jwt_like"
    if "/" in token and (token.startswith(("/", "./", "../", "//")) or token.count("/") >= 2) and not _B64.match(token):
        return "url_or_path"
    if _VERSION.match(token):
        return "version"
    if _WORDY.match(token):
        return "identifier"
    if len(token) >= 32 and _B64.match(token) and any(c.isdigit() for c in token):
        return "base64_blob"
    return "other"
