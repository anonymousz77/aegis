from __future__ import annotations

from pathlib import Path

from aegis_ml.export import PART_LEN, split_parts
from aegis_ml.mine.extract import is_lockfile, is_text_candidate, line_starts, read_text, seed_for
from aegis_ml.negtypes import negative_type


def test_lockfile_and_text_detection() -> None:
    assert is_lockfile("package-lock.json") and is_lockfile("Cargo.lock") and is_lockfile("go.sum")
    assert not is_lockfile("package.json")
    assert is_text_candidate(Path("src/app.ts"))
    assert is_text_candidate(Path("Dockerfile"))
    assert is_text_candidate(Path(".env.local"))
    assert not is_text_candidate(Path("logo.png"))


def test_read_text_rejects_binary_empty_and_oversize(tmp_path: Path) -> None:
    (tmp_path / "bin.dat").write_bytes(b"abc\x00def")
    (tmp_path / "empty.txt").write_bytes(b"")
    (tmp_path / "big.txt").write_bytes(b"a" * 2000)
    (tmp_path / "ok.txt").write_bytes(b"hello\n")
    (tmp_path / "latin.txt").write_bytes(b"caf\xe9")
    assert read_text(tmp_path / "bin.dat", 10_000) is None
    assert read_text(tmp_path / "empty.txt", 10_000) is None
    assert read_text(tmp_path / "big.txt", 1000) is None
    assert read_text(tmp_path / "latin.txt", 1000) is None
    assert read_text(tmp_path / "ok.txt", 1000) == "hello\n"


def test_line_starts_and_seed() -> None:
    assert list(line_starts("a\nbc\n\nd")) == [0, 2, 5, 6]
    assert seed_for("a/b") == seed_for("a/b") != seed_for("a/c")


def test_negative_types() -> None:
    assert negative_type("123e4567-e89b-42d3-a456-426614174000") == "uuid"
    assert negative_type("sha512-" + "A" * 86 + "==") == "integrity"
    assert negative_type("a" * 40) == "hex_digest"
    assert negative_type("abc123" * 3) == "hex_other"
    assert negative_type("./node_modules/foo/bar.js") == "url_or_path"
    assert negative_type("1.2.3-beta.1") == "version"
    assert negative_type("someLongIdentifierName") == "identifier"
    assert negative_type("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3") == "base64_blob"


def test_split_parts_never_keeps_a_secret_contiguous() -> None:
    text = 'KEY="0123456789abcdefghijKLMNOP"\nother = 1\n'
    s = text.index("0123")
    e = s + 26
    parts = split_parts(text, [(s, e)])
    assert "".join(parts) == text
    assert all(len(p) <= PART_LEN for p in parts if s <= text.find(p) < e)
    assert not any("0123456789abcdefghijKLMNOP"[: PART_LEN + 1] in p for p in parts)


def test_inside_rejects_paths_that_escape_the_root(tmp_path: Path) -> None:
    from aegis_ml.mine.extract import inside

    root = tmp_path / "repo"
    (root / "src").mkdir(parents=True)
    (root / "src" / "a.py").write_bytes(b"x = 1\n")
    (tmp_path / "outside.txt").write_bytes(b"secret\n")
    assert inside(root, root / "src" / "a.py")
    assert not inside(root, root / ".." / "outside.txt")


def test_export_refuses_a_model_that_was_changed_or_not_evaluated(tmp_path: Path, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    import hashlib
    import pickle

    import pytest

    from aegis_ml.export import load_pickled_model

    monkeypatch.setenv("AEGIS_DATA_DIR", str(tmp_path))
    models = tmp_path / "models"
    models.mkdir()
    blob = pickle.dumps({"ok": True})
    (models / "agnostic__hgb.pkl").write_bytes(blob)
    (models / "agnostic__hgb.pkl.sha256").write_text(hashlib.sha256(blob).hexdigest(), encoding="ascii")
    evaluated = hashlib.sha256(blob).hexdigest()
    assert load_pickled_model("agnostic", "hgb", evaluated) == {"ok": True}
    with pytest.raises(SystemExit, match="newer than metrics.json"):
        load_pickled_model("agnostic", "hgb", "0" * 64)
    (models / "agnostic__hgb.pkl").write_bytes(pickle.dumps({"ok": False}))
    with pytest.raises(SystemExit, match="SHA-256"):
        load_pickled_model("agnostic", "hgb", evaluated)


def test_negative_type_is_linear_time_on_adversarial_tokens() -> None:
    import time

    for tok in ("a" * 511 + "=", "ab" * 255 + "!", "Ab" * 255 + "/"):
        t = time.perf_counter()
        negative_type(tok)
        assert time.perf_counter() - t < 0.05, tok[:8]
    assert negative_type("someLongIdentifierName") == "identifier"
    assert negative_type("snake_case_name") == "identifier"
