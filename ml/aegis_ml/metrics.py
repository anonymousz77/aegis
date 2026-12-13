"""Metric helpers (pure functions; tested against scikit-learn)."""

from __future__ import annotations

from dataclasses import asdict, dataclass

import numpy as np
import pandas as pd
from sklearn.isotonic import IsotonicRegression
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


TAU_FLOOR = 0.5


def threshold_for_file_budget(scores: np.ndarray, files: np.ndarray, n_files: int, per_1k: float) -> float:
    """Lowest threshold at which at most `per_1k` of 1000 clean files raise an alarm.

    `scores` are the probabilities of negative candidates and `files` their file
    ids. The unit is the file, because that is what a user sees: one generated
    file with 2,000 IDs is one nuisance, not 2,000. The result lies halfway to
    the next higher file score (robust to float32 rounding) and never below
    TAU_FLOOR, so an alarm always means "more likely a secret than not"."""
    worst = np.sort(pd.Series(scores).groupby(np.asarray(files)).max().to_numpy())[::-1]
    return _threshold_allowing(worst, int(n_files * per_1k / 1000))


def _threshold_allowing(worst: np.ndarray, allowed: int) -> float:
    """Lowest threshold that at most `allowed` files reach; `worst` is the highest score per file, descending."""
    if len(worst) <= allowed:
        return TAU_FLOOR
    first_refused = worst[allowed]
    higher = worst[:allowed][worst[:allowed] > first_refused]
    upper = float(higher.min()) if len(higher) else 1.0
    return max(TAU_FLOOR, (float(first_refused) + upper) / 2)


def threshold_for_new_repos(
    scores: np.ndarray,
    files: np.ndarray,
    repos: np.ndarray,
    files_per_repo: pd.Series,
    per_1k: float,
    n_repos: int = 15,
    confidence: float = 0.9,
    draws: int = 4000,
) -> float:
    """`threshold_for_file_budget` with a margin for repositories never seen.

    False alarms cluster: a few repositories (cookie tests, crypto code) raise most
    of them. A threshold that just meets the budget on the validation repositories
    therefore exceeds it on about every second other set. This one meets it in
    `confidence` of random sets of `n_repos` validation repositories, drawn with
    replacement. `repos` names the repository of each row, `files_per_repo` counts
    the clean files of every repository, also of those without any candidate."""
    per_file = pd.DataFrame({"file": files, "repo": np.asarray(repos, dtype=object), "score": scores})
    per_file = per_file.groupby("file").agg(repo=("repo", "first"), score=("score", "max"))
    worst = np.sort(per_file["score"].to_numpy())[::-1]
    names = files_per_repo.index.astype(str)
    sizes = files_per_repo.to_numpy()
    code = pd.Series(np.arange(len(names)), index=names)[per_file["repo"].astype(str)].to_numpy()
    sample = np.random.default_rng(0).integers(0, len(names), (draws, n_repos))
    totals = sizes[sample].sum(axis=1)
    for allowed in range(int(sizes.sum() * per_1k / 1000), 0, -1):
        tau = _threshold_allowing(worst, allowed)
        alarmed = np.bincount(code[per_file["score"].to_numpy() >= tau], minlength=len(names))
        if np.quantile(1000 * alarmed[sample].sum(axis=1) / totals, confidence) <= per_1k:
            return tau
    return _threshold_allowing(worst, 0)


def clean_file_alarms(flagged: np.ndarray, files: np.ndarray, n_files: int) -> dict[str, float]:
    """False alarms on clean files: total, and how many files raise any."""
    flagged = np.asarray(flagged, dtype=bool)
    return {
        "fp": int(flagged.sum()),
        "fp_per_1k_files": float(1000 * flagged.sum() / n_files),
        "files_with_fp": int(len(np.unique(np.asarray(files)[flagged]))),
        "files_with_fp_per_1k": float(1000 * len(np.unique(np.asarray(files)[flagged])) / n_files),
    }


@dataclass(frozen=True)
class Calibrator:
    """Monotone piecewise-linear map from raw model score to probability (`np.interp`)."""

    x: np.ndarray
    y: np.ndarray

    def predict(self, raw: np.ndarray) -> np.ndarray:
        out: np.ndarray = np.interp(np.asarray(raw, dtype=np.float64), self.x, self.y)
        return out


def fit_calibrator(raw: np.ndarray, y: np.ndarray) -> Calibrator:
    """Centered isotonic regression: isotonic blocks become points at their mean
    score, joined by straight lines.

    Plain isotonic regression is a step function; every score inside a step gets
    the same probability, so a threshold could only sit between steps. Rates are
    smoothed ((k + 0.5) / (n + 1)), so no score is ever reported as exactly 0 or 1."""
    raw = np.asarray(raw, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    fitted = IsotonicRegression(y_min=0.0, y_max=1.0, out_of_bounds="clip").fit(raw, y).predict(raw)
    g = pd.DataFrame({"raw": raw, "y": y, "block": fitted}).groupby("block", sort=True)
    xs = g["raw"].mean().to_numpy()
    ys = ((g["y"].sum() + 0.5) / (g.size() + 1)).to_numpy()
    xs = np.concatenate([[0.0], xs[(xs > 0) & (xs < 1)], [1.0]])
    inner = ys[-len(xs) + 2 :] if len(xs) > 2 else ys[:0]
    inner = np.maximum.accumulate(inner)
    ys = np.concatenate([[inner[0] / 2], inner, [(1 + inner[-1]) / 2]]) if len(inner) else np.array([0.01, 0.99])
    ys = np.maximum.accumulate(ys + np.arange(len(ys)) * 1e-9)
    return Calibrator(xs, np.minimum(ys, 1 - 1e-9 * np.arange(len(ys))[::-1]))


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
