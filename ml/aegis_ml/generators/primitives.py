"""Character sets, random strings and checksums shared by the format generators."""

from __future__ import annotations

import base64
import random
import string
import zlib

DIGITS = string.digits
LOWER = string.ascii_lowercase
UPPER = string.ascii_uppercase
ALNUM = DIGITS + UPPER + LOWER
# GitHub's and npm's checksum alphabet: digits, then upper case, then lower case.
BASE62 = DIGITS + UPPER + LOWER
HEX_LOWER = "0123456789abcdef"
HEX_UPPER = "0123456789ABCDEF"
BASE64 = UPPER + LOWER + DIGITS + "+/"
BASE64URL = UPPER + LOWER + DIGITS + "-_"
BASE32 = UPPER + "234567"
LETTERS = UPPER + LOWER


def rand(rng: random.Random, alphabet: str, n: int) -> str:
    return "".join(rng.choice(alphabet) for _ in range(n))


def digits(rng: random.Random, n: int, *, leading_nonzero: bool = True) -> str:
    if n <= 0:
        return ""
    first = rng.choice("123456789") if leading_nonzero else rng.choice(DIGITS)
    return first + rand(rng, DIGITS, n - 1)


def b64(data: bytes, *, url: bool = False, pad: bool = True) -> str:
    out = (base64.urlsafe_b64encode(data) if url else base64.b64encode(data)).decode("ascii")
    return out if pad else out.rstrip("=")


def random_bytes(rng: random.Random, n: int) -> bytes:
    return bytes(rng.getrandbits(8) for _ in range(n))


def base62_encode(value: int, width: int) -> str:
    """Base62 with the digits-upper-lower alphabet, left-padded with '0' to `width`."""
    if value < 0:
        raise ValueError("value must be non-negative")
    chars: list[str] = []
    while value:
        value, r = divmod(value, 62)
        chars.append(BASE62[r])
    s = "".join(reversed(chars)) or "0"
    if len(s) > width:
        raise ValueError(f"{value} does not fit in {width} base62 digits")
    return s.rjust(width, "0")


def crc32_base62(body: str) -> str:
    """Checksum suffix used by GitHub (ghp_/gho_/ghu_/ghs_/ghr_) and npm (npm_) tokens:
    CRC32 of the random part, base62-encoded and left-padded to 6 characters."""
    return base62_encode(zlib.crc32(body.encode("ascii")) & 0xFFFFFFFF, 6)


def checksummed_token(rng: random.Random, prefix: str, body_len: int = 30) -> str:
    body = rand(rng, BASE62, body_len)
    return f"{prefix}{body}{crc32_base62(body)}"


def verify_checksummed_token(token: str, prefix: str) -> bool:
    if not token.startswith(prefix):
        return False
    rest = token[len(prefix) :]
    if len(rest) < 7:
        return False
    body, check = rest[:-6], rest[-6:]
    return crc32_base62(body) == check


def uuid4(rng: random.Random, *, upper: bool = False) -> str:
    h = rand(rng, HEX_LOWER, 32)
    # version 4 and RFC 4122 variant bits, like uuid.uuid4()
    h = h[:12] + "4" + h[13:16] + rng.choice("89ab") + h[17:]
    s = f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"
    return s.upper() if upper else s
