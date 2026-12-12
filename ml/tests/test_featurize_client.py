"""Offsets cross the Python/Node boundary in different units: Python indexes
strings by code point, JavaScript by UTF-16 code unit. The client converts."""

from __future__ import annotations

import random

from aegis_ml.featurize_client import OffsetMap


def u16_len(s: str) -> int:
    return len(s.encode("utf-16-le")) // 2


def test_identity_for_bmp_text() -> None:
    m = OffsetMap.build("plain ascii and é and 中文")
    assert m is None


def test_astral_characters_shift_offsets() -> None:
    text = "a😀b🎉c"
    m = OffsetMap.build(text)
    assert m is not None
    # code points: a=0 😀=1 b=2 🎉=3 c=4 ; UTF-16: a=0 😀=1,2 b=3 🎉=4,5 c=6
    assert [m.to_u16(i) for i in range(6)] == [0, 1, 3, 4, 6, 7]
    assert [m.to_cp(u) for u in (0, 1, 3, 4, 6, 7)] == [0, 1, 2, 3, 4, 5]


def test_round_trip_matches_utf16_slicing() -> None:
    rng = random.Random(7)
    alphabet = ["a", "Z", "\n", "é", "中", "\U0001f600", "\U0001d538", "\U0010fffd"]
    for _ in range(500):
        text = "".join(rng.choice(alphabet) for _ in range(rng.randint(0, 40)))
        m = OffsetMap.build(text)
        for cp in range(len(text) + 1):
            u16 = m.to_u16(cp) if m else cp
            assert u16 == u16_len(text[:cp])
            assert (m.to_cp(u16) if m else u16) == cp
