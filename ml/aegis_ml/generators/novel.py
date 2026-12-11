"""Procedural "novel vendor" credential formats.

Real providers keep inventing token formats. To teach the classifier what a
credential looks like *structurally* rather than which vendors exist, this
module samples whole format specifications (prefix, separators, environment
marker, body alphabet and length, optional checksum and segments) and then
draws tokens from them. Used for training augmentation (ablation c) and as an
evaluation family of never-seen vendors.

Prefixes are rejected when they collide with a known provider prefix, so the
augmentation can never leak a held-out family's literal prefix.
"""

from __future__ import annotations

import random
from dataclasses import dataclass

from aegis_ml.generators.formats import Secret
from aegis_ml.generators.primitives import (
    BASE32,
    BASE62,
    BASE64URL,
    HEX_LOWER,
    HEX_UPPER,
    LOWER,
    UPPER,
    crc32_base62,
    rand,
)

# Literal prefixes of the real formats in formats.py (lower-cased); novel vendors must avoid them.
KNOWN_PREFIXES = {
    "akia",
    "asia",
    "amzn",
    "ghp",
    "gho",
    "ghu",
    "ghs",
    "ghr",
    "github",
    "glpat",
    "glrt",
    "atbb",
    "xoxb",
    "xoxp",
    "xapp",
    "sk",
    "rk",
    "whsec",
    "eaaa",
    "sq0csp",
    "shpat",
    "shpca",
    "shppa",
    "shpss",
    "access",
    "aiza",
    "gocspx",
    "ya29",
    "aaaa",
    "hf",
    "r8",
    "gsk",
    "sg",
    "key",
    "xkeysib",
    "npm",
    "pypi",
    "dckr",
    "hvs",
    "dop",
    "lin",
    "sntryu",
    "nrak",
    "dp",
    "glsa",
    "hrku",
    "pk",
}

_ENV_MARKERS = [
    "live",
    "test",
    "prod",
    "sandbox",
    "pat",
    "api",
    "key",
    "secret",
    "tok",
    "svc",
    "app",
    "usr",
    "v1",
    "v2",
]
_ALPHABETS = {
    "base62": BASE62,
    "alnum_lower": LOWER + "0123456789",
    "alnum_upper": UPPER + "0123456789",
    "hex_lower": HEX_LOWER,
    "hex_upper": HEX_UPPER,
    "base64url": BASE64URL,
    "base32": BASE32,
}


@dataclass(frozen=True)
class NovelSpec:
    prefix: str
    sep: str
    env: str | None
    alphabet: str
    body_len: int
    checksum: bool
    segments: int
    upper_prefix: bool

    def sample(self, rng: random.Random) -> Secret:
        alphabet = _ALPHABETS[self.alphabet]
        head = self.prefix.upper() if self.upper_prefix else self.prefix
        head += self.sep
        if self.env:
            head += self.env + self.sep
        if self.segments > 1:
            sizes = _split_len(rng, self.body_len, self.segments)
            body = self.sep.join(rand(rng, alphabet, n) for n in sizes)
        else:
            body = rand(rng, alphabet, self.body_len)
        if self.checksum:
            body += crc32_base62(body)
        return Secret.whole(head + body)


def _split_len(rng: random.Random, total: int, parts: int) -> list[int]:
    cuts = sorted(rng.sample(range(4, total - 3), parts - 1)) if total > 8 + parts else []
    if len(cuts) != parts - 1:
        base = total // parts
        return [base] * (parts - 1) + [total - base * (parts - 1)]
    bounds = [0, *cuts, total]
    return [bounds[i + 1] - bounds[i] for i in range(parts)]


def sample_spec(rng: random.Random) -> NovelSpec:
    while True:
        prefix = rand(rng, LOWER, rng.randint(2, 7))
        if prefix not in KNOWN_PREFIXES and not any(
            prefix.startswith(k) or k.startswith(prefix) for k in KNOWN_PREFIXES
        ):
            break
    return NovelSpec(
        prefix=prefix,
        sep=rng.choice(["_", "_", "-", "."]),
        env=rng.choice(_ENV_MARKERS) if rng.random() < 0.45 else None,
        alphabet=rng.choice(list(_ALPHABETS)),
        body_len=rng.randint(20, 64),
        checksum=rng.random() < 0.25,
        segments=1 if rng.random() < 0.8 else rng.randint(2, 3),
        upper_prefix=rng.random() < 0.15,
    )


def novel_vendor_tokens(rng: random.Random, n_vendors: int, per_vendor: int) -> list[tuple[NovelSpec, Secret]]:
    out: list[tuple[NovelSpec, Secret]] = []
    for _ in range(n_vendors):
        spec = sample_spec(rng)
        out.extend((spec, spec.sample(rng)) for _ in range(per_vendor))
    return out


__all__ = ["KNOWN_PREFIXES", "NovelSpec", "sample_spec", "novel_vendor_tokens"]
