from __future__ import annotations

import numpy as np
import pandas as pd
import pytest
from sklearn.metrics import average_precision_score, precision_recall_fscore_support, precision_score, recall_score

from aegis_ml.metrics import (
    expected_calibration_error,
    pr_auc,
    prf,
    reliability,
    secret_level_recall,
    threshold_for_precision,
)


def test_prf_matches_sklearn() -> None:
    rng = np.random.default_rng(0)
    for _ in range(50):
        y = rng.integers(0, 2, 300)
        yp = rng.integers(0, 2, 300)
        p, r, f, _ = precision_recall_fscore_support(y, yp, average="binary", zero_division=0)
        got = prf(y, yp)
        assert got.precision == pytest.approx(p)
        assert got.recall == pytest.approx(r)
        assert got.f1 == pytest.approx(f)
        assert got.tp + got.fn == int(y.sum())


def test_prf_handles_empty_predictions() -> None:
    got = prf(np.array([1, 0, 1]), np.array([0, 0, 0]))
    assert (got.precision, got.recall, got.f1) == (0.0, 0.0, 0.0)


def test_pr_auc_matches_sklearn_and_is_nan_for_one_class() -> None:
    rng = np.random.default_rng(1)
    y = rng.integers(0, 2, 500)
    s = rng.random(500) + 0.3 * y
    assert pr_auc(y, s) == pytest.approx(average_precision_score(y, s))
    assert np.isnan(pr_auc(np.zeros(5), np.arange(5)))


def test_threshold_for_precision_is_the_highest_recall_point_meeting_the_target() -> None:
    rng = np.random.default_rng(2)
    y = rng.integers(0, 2, 2000)
    s = np.clip(rng.normal(0.35 + 0.3 * y, 0.15), 0, 1)
    for target in (0.8, 0.9, 0.95):
        t = threshold_for_precision(y, s, target)
        pred = s >= t
        assert precision_score(y, pred) >= target
        # any lower threshold among the scores loses the target
        lower = np.unique(s[s < t])
        if len(lower):
            assert precision_score(y, s >= lower[-1], zero_division=0) < target or recall_score(
                y, s >= lower[-1]
            ) <= recall_score(y, pred)


def test_threshold_falls_back_when_target_unreachable() -> None:
    y = np.array([0, 1, 0, 1])
    s = np.array([0.9, 0.8, 0.7, 0.1])
    assert threshold_for_precision(y, s, 0.99) in set(s)


def test_reliability_and_ece() -> None:
    y = np.array([0, 0, 1, 1, 1, 0, 1, 1, 0, 1])
    p = np.array([0.05, 0.15, 0.95, 0.85, 0.75, 0.25, 0.65, 0.95, 0.35, 0.55])
    r = reliability(y, p, bins=10)
    assert r["count"].sum() == len(y)
    assert len(r) == 10
    perfect = expected_calibration_error(np.array([1] * 10), np.ones(10))
    assert perfect == pytest.approx(0.0)
    assert 0 <= expected_calibration_error(y, p) <= 1


def test_secret_level_recall_counts_rules_misses_and_multi_candidate_secrets() -> None:
    # secret a: two candidates, one flagged; b: rule only; c: missed by extractor but rule matched; d: undetected
    sids = pd.Series(["a", "a", "b", "d"])
    flagged = np.array([False, True, False, False])
    rule = np.array([False, False, True, False])
    out = secret_level_recall(sids, flagged, rule, pd.Index(["a", "b", "c", "d"]), pd.Index(["c"]))
    assert out["secrets"] == 4
    assert out["recall_model"] == pytest.approx(0.25)
    assert out["recall_end_to_end"] == pytest.approx(0.75)
