"""Model training, calibration and threshold selection (ADR-0003)."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.isotonic import IsotonicRegression

from aegis_ml.metrics import threshold_for_precision

N_THREADS = int(os.environ.get("AEGIS_ML_THREADS", "4"))
TARGET_PRECISION = 0.95
TARGET_PRECISION_HIGH = 0.99
PREFIX_VOCAB = 64


def train_hgb(X: np.ndarray, y: np.ndarray, seed: int) -> HistGradientBoostingClassifier:
    model = HistGradientBoostingClassifier(
        max_iter=500,
        learning_rate=0.08,
        max_leaf_nodes=31,
        min_samples_leaf=40,
        l2_regularization=1.0,
        early_stopping=True,
        validation_fraction=0.1,
        n_iter_no_change=30,
        scoring="average_precision",
        random_state=seed,
    )
    return model.fit(X, y)


def train_lgbm(X: np.ndarray, y: np.ndarray, Xv: np.ndarray, yv: np.ndarray, seed: int) -> Any:
    import lightgbm as lgb

    model = lgb.LGBMClassifier(
        n_estimators=1000,
        learning_rate=0.05,
        num_leaves=31,
        min_child_samples=40,
        subsample=0.8,
        subsample_freq=1,
        colsample_bytree=0.8,
        reg_lambda=1.0,
        n_jobs=N_THREADS,
        random_state=seed,
        verbose=-1,
    )
    model.fit(
        X,
        y,
        eval_X=(Xv,),
        eval_y=(yv,),
        eval_metric="average_precision",
        callbacks=[lgb.early_stopping(50, first_metric_only=False, verbose=False)],
    )
    return model


@dataclass
class Calibrated:
    """A fitted model plus isotonic calibration and operating thresholds."""

    kind: str
    model: Any
    iso: IsotonicRegression
    tau: float
    tau_high: float
    columns: list[str]
    extra: dict[str, Any] = field(default_factory=dict)

    def raw(self, X: np.ndarray) -> np.ndarray:
        return np.asarray(self.model.predict_proba(X)[:, 1], dtype=np.float64)

    def prob(self, X: np.ndarray) -> np.ndarray:
        return np.asarray(self.iso.predict(self.raw(X)), dtype=np.float64)

    @property
    def n_trees(self) -> int:
        if self.kind == "lgbm":
            return int(self.model.booster_.num_trees())
        return int(self.model.n_iter_)


def fit_calibrated(
    kind: str, X: np.ndarray, y: np.ndarray, Xv: np.ndarray, yv: np.ndarray, seed: int, columns: list[str]
) -> Calibrated:
    model = train_hgb(X, y, seed) if kind == "hgb" else train_lgbm(X, y, Xv, yv, seed)
    raw_v = np.asarray(model.predict_proba(Xv)[:, 1], dtype=np.float64)
    iso = IsotonicRegression(y_min=0.0, y_max=1.0, out_of_bounds="clip", increasing=True).fit(raw_v, yv)
    pv = iso.predict(raw_v)
    tau = threshold_for_precision(yv, pv, TARGET_PRECISION)
    tau_high = max(tau, threshold_for_precision(yv, pv, TARGET_PRECISION_HIGH))
    return Calibrated(kind, model, iso, tau, tau_high, columns)


# ----------------------------------------------------------------------------- feature variants (ablations)
def vendor_identity_columns(train: pd.DataFrame) -> list[str]:
    """Ablation (a): the 64 most frequent 4-char token prefixes among training
    positives, used as one-hot "vendor identity" features, plus the rule flag."""
    pos = train[train["label"] == 1]
    return [str(p) for p in pos["pfx"].astype(str).value_counts().head(PREFIX_VOCAB).index]


def design_matrix(df: pd.DataFrame, xcols: list[str], variant: str, vocab: list[str] | None = None) -> np.ndarray:
    X: np.ndarray = df[xcols].to_numpy(dtype=np.float32)
    if variant != "vendor_identity":
        return X
    assert vocab is not None
    pfx = df["pfx"].astype(str).to_numpy()
    onehot = np.zeros((len(df), len(vocab)), dtype=np.float32)
    index = {p: i for i, p in enumerate(vocab)}
    for r, p in enumerate(pfx):
        j = index.get(p)
        if j is not None:
            onehot[r, j] = 1.0
    rule = df["rule"].to_numpy(dtype=np.float32)[:, None]
    out: np.ndarray = np.hstack([X, rule, onehot])
    return out
