from __future__ import annotations

import random
from collections import Counter

import pytest

from aegis_ml.generators import FORMATS, FORMATS_BY_NAME
from aegis_ml.inject import (
    IDENT_MIX,
    NO_IDENT,
    STYLE_OF_LANG,
    TEMPLATE_SPLIT,
    TEMPLATES,
    WITH_IDENT,
    _words_to_case,
    choose_ident_kind,
    host_path_is_test,
    insert_into_file,
    make_identifier,
    render_template,
    snippet,
)

LANGS = sorted(WITH_IDENT)


def test_language_tables_are_complete() -> None:
    assert set(WITH_IDENT) == set(NO_IDENT) == set(STYLE_OF_LANG)


@pytest.mark.parametrize("lang", LANGS)
def test_snippet_span_is_exact_for_every_format(lang: str) -> None:
    rng = random.Random(hash(lang) & 0xFFFF)
    for fmt in FORMATS:
        for _ in range(5):
            s = fmt.gen(rng)
            p, kind = snippet(rng, lang, fmt, s)
            assert p.text[p.start : p.end] == s.secret
            assert kind in {"credential", "neutral", "none"}
            assert "{v}" not in p.text and "{i}" not in p.text and "{I}" not in p.text


def test_insert_into_file_keeps_original_lines_and_span() -> None:
    rng = random.Random(11)
    original = "import os\n\n\ndef handler(event):\n    data = event['body']\n    return data\n"
    for fmt in FORMATS[:20]:
        s = fmt.gen(rng)
        text, a, b, _ = insert_into_file(rng, original, ".py", fmt, s)
        assert text[a:b] == s.secret
        for line in original.splitlines():
            assert line in text.splitlines()


def test_insert_uses_the_indentation_of_the_following_line() -> None:
    rng = random.Random(0)
    src = "\n".join(["    x = 1"] * 50)
    for _ in range(20):
        s = FORMATS_BY_NAME["github_pat"].gen(rng)
        text, a, _b, _ = insert_into_file(rng, src, ".py", FORMATS_BY_NAME["github_pat"], s)
        line = text[text.rfind("\n", 0, a) + 1 : text.find("\n", a)]
        assert line.startswith("    ")


@pytest.mark.parametrize("name", sorted(TEMPLATES))
def test_templates_place_the_secret_exactly(name: str) -> None:
    rng = random.Random(len(name))
    for fmt in FORMATS:
        s = fmt.gen(rng)
        path, text, a, b, kind = render_template(rng, name, fmt, s)
        assert text[a:b] == s.secret
        assert kind in {"credential", "neutral"}
        assert path


def test_template_kinds_are_partitioned_across_all_splits() -> None:
    assert set(TEMPLATE_SPLIT) == set(TEMPLATES)
    assert set(TEMPLATE_SPLIT.values()) == {"train", "val", "test"}


def test_identifier_mix_matches_the_design() -> None:
    rng = random.Random(5)
    counts = Counter(choose_ident_kind(rng) for _ in range(20000))
    for kind, p in IDENT_MIX:
        assert abs(counts[kind] / 20000 - p) < 0.015


def test_urls_get_the_names_that_urls_have() -> None:
    url = FORMATS_BY_NAME["database_url_password"]
    names = {make_identifier(random.Random(i), url, "credential", "upper_snake") for i in range(300)}
    assert {"DATABASE_URL", "REDIS_URL"} <= names
    assert not any("PASSWORD" in n for n in names)


def test_case_conversion() -> None:
    assert _words_to_case(["stripe", "api_key"], "upper_snake") == "STRIPE_API_KEY"
    assert _words_to_case(["stripe", "api_key"], "camel") == "stripeApiKey"
    assert _words_to_case(["stripeApiKey"], "upper_snake") == "STRIPE_API_KEY"
    assert _words_to_case(["github", "token"], "pascal") == "GithubToken"
    assert _words_to_case(["db", "password"], "kebab") == "db-password"


def test_host_test_paths() -> None:
    assert host_path_is_test("src/__tests__/a.ts")
    assert host_path_is_test("pkg/foo_test.go")
    assert host_path_is_test("spec/models/user_spec.rb")
    assert host_path_is_test("tests/test_api.py")
    assert not host_path_is_test("lib/contest.go")
    assert not host_path_is_test("src/attestation.ts")


def test_siblings_add_same_format_secrets_without_moving_the_labelled_one() -> None:
    from aegis_ml.inject import add_siblings

    rng = random.Random(3)
    text = "a = 1\nkey_one = 'AAAA1111BBBB'\nz = 2\n"
    start = text.index("AAAA")
    out, s, e = add_siblings(rng, text, start, start + 12, lambda r: f"{r.randrange(16**12):012x}", 2)
    assert out[s:e] == "AAAA1111BBBB"
    lines = out.split("\n")
    assert len(lines) == 6
    assert sum(ln.startswith("key_one = '") for ln in lines) == 3
    assert out.startswith("a = 1\n") and out.endswith("z = 2\n")


def test_siblings_leave_multi_line_secrets_alone() -> None:
    from aegis_ml.inject import add_siblings

    text = "k = '''AB\nCD'''\n"
    assert add_siblings(random.Random(1), text, 7, 12, lambda r: "x", 2) == (text, 7, 12)
