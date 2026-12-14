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


def train_lgbm(
    X: np.ndarray, y: np.ndarray, w: np.ndarray, Xv: np.ndarray, yv: np.ndarray, wv: np.ndarray, seed: int
) -> Any:
    import lightgbm as lgb

    # Small trees with many examples per leaf: of five settings compared on validation, these find
    # the most credentials of provider families left out of training (docs/results/stage2).
    model = lgb.LGBMClassifier(
        n_estimators=3000,
        learning_rate=0.05,
        num_leaves=23,
        min_child_samples=100,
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
        eval_sample_weight=[wv],
        eval_metric="binary_logloss",
        callbacks=[lgb.early_stopping(80, verbose=False)],
    )
    return model


# ----------------------------------------------------------------------------- training set curation
def _col(df: pd.DataFrame, names: list[str], feature: str) -> np.ndarray:
    out: np.ndarray = df[f"x{names.index(feature)}"].to_numpy()
    return out


def look_alike_weights(df: pd.DataFrame, names: list[str]) -> np.ndarray:
    """1/sqrt(n) for n examples of one label, length and character class in one file."""
    shape = [df[f"x{names.index(f)}"] for f in ("len", "charset_hex", "charset_alnum", "charset_base64")]
    size = df.groupby([df["label"], df["repo"].astype(str), df["path"].astype(str), *shape], observed=True)[
        "label"
    ].transform("size")
    out: np.ndarray = 1.0 / np.sqrt(size.to_numpy(dtype=np.float64))
    return out


def training_weights(df: pd.DataFrame, names: list[str]) -> np.ndarray:
    """1/sqrt(n) for n negatives of one length and character class in one file:
    a data file with 2,000 IDs counts like ~45 examples instead of 2,000. 1 for
    positives, except `bare_hash_positives`."""
    out: np.ndarray = np.where(df["label"].to_numpy() == 1, 1.0, look_alike_weights(df, names))
    if BARE_HASH_WEIGHT != 1:
        out[bare_hash_positives(df, names)] = BARE_HASH_WEIGHT
    return out


def stopping_weights(df: pd.DataFrame, names: list[str]) -> np.ndarray:
    """Weights of the validation rows that decide when to stop adding trees: those of training, and
    none for `ambiguous_negatives`. Training leaves those strings out because many are real
    keys, so they should not judge it either. The effect on validation is small."""
    out = training_weights(df, names)
    out[ambiguous_negatives(df, names)] = 0.0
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
        & (_col(df, names, "file_extension") == 0)  # `"assetToken": "a9f98b23/icon.png"`
        & (_col(df, names, "is_map_key") == 0)
    )
    return out


# Weight of a training secret that nothing on its line or the lines beside it calls a credential and
# that has the shape of a hash or UUID. 1 = like every other example.
BARE_HASH_WEIGHT = float(os.environ.get("AEGIS_BARE_HASH_WEIGHT", "0.25"))


def bare_hash_positives(df: pd.DataFrame, names: list[str]) -> np.ndarray:
    """Secrets of hexadecimal digits without any word about credentials around them.

    40% of the generated placements have a neutral name or none. For most formats
    that is harmless, but in real code a bare `x = "<40 hex digits>"` is nearly always a
    commit or a checksum. Counted in full, these examples teach the opposite."""
    out: np.ndarray = (
        (df["label"].to_numpy() == 1)
        & ((_col(df, names, "charset_hex") == 1) | (_col(df, names, "is_uuid") == 1))
        & (_col(df, names, "ident_credential") == 0)
        & (_col(df, names, "line_credential_kw") == 0)
        & (_col(df, names, "near_credential_kw") == 0)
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
    wv: np.ndarray,
    val_files: np.ndarray,
    val_repos: np.ndarray,
    files_per_repo: pd.Series,
    seed: int,
    columns: list[str],
) -> Calibrated:
    """Train, calibrate on validation and set both thresholds from the false-alarm
    budgets on clean validation files. `wv` weighs the validation rows for the
    decision when to stop, nothing else. `val_files` holds a file id per row, or
    -1 for negatives that do not come from a clean file (ignored for positives),
    `val_repos` the repository."""
    model = train_hgb(X, y, w, seed) if kind == "hgb" else train_lgbm(X, y, w, Xv, yv, wv, seed)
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
