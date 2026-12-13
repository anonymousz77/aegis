"""Model training, calibration and threshold selection (ADR-0003)."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier

from aegis_ml.metrics import Calibrator, fit_calibrator, threshold_for_new_repos

N_THREADS = int(os.environ.get("AEGIS_ML_THREADS", "4"))
# Clean files (per 1,000) allowed to raise a warning / a high-severity finding in repositories
# never seen; validation keeps a margin for that (`threshold_for_new_repos`).
# Budgets on real code, not a precision target: precision depends on the share of secrets,
# which is ~20% in the synthetic mix and far below 0.1% in practice.
BUDGET_FILES_PER_1K = 5.0
BUDGET_FILES_PER_1K_HIGH = 1.0
PREFIX_VOCAB = 64


def train_hgb(X: np.ndarray, y: np.ndarray, w: np.ndarray, seed: int) -> HistGradientBoostingClassifier:
    model = HistGradientBoostingClassifier(
        max_iter=800,
        learning_rate=0.06,
        max_leaf_nodes=47,
        min_samples_leaf=30,
        l2_regularization=1.0,
        max_features=0.5,
        early_stopping=True,
        validation_fraction=0.1,
        n_iter_no_change=40,
        scoring="neg_log_loss",
        random_state=seed,
    )
    return model.fit(X, y, sample_weight=w)


def train_lgbm(X: np.ndarray, y: np.ndarray, w: np.ndarray, Xv: np.ndarray, yv: np.ndarray, seed: int) -> Any:
    import lightgbm as lgb

    model = lgb.LGBMClassifier(
        n_estimators=1500,
        learning_rate=0.05,
        num_leaves=47,
        min_child_samples=30,
        subsample=0.8,
        subsample_freq=1,
        colsample_bytree=0.5,
        reg_lambda=1.0,
        n_jobs=N_THREADS,
        random_state=seed,
        verbose=-1,
    )
    model.fit(
        X,
        y,
        sample_weight=w,
        eval_X=(Xv,),
        eval_y=(yv,),
        eval_metric="binary_logloss",
        callbacks=[lgb.early_stopping(80, verbose=False)],
    )
    return model


# ----------------------------------------------------------------------------- training set curation
def _col(df: pd.DataFrame, names: list[str], feature: str) -> np.ndarray:
    out: np.ndarray = df[f"x{names.index(feature)}"].to_numpy()
    return out


# Weight of a human-labelled example relative to a generated or mined one.
CRED_WEIGHT = float(os.environ.get("AEGIS_CRED_WEIGHT", "2"))


def look_alike_weights(df: pd.DataFrame, names: list[str]) -> np.ndarray:
    """1/sqrt(n) for n examples of one label, length and character class in one file."""
    shape = [df[f"x{names.index(f)}"] for f in ("len", "charset_hex", "charset_alnum", "charset_base64")]
    size = df.groupby([df["label"], df["repo"].astype(str), df["path"].astype(str), *shape], observed=True)[
        "label"
    ].transform("size")
    out: np.ndarray = 1.0 / np.sqrt(size.to_numpy(dtype=np.float64))
    return out


def negative_weights(df: pd.DataFrame, names: list[str]) -> np.ndarray:
    """1/sqrt(n) for n negatives of one length and character class in one file:
    a data file with 2,000 IDs counts like ~45 examples instead of 2,000."""
    out: np.ndarray = np.where(df["label"].to_numpy() == 1, 1.0, look_alike_weights(df, names))
    return out


def ambiguous_negatives(df: pd.DataFrame, names: list[str]) -> np.ndarray:
    """Random-looking literals assigned to an identifier that names a credential.

    Mined files count as secret-free, yet documentation and tests do contain
    hard-coded keys (`SECRET_KEY = "09d25e..."` in a framework tutorial). Teaching
    the model that those are harmless contradicts the positives, so they are left
    out of *training*. Validation and test keep them, counted as false alarms."""
    out: np.ndarray = (
        (df["label"].to_numpy() == 0)
        & (_col(df, names, "ident_credential_tail") == 1)
        & (_col(df, names, "word_segment_frac") < 0.5)
        & (_col(df, names, "placeholder_like") == 0)
        & (_col(df, names, "path_lockfile") == 0)
    )
    return out


@dataclass
class Calibrated:
    """A fitted model plus its calibration and operating thresholds."""

    kind: str
    model: Any
    cal: Calibrator
    tau: float
    tau_high: float
    columns: list[str]
    extra: dict[str, Any] = field(default_factory=dict)

    def raw(self, X: np.ndarray) -> np.ndarray:
        return np.asarray(self.model.predict_proba(X)[:, 1], dtype=np.float64)

    def prob(self, X: np.ndarray) -> np.ndarray:
        return self.cal.predict(self.raw(X))

    @property
    def n_trees(self) -> int:
        if self.kind == "lgbm":
            return int(self.model.booster_.num_trees())
        return int(self.model.n_iter_)


def fit_calibrated(
    kind: str,
    X: np.ndarray,
    y: np.ndarray,
    w: np.ndarray,
    Xv: np.ndarray,
    yv: np.ndarray,
    val_files: np.ndarray,
    val_repos: np.ndarray,
    files_per_repo: pd.Series,
    seed: int,
    columns: list[str],
) -> Calibrated:
    """Train, calibrate on validation and set both thresholds from the false-alarm
    budgets on clean validation files. `val_files` holds a file id per row, or
    -1 for negatives that do not come from a clean file (ignored for positives),
    `val_repos` the repository."""
    model = train_hgb(X, y, w, seed) if kind == "hgb" else train_lgbm(X, y, w, Xv, yv, seed)
    raw_v = np.asarray(model.predict_proba(Xv)[:, 1], dtype=np.float64)
    cal = fit_calibrator(raw_v, yv)
    neg = (yv == 0) & (val_files >= 0)
    pv = cal.predict(raw_v)[neg]
    clean = (pv, val_files[neg], val_repos[neg], files_per_repo)
    tau = threshold_for_new_repos(*clean, BUDGET_FILES_PER_1K)
    tau_high = max(tau, threshold_for_new_repos(*clean, BUDGET_FILES_PER_1K_HIGH))
    return Calibrated(kind, model, cal, tau, tau_high, columns)


# ----------------------------------------------------------------------------- feature variants (ablations)
def vendor_identity_columns(train: pd.DataFrame) -> list[str]:
    """Ablation (a): the 64 most frequent 4-char token prefixes among training
    positives, used as one-hot "vendor identity" features, plus the rule flag."""
    pos = train[train["label"] == 1]
    return [str(p) for p in pos["pfx"].astype(str).value_counts().head(PREFIX_VOCAB).index]


def design_matrix(
    df: pd.DataFrame,
    xcols: list[str],
    variant: str,
    vocab: list[str] | None = None,
    *,
    dtype: type[np.floating[Any]] = np.float32,
    file: Path | None = None,
) -> np.ndarray:
    """Model inputs, one row per candidate. With `file` the matrix lives in that
    file instead of process memory: scikit-learn copies its input twice in double
    precision, and a float64 file spares it the first copy."""
    extra = 0
    if variant == "vendor_identity":
        assert vocab is not None
        extra = 1 + len(vocab)
    shape = (len(df), len(xcols) + extra)
    X: np.ndarray = np.zeros(shape, dtype) if file is None else np.memmap(file, dtype, "w+", shape=shape)
    for j, col in enumerate(xcols):
        X[:, j] = df[col].to_numpy()
    if extra:
        X[:, len(xcols)] = df["rule"].to_numpy()
        column = {p: len(xcols) + 1 + i for i, p in enumerate(vocab or [])}
        at = df["pfx"].astype(str).map(column)
        known = at.notna().to_numpy()
        X[np.flatnonzero(known), at[known].astype(np.int64).to_numpy()] = 1
    return X
