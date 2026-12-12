"""Metric helpers (pure functions; tested against scikit-learn)."""

from __future__ import annotations

from dataclasses import asdict, dataclass

import numpy as np
import pandas as pd
from sklearn.metrics import average_precision_score, precision_recall_curve


@dataclass
class PRF:
    precision: float
    recall: float
    f1: float
    tp: int
    fp: int
    fn: int

    def as_dict(self) -> dict[str, float | int]:
        return asdict(self)


def prf(y_true: np.ndarray, y_pred: np.ndarray) -> PRF:
    y_true = np.asarray(y_true).astype(bool)
    y_pred = np.asarray(y_pred).astype(bool)
    tp = int(np.sum(y_true & y_pred))
    fp = int(np.sum(~y_true & y_pred))
    fn = int(np.sum(y_true & ~y_pred))
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return PRF(precision, recall, f1, tp, fp, fn)


def pr_auc(y_true: np.ndarray, scores: np.ndarray) -> float:
    if len(np.unique(y_true)) < 2:
        return float("nan")
    return float(average_precision_score(y_true, scores))


def threshold_for_precision(y_true: np.ndarray, scores: np.ndarray, target: float) -> float:
    """Smallest score threshold whose precision is ≥ `target` (i.e. the one with
    the highest recall among thresholds meeting the target). Falls back to the
    threshold with the best precision if the target is never reached."""
    precision, _recall, thresholds = precision_recall_curve(y_true, scores)
    # precision[i] is the precision for predicting positive when score >= thresholds[i]
    ok = np.nonzero(precision[:-1] >= target)[0]
    if len(ok) == 0:
        return float(thresholds[int(np.argmax(precision[:-1]))])
    return float(thresholds[ok[0]])


def reliability(y_true: np.ndarray, prob: np.ndarray, bins: int = 10) -> pd.DataFrame:
    """Observed positive rate per predicted-probability bin (equal width)."""
    y_true = np.asarray(y_true).astype(float)
    prob = np.asarray(prob, dtype=float)
    edges = np.linspace(0.0, 1.0, bins + 1)
    idx = np.clip(np.digitize(prob, edges[1:-1], right=False), 0, bins - 1)
    rows = []
    for b in range(bins):
        m = idx == b
        rows.append(
            {
                "bin_lo": edges[b],
                "bin_hi": edges[b + 1],
                "count": int(m.sum()),
                "mean_predicted": float(prob[m].mean()) if m.any() else float("nan"),
                "observed_rate": float(y_true[m].mean()) if m.any() else float("nan"),
            }
        )
    return pd.DataFrame(rows)


def expected_calibration_error(y_true: np.ndarray, prob: np.ndarray, bins: int = 10) -> float:
    r = reliability(y_true, prob, bins)
    r = r[r["count"] > 0]
    n = r["count"].sum()
    return float(np.sum(r["count"] / n * np.abs(r["mean_predicted"] - r["observed_rate"])))


def secret_level_recall(
    secret_ids: pd.Series, flagged: np.ndarray, rule: np.ndarray, all_secret_ids: pd.Index, rule_misses: pd.Index
) -> dict[str, float | int]:
    """A secret is detected if any of its candidate rows is flagged or a vendor
    rule matches it (including secrets the extractor never proposed)."""
    df = pd.DataFrame({"sid": secret_ids.to_numpy(), "flag": np.asarray(flagged, bool), "rule": np.asarray(rule, bool)})
    per = df.groupby("sid")[["flag", "rule"]].any()
    detected_model = set(per.index[per["flag"]])
    detected_rule = set(per.index[per["rule"]]) | set(rule_misses)
    total = len(all_secret_ids)
    model_only = len(detected_model & set(all_secret_ids))
    e2e = len((detected_model | detected_rule) & set(all_secret_ids))
    return {
        "secrets": total,
        "recall_model": model_only / total if total else float("nan"),
        "recall_end_to_end": e2e / total if total else float("nan"),
        "detected_model": model_only,
        "detected_end_to_end": e2e,
    }
