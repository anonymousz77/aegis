"""Calibration and operating-point selection (false-alarm budget on clean files)."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from aegis_ml import models
from aegis_ml.metrics import (
    clean_file_alarms,
    fit_calibrator,
    threshold_for_file_budget,
    threshold_for_new_repos,
)
from aegis_ml.models import ambiguous_negatives, bare_hash_positives, stopping_weights, train_lgbm, training_weights


def test_budget_threshold_allows_exactly_the_budgeted_files() -> None:
    # 1000 clean files; ten of them hold a high-scoring candidate, file 0 holds 50 of them.
    files = np.concatenate([np.zeros(50, int), np.arange(1, 10), np.arange(10, 900)])
    scores = np.concatenate([np.full(50, 0.99), np.linspace(0.90, 0.98, 9), np.full(890, 0.1)])
    tau = threshold_for_file_budget(scores, files, n_files=1000, per_1k=3)
    alarms = clean_file_alarms(scores >= tau, files, 1000)
    assert alarms["files_with_fp_per_1k"] == 3.0
    assert alarms["fp_per_1k_files"] == 52.0
    assert 0.96 < tau < 0.97  # halfway to the next score, not on it


def test_budget_threshold_never_drops_below_its_floor() -> None:
    tau = threshold_for_file_budget(np.array([0.01, 0.02]), np.array([0, 1]), n_files=1000, per_1k=5)
    assert tau == 0.5


def test_calibrator_is_strictly_increasing_and_calibrated() -> None:
    rng = np.random.default_rng(0)
    raw = rng.uniform(size=20000)
    y = (rng.uniform(size=raw.size) < raw**2).astype(int)
    cal = fit_calibrator(raw, y)
    assert (np.diff(cal.x) > 0).all() and (np.diff(cal.y) > 0).all()
    assert cal.x[0] == 0.0 and cal.x[-1] == 1.0
    assert cal.y[0] > 0 and cal.y[-1] < 1
    grid = np.linspace(0.05, 0.95, 19)
    assert np.abs(cal.predict(grid) - grid**2).max() < 0.06


def test_calibrator_survives_perfect_separation() -> None:
    cal = fit_calibrator(np.array([0.1, 0.2, 0.8, 0.9]), np.array([0, 0, 1, 1]))
    p = cal.predict(np.array([0.0, 0.15, 0.5, 0.85, 1.0]))
    assert (np.diff(p) > 0).all()


NAMES = [
    "len",
    "charset_hex",
    "charset_alnum",
    "charset_base64",
    "ident_credential_tail",
    "word_segment_frac",
    "placeholder_like",
    "path_lockfile",
    "file_extension",
    "is_map_key",
    "is_uuid",
    "ident_credential",
    "line_credential_kw",
    "near_credential_kw",
]


def frame(rows: list[dict[str, object]]) -> pd.DataFrame:
    return pd.DataFrame([{f"x{NAMES.index(k)}" if k in NAMES else k: v for k, v in r.items()} for r in rows])


def base(**over: object) -> dict[str, object]:
    return {
        "label": 0, "repo": "o/r", "path": "a.json", "len": 16, "charset_hex": 1, "charset_alnum": 1, "charset_base64": 1,
        "ident_credential_tail": 0, "word_segment_frac": 0.0, "placeholder_like": 0, "path_lockfile": 0,
        "file_extension": 0, "is_map_key": 0, "is_uuid": 0, "ident_credential": 0, "line_credential_kw": 0,
        "near_credential_kw": 0, **over,
    }  # fmt: skip


def test_many_look_alikes_of_one_file_share_their_weight() -> None:
    df = frame(
        [base() for _ in range(100)] + [base(path="b.json")] + [base(label=1, repo=None, path=None, ident_credential=1)]
    )
    w = training_weights(df, NAMES)
    assert np.allclose(w[:100], 0.1)
    assert w[100] == 1.0 and w[101] == 1.0


def test_random_literals_named_like_credentials_are_ambiguous() -> None:
    df = frame(
        [
            base(ident_credential_tail=1),
            base(ident_credential_tail=1, word_segment_frac=0.9),
            base(ident_credential_tail=1, placeholder_like=1),
            base(),
            base(label=1, ident_credential_tail=1),
            base(ident_credential_tail=1, file_extension=1),
            base(ident_credential_tail=1, is_map_key=1),
        ]
    )
    assert ambiguous_negatives(df, NAMES).tolist() == [True, *[False] * 6]


def test_hard_coded_keys_do_not_decide_when_to_stop() -> None:
    df = frame(
        [base(ident_credential_tail=1), *[base(path="b.json") for _ in range(4)], base(label=1, ident_credential=1)]
    )
    assert stopping_weights(df, NAMES).tolist() == [0.0, 0.5, 0.5, 0.5, 0.5, 1.0]


def test_training_goes_on_although_a_few_labels_are_wrong() -> None:
    rng = np.random.default_rng(0)

    def rows(n: int) -> tuple[np.ndarray, np.ndarray]:
        y = rng.integers(0, 2, n)
        return (rng.normal(size=(n, 4)) + 1.5 * y[:, None]).astype(np.float32), y

    X, y = rows(4000)
    Xv, yv = rows(2000)
    wrong = np.flatnonzero((yv == 1) & (Xv.sum(axis=1) > 9))[:60]
    yv[wrong] = 0
    wv = np.ones(len(yv))
    trees = [0, 0]
    for i in range(2):
        trees[i] = train_lgbm(X, y, np.ones(len(y)), Xv, yv, wv, 7).booster_.num_trees()
        wv[wrong] = 0.0
    assert trees[1] > trees[0]


def test_a_secret_that_looks_like_a_checksum_counts_less_unless_something_calls_it_a_credential(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    df = frame(
        [
            base(label=1),
            base(label=1, charset_hex=0, is_uuid=1),
            base(label=1, charset_hex=0),
            base(label=1, ident_credential=1),
            base(label=1, line_credential_kw=1),
            base(label=1, near_credential_kw=1),
            base(),
        ]
    )
    assert bare_hash_positives(df, NAMES).tolist() == [True, True, *[False] * 5]
    assert training_weights(df, NAMES).tolist() == [0.25, 0.25, *[1.0] * 5]
    monkeypatch.setattr(models, "BARE_HASH_WEIGHT", 1.0)
    assert training_weights(df, NAMES).tolist() == [1.0] * 7


def test_the_margin_for_new_repositories_depends_on_how_alarms_cluster() -> None:
    sizes = pd.Series(100, index=[f"r{i}" for i in range(20)])
    files = np.arange(40)
    scores = np.linspace(0.6, 0.99, 40)
    spread = np.array([f"r{i % 20}" for i in range(40)])
    clustered = np.array([f"r{i % 2}" for i in range(40)])

    def rate_90(repos: np.ndarray, tau: float) -> float:
        rng = np.random.default_rng(5)
        alarmed = pd.Series(repos[scores >= tau]).value_counts().reindex(sizes.index, fill_value=0).to_numpy()
        draws = rng.integers(0, 20, (4000, 15))
        return float(np.quantile(1000 * alarmed[draws].sum(axis=1) / 1500, 0.9))

    plain = threshold_for_file_budget(scores, files, n_files=2000, per_1k=5)
    even = threshold_for_new_repos(scores, files, spread, sizes, per_1k=5)
    uneven = threshold_for_new_repos(scores, files, clustered, sizes, per_1k=5)
    assert plain < even < uneven
    assert rate_90(spread, plain) > 5
    assert rate_90(spread, even) <= 5
    assert rate_90(clustered, uneven) <= 5


def test_no_alarm_at_all_when_even_one_would_break_the_budget() -> None:
    sizes = pd.Series([10, 10], index=["a", "b"])
    tau = threshold_for_new_repos(np.array([0.7, 0.9]), np.array([0, 1]), np.array(["a", "b"]), sizes, per_1k=1)
    assert tau > 0.9
