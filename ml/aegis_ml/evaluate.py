"""Train, calibrate and evaluate stage-2; write every result file.

    python -m aegis_ml.evaluate            # development: validation data only
    python -m aegis_ml.evaluate --final    # ... then the test repositories, once

Steps
  1. In-distribution (ID): for each feature variant
       vendor_identity  schema features + rule flag + one-hot 4-char token prefix (ablation a)
       agnostic         schema features only                                      (ablation b)
       agnostic_novel   schema features, training augmented with novel vendors     (ablation c)
     and each model kind (HistGradientBoosting, LightGBM): train on `train`,
     calibrate on `val`, and set tau so that at most 5 in 1,000 clean files raise
     an alarm (tau_high: 1 in 1,000) in nine out of ten random sets of 15 `val`
     repositories; just meeting the budget on `val` would exceed it on half of them.
  2. Leave-one-family-out (LOFO): for every provider family F and variant,
     retrain without F's positives (train and val), then measure recall on F's
     secrets. The gap to the ID model's recall on the same secrets is the
     out-of-distribution (OOD) recall gap.
  3. Choose the shipped model from validation results only.
  4. With --final: evaluate all of the above on `test`, including stage-1 alone
     (ADR-0001 decision rule), and write docs/results/stage2/ (JSON, CSV, PNG; no
     tokens) plus the pickled models for `aegis_ml.export`.

Without --final no test number is computed or printed, so features, training and
thresholds can be developed without looking at the test repositories.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pickle
import platform
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import lightgbm
import matplotlib
import sklearn

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
from sklearn.metrics import precision_recall_curve  # noqa: E402

from aegis_ml.dataset import NOT_SECRET, Data, check_no_leakage, cred_training, load, subset  # noqa: E402
from aegis_ml.generators import FAMILIES  # noqa: E402
from aegis_ml.metrics import (  # noqa: E402
    clean_file_alarms,
    expected_calibration_error,
    pr_auc,
    prf,
    reliability,
    secret_level_recall,
    threshold_for_file_budget,
)
from aegis_ml.models import (  # noqa: E402
    BARE_HASH_WEIGHT,
    BUDGET_FILES_PER_1K,
    BUDGET_FILES_PER_1K_HIGH,
    CRED_WEIGHT,
    Calibrated,
    ambiguous_negatives,
    design_matrix,
    fit_calibrated,
    look_alike_weights,
    training_weights,
    vendor_identity_columns,
)
from aegis_ml.paths import REPO_ROOT, RESULTS_DIR, data_dir  # noqa: E402

VARIANTS = ("vendor_identity", "agnostic", "agnostic_novel")
PROVIDER_FAMILIES = [f for f in FAMILIES]
CURVE_BUDGETS = (0.5, 1, 2, 3, 5, 7.5, 10, 15, 20, 30, 50)


def file_codes(df: pd.DataFrame) -> np.ndarray:
    """One integer per (repository, file); meaningful for negatives only."""
    codes: np.ndarray = pd.factorize(df["repo"].astype(str) + "\0" + df["path"].astype(str))[0]
    return codes


def train_sets(variant: str) -> tuple[str, ...]:
    return ("provider", "novel_aug") if variant == "agnostic_novel" else ("provider",)


def fit_variant(
    data: Data, variant: str, kind: str, seed: int, exclude_family: str | None = None
) -> tuple[Calibrated, list[str] | None]:
    tr = subset(data, "train", exclude_family=exclude_family, sets=train_sets(variant))
    ambiguous = ambiguous_negatives(tr, data.feature_names)
    tr = tr[~ambiguous]
    va = subset(data, "val", exclude_family=exclude_family)
    vocab = vendor_identity_columns(tr) if variant == "vendor_identity" else None
    weights = training_weights(tr, data.feature_names)
    # Human-labelled lines of real repositories. A held-out family must not return through them.
    ctr = cred_training(data, "train", generic_only=exclude_family is not None)
    cva = cred_training(data, "val", generic_only=exclude_family is not None)
    n_cred = 0
    if len(ctr):
        ctr = ctr[~((ctr["gt"] == "U").to_numpy() & ambiguous_negatives(ctr, data.feature_names))]
        weights = np.concatenate([weights, CRED_WEIGHT * look_alike_weights(ctr, data.feature_names)])
        tr = pd.concat([tr, ctr], ignore_index=True)
        n_cred = int(ctr["label"].sum())
    clean = file_codes(va)
    if len(cva):
        # Calibration sees them too; the false-alarm budget counts clean OSS files only (-1 = not counted).
        va = pd.concat([va, cva], ignore_index=True)
        clean = np.concatenate([clean, np.full(len(cva), -1)])
    dtype = np.float64 if kind == "hgb" else np.float32  # what each library works with
    scratch = data_dir() / "scratch"
    scratch.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch, ignore_cleanup_errors=True) as tmp:
        X = design_matrix(tr, data.xcols, variant, vocab, dtype=dtype, file=Path(tmp) / "train.f")
        y, n_train = tr["label"].to_numpy().copy(), len(tr)
        del tr, ctr
        Xv = design_matrix(va, data.xcols, variant, vocab, dtype=dtype, file=Path(tmp) / "val.f")
        yv = va["label"].to_numpy().copy()
        repos = va["repo"].astype(str).to_numpy()
        del va, cva  # fitting needs the memory more
        m = fit_calibrated(kind, X, y, weights, Xv, yv, clean, repos, data.files_per_repo["val"], seed, data.xcols)
        del X, Xv  # Windows cannot delete a mapped file
    m.extra = {
        "variant": variant,
        "vocab": vocab,
        "n_train": n_train,
        "n_train_pos": int(y.sum()),
        "n_ambiguous_dropped": int(ambiguous.sum()),
        "n_train_human_labelled_secrets": n_cred,
    }
    return m, vocab


def cred_metrics(data: Data, m: Calibrated, vocab: list[str] | None, split: str) -> dict[str, Any]:
    """Rules + model against human labels (aegis_ml.creddata).

    Recall counts labelled credentials, including those never proposed as a
    candidate. Precision counts findings on lines reviewers labelled; findings on
    unlabelled lines are listed separately because nobody judged them."""
    if data.cred is None or data.cred_secrets is None:
        return {}
    c = data.cred[data.cred["split"] == split]
    sec = data.cred_secrets[(data.cred_secrets["split"] == split) & ~data.cred_secrets["Category"].isin(NOT_SECRET)]
    ids = set(sec["Id"])
    p = m.prob(design_matrix(c, data.xcols, m.extra["variant"], vocab))
    rule = c["rule"].to_numpy() == 1
    gt = c["gt"].astype(str).to_numpy()
    span = c["span_id"].astype(str)
    line = c["file"].astype(str) + ":" + c["line"].astype(str)

    def at(flag: np.ndarray) -> dict[str, Any]:
        tp = len(ids & set(span[flag & (gt == "T")]))
        wrong = int(line[flag & (gt == "F")].nunique())
        precision = tp / max(1, tp + wrong)
        recall = tp / max(1, len(ids))
        return {
            "recall": recall,
            "precision_on_labelled": precision,
            "f1": 2 * precision * recall / max(1e-9, precision + recall),
            "credentials_found": tp,
            "lines_labelled_not_secret": wrong,
            "lines_labelled_example": int(line[flag & (gt == "X")].nunique()),
            "lines_unlabelled": int(line[flag & (gt == "U")].nunique()),
        }

    return {
        "credentials": len(ids),
        "proposed_by_extractor": float(sec["proposed"].mean()),
        "repositories": int(c["repo"].nunique()),
        "rules_and_model": at(rule | (p >= m.tau)),
        "rules_and_model_high": at(rule | (p >= m.tau_high)),
        "stage1_alone": at(c["s1"].to_numpy() >= 1),
    }


def secret_ids(
    split: str, sets: tuple[str, ...] = ("provider",), family: str | None = None
) -> tuple[pd.Index, pd.DataFrame]:
    pos = pd.read_parquet(
        data_dir() / "datasets" / "positives.parquet",
        columns=["id", "kind", "split", "set", "family", "format", "rule", "s1"],
    )
    p = pos[(pos["split"] == split) & pos["set"].isin(sets)]
    if family is not None:
        p = p[p["family"] == family]
    return pd.Index(p["id"].unique()), p[p["kind"] == "miss"]


def inputs_digest() -> str:
    """Changes whenever the training code, its settings, its libraries or the dataset do."""
    h = hashlib.sha256()
    h.update(
        f"{CRED_WEIGHT};{BARE_HASH_WEIGHT};{sklearn.__version__};{lightgbm.__version__};{np.__version__};".encode()
    )
    for name in ("dataset.py", "evaluate.py", "metrics.py", "models.py"):
        h.update((Path(__file__).parent / name).read_bytes())
    for f in sorted((data_dir() / "datasets").glob("*.parquet")):
        st = f.stat()
        h.update(f"{f.name}:{st.st_size}:{st.st_mtime_ns};".encode())
    return h.hexdigest()


def fit_or_resume(
    data: Data, variant: str, kind: str, seed: int, digest: str, exclude_family: str | None = None
) -> tuple[Calibrated, list[str] | None]:
    """`fit_variant`, kept on disk: an evaluation stopped half-way continues with the
    models it already fitted from the same code and data. Only models are kept, no scores."""
    folder = data_dir() / "models" / "fitted" / digest[:16]
    path = folder / f"{variant}__{kind}__{exclude_family or 'all'}__{seed}.pkl"
    seal = path.with_suffix(".sha256")
    if path.exists() and seal.exists():
        blob = path.read_bytes()
        if hashlib.sha256(blob).hexdigest() == seal.read_text(encoding="ascii"):
            m: Calibrated = pickle.loads(blob)  # noqa: S301 - written by this function, digest checked
            return m, m.extra["vocab"]
    m, vocab = fit_variant(data, variant, kind, seed, exclude_family)
    folder.mkdir(parents=True, exist_ok=True)
    blob = pickle.dumps(m)
    path.write_bytes(blob)
    seal.write_text(hashlib.sha256(blob).hexdigest(), encoding="ascii")
    return m, vocab


def evaluate_split(
    data: Data, m: Calibrated, vocab: list[str] | None, split: str, sets: tuple[str, ...] = ("provider",)
) -> dict[str, Any]:
    te = subset(data, split, sets=sets)
    p = m.prob(design_matrix(te, data.xcols, m.extra["variant"], vocab))
    y = te["label"].to_numpy()
    pos, neg = y == 1, y == 0
    files = file_codes(te)
    n_files = data.n_files[split]
    flag = p >= m.tau
    rule = te["rule"].to_numpy().astype(bool)
    s1 = te["s1"].to_numpy() >= 1
    ids, misses = secret_ids(split, sets)
    rule_misses = pd.Index(misses.loc[misses["rule"] == 1, "id"])

    def recall(flagged: np.ndarray) -> dict[str, Any]:
        out: dict[str, Any] = secret_level_recall(te.loc[pos, "secret_id"], flagged[pos], rule[pos], ids, rule_misses)
        return out

    stage1 = secret_level_recall(
        te.loc[pos, "secret_id"],
        s1[pos],
        np.zeros(pos.sum(), bool),
        ids,
        pd.Index(misses.loc[misses["s1"] >= 1, "id"]),
    )
    curve = []
    for budget in CURVE_BUDGETS:
        t = threshold_for_file_budget(p[neg], files[neg], n_files, budget)
        curve.append(
            {
                "budget_files_per_1k": budget,
                "threshold": t,
                **clean_file_alarms(p[neg] >= t, files[neg], n_files),
                "secret_recall_model": recall(p >= t)["recall_model"],
                "secret_recall_end_to_end": recall(p >= t)["recall_end_to_end"],
            }
        )
    sl, sl_high = recall(flag), recall(p >= m.tau_high)
    return {
        "split": split,
        "candidates": int(len(te)),
        "positive_candidates": int(pos.sum()),
        "pr_auc": pr_auc(y, p),
        "tau": m.tau,
        "tau_high": m.tau_high,
        "candidate_level": prf(y, flag).as_dict(),
        "ece": expected_calibration_error(y, p),
        "secret_level": sl,
        "secret_level_high": sl_high,
        "clean_files": {
            "files": n_files,
            "mb": data.bytes_by_split[split] / 1e6,
            "model_at_tau": clean_file_alarms(flag[neg], files[neg], n_files),
            "model_at_tau_high": clean_file_alarms((p >= m.tau_high)[neg], files[neg], n_files),
            "stage1_alone": clean_file_alarms(s1[neg], files[neg], n_files),
        },
        "stage1_alone": {**prf(y, s1).as_dict(), "recall_secrets": stage1["recall_end_to_end"]},
        "curve": curve,
        "_p": p,
        "_y": y,
        "_te": te,
        "_flag": flag,
        "_split": split,
    }


def per_group_recall(res: dict[str, Any], by: str) -> pd.DataFrame:
    te: pd.DataFrame = res["_te"]
    flag = res["_flag"]
    rows = []
    pos = te["label"].to_numpy() == 1
    pos_df = pd.read_parquet(
        data_dir() / "datasets" / "positives.parquet",
        columns=["id", "kind", "split", "set", "family", "format", "rule", "s1"],
    )
    pos_df = pos_df[(pos_df["split"] == res["_split"]) & (pos_df["set"] == "provider")]
    for g, sub in pos_df.groupby(by, observed=True):
        ids = pd.Index(sub["id"].unique())
        m = pos & te["secret_id"].isin(ids).to_numpy()
        miss = sub[sub["kind"] == "miss"]
        sl = secret_level_recall(
            te.loc[m, "secret_id"],
            flag[m],
            te.loc[m, "rule"].to_numpy().astype(bool),
            ids,
            pd.Index(miss.loc[miss["rule"] == 1, "id"]),
        )
        s1 = secret_level_recall(
            te.loc[m, "secret_id"],
            te.loc[m, "s1"].to_numpy() >= 1,
            np.zeros(m.sum(), bool),
            ids,
            pd.Index(miss.loc[miss["s1"] >= 1, "id"]),
        )
        rows.append(
            {
                by: g,
                "secrets": sl["secrets"],
                "extractor_miss_rate": float(len(miss["id"].unique()) / max(1, len(ids))),
                "recall_model": sl["recall_model"],
                "recall_end_to_end": sl["recall_end_to_end"],
                "recall_stage1_alone": s1["recall_end_to_end"],
            }
        )
    return pd.DataFrame(rows)


def negative_type_rates(res: dict[str, Any]) -> pd.DataFrame:
    te: pd.DataFrame = res["_te"]
    neg = te[te["label"] == 0]
    flag = res["_flag"][te["label"].to_numpy() == 0]
    s1 = neg["s1"].to_numpy() >= 1
    out = []
    for t, idx in neg.groupby("ntype", observed=True).indices.items():
        out.append(
            {
                "type": t,
                "negatives": int(len(idx)),
                "flagged_stage1": int(s1[idx].sum()),
                "flagged_stage2": int(flag[idx].sum()),
            }
        )
    return pd.DataFrame(out).sort_values("negatives", ascending=False)


def lofo_family(
    data: Data,
    variant: str,
    kind: str,
    seed: int,
    family: str,
    id_model: Calibrated,
    id_vocab: list[str] | None,
    splits: tuple[str, ...],
    digest: str,
) -> list[dict[str, Any]]:
    m, vocab = fit_or_resume(data, variant, kind, seed, digest, exclude_family=family)
    rows = []
    for split in splits:
        te = subset(data, split, only_family=family)
        y = te["label"].to_numpy()
        pos = y == 1
        p_lofo = m.prob(design_matrix(te, data.xcols, variant, vocab))
        p_id = id_model.prob(design_matrix(te, data.xcols, variant, id_vocab))
        ids, _ = secret_ids(split, family=family)
        none = np.zeros(pos.sum(), bool)
        r_lofo = secret_level_recall(te.loc[pos, "secret_id"], (p_lofo >= m.tau)[pos], none, ids, pd.Index([]))
        r_id = secret_level_recall(te.loc[pos, "secret_id"], (p_id >= id_model.tau)[pos], none, ids, pd.Index([]))
        rows.append(
            {
                "split": split,
                "variant": variant,
                "family": family,
                "kind": kind,
                "secrets": r_lofo["secrets"],
                "recall_id": r_id["recall_model"],
                "recall_lofo": r_lofo["recall_model"],
                "gap": r_id["recall_model"] - r_lofo["recall_model"],
                "pr_auc_id": pr_auc(y, p_id),
                "pr_auc_lofo": pr_auc(y, p_lofo),
                "tau_lofo": m.tau,
                "files_with_fp_per_1k_lofo": clean_file_alarms(
                    (p_lofo >= m.tau)[~pos], file_codes(te)[~pos], data.n_files[split]
                )["files_with_fp_per_1k"],
            }
        )
    return rows


def novel_eval_recall(data: Data, m: Calibrated, vocab: list[str] | None, split: str) -> dict[str, Any]:
    te = subset(data, split, sets=("novel_eval",), only_family="novel")
    y = te["label"].to_numpy()
    p = m.prob(design_matrix(te, data.xcols, m.extra["variant"], vocab))
    ids, misses = secret_ids(split, sets=("novel_eval",))
    pos = y == 1
    r = secret_level_recall(te.loc[pos, "secret_id"], (p >= m.tau)[pos], np.zeros(pos.sum(), bool), ids, pd.Index([]))
    return {
        "secrets": r["secrets"],
        "recall_model": r["recall_model"],
        "pr_auc": pr_auc(y, p),
        "extractor_misses": int(len(misses)),
    }


def git_sha() -> str:
    try:
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def strip_private(d: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in d.items() if not k.startswith("_")}


def plot_pr(curves: dict[str, tuple[np.ndarray, np.ndarray]], stage1_point: tuple[float, float], path: str) -> None:
    fig, ax = plt.subplots(figsize=(6.4, 4.8), dpi=150)
    for name, (prec, rec) in curves.items():
        ax.plot(rec, prec, label=name, linewidth=1.6)
    ax.scatter([stage1_point[1]], [stage1_point[0]], color="black", zorder=5, label="stage-1 alone")
    ax.set_xlabel("Recall (test candidates)")
    ax.set_ylabel("Precision")
    ax.set_xlim(0, 1.0)
    ax.set_ylim(0, 1.02)
    ax.grid(alpha=0.3)
    ax.legend(loc="lower left", fontsize=8)
    ax.set_title("Stage-2 precision-recall, held-out repositories")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def plot_alarm_curve(
    curves: dict[str, list[dict[str, Any]]],
    operating: dict[str, tuple[float, float]],
    stage1: tuple[float, float],
    path: str,
) -> None:
    """Secrets found against clean files that raise an alarm: the trade-off a user sees."""
    fig, ax = plt.subplots(figsize=(6.4, 5.4), dpi=150)
    for (name, rows), colour in zip(curves.items(), ("tab:blue", "silver"), strict=False):
        ax.plot(
            [r["files_with_fp_per_1k"] for r in rows],
            [r["secret_recall_end_to_end"] for r in rows],
            marker=".",
            color=colour,
            label=name,
        )
    for (name, (x, y)), colour in zip(operating.items(), ("tab:blue", "tab:red"), strict=False):
        ax.scatter([x], [y], zorder=5, marker="D", s=36, color=colour, label=name)
    ax.scatter([stage1[0]], [stage1[1]], color="black", zorder=5, label="stage-1 alone")
    ax.set_xscale("symlog", linthresh=1)
    ax.set_xlabel("Clean files raising an alarm, per 1,000")
    ax.set_ylabel("Secrets found (rules + model)")
    ax.grid(alpha=0.3)
    ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.14), ncol=2, fontsize=8, frameon=False)
    ax.set_title("Recall against false alarms, held-out repositories")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def plot_reliability(rel: pd.DataFrame, path: str) -> None:
    fig, ax = plt.subplots(figsize=(4.8, 4.8), dpi=150)
    r = rel[rel["count"] > 0]
    ax.plot([0, 1], [0, 1], linestyle="--", color="gray", linewidth=1)
    ax.plot(r["mean_predicted"], r["observed_rate"], marker="o")
    ax.set_xlabel("Mean calibrated probability")
    ax.set_ylabel("Observed positive rate")
    ax.set_title("Reliability (test)")
    ax.grid(alpha=0.3)
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def plot_lofo(lofo: pd.DataFrame, path: str) -> None:
    fams = sorted(lofo["family"].unique())
    fig, ax = plt.subplots(figsize=(8.5, 4.6), dpi=150)
    width = 0.2
    x = np.arange(len(fams))
    bars = [("agnostic", "recall_id", "ID (agnostic)")] + [(v, "recall_lofo", f"LOFO ({v})") for v in VARIANTS]
    for i, (variant, col, label) in enumerate(bars):
        sub = lofo[lofo["variant"] == variant].set_index("family").reindex(fams)
        ax.bar(x + (i - 1.5) * width, sub[col].to_numpy(), width, label=label)
    ax.set_xticks(x, fams, rotation=30, ha="right")
    ax.set_ylabel("Secret recall at τ (model only)")
    ax.set_ylim(0, 1.05)
    ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.2), ncol=4, fontsize=8, frameon=False)
    ax.grid(axis="y", alpha=0.3)
    ax.set_title("Leave-one-family-out recall (held-out family never seen in training)")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def describe(key: str, res: dict[str, Any]) -> str:
    c = res["clean_files"]
    return (
        f"{key} [{res['split']}]: PR-AUC {res['pr_auc']:.4f}, secrets found {res['secret_level']['recall_end_to_end']:.4f} "
        f"(model {res['secret_level']['recall_model']:.4f}, high {res['secret_level_high']['recall_model']:.4f}), clean files "
        f"alarmed per 1k {c['model_at_tau']['files_with_fp_per_1k']:.2f} (high {c['model_at_tau_high']['files_with_fp_per_1k']:.2f}, "
        f"stage-1 {c['stage1_alone']['files_with_fp_per_1k']:.1f}), novel {res['novel_vendors']['recall_model']:.4f}, "
        f"tau {res['tau']:.4f}/{res['tau_high']:.4f}, trees {res['n_trees']}"
        + (
            "".join(
                f"; human-labelled {k}: P {h[k]['precision_on_labelled']:.3f} R {h[k]['recall']:.3f} F1 {h[k]['f1']:.3f} U {h[k]['lines_unlabelled']}"
                for k in ("rules_and_model", "rules_and_model_high", "stage1_alone")
            )
            if (h := res["human_labelled"])
            else ""
        )
    )


def full_result(data: Data, m: Calibrated, vocab: list[str] | None, split: str) -> dict[str, Any]:
    res = evaluate_split(data, m, vocab, split)
    res["novel_vendors"] = novel_eval_recall(data, m, vocab, split)
    res["n_trees"] = m.n_trees
    res["human_labelled"] = cred_metrics(data, m, vocab, split)
    res.update(
        {k: m.extra[k] for k in ("n_train", "n_train_pos", "n_ambiguous_dropped", "n_train_human_labelled_secrets")}
    )
    return res


def value_shape(token: str) -> str:
    """`hunter2!` -> `a6 0 #`: what kind of value it was, without showing it."""
    out: list[tuple[str, int]] = []
    for c in token:
        k = "a" if c.islower() else "A" if c.isupper() else "0" if c.isdigit() else "#"
        out = [*out[:-1], (k, out[-1][1] + 1)] if out and out[-1][0] == k else [*out, (k, 1)]
    return " ".join(k if n == 1 else f"{k}{n}" for k, n in out)


def validation_report(data: Data, m: Calibrated, vocab: list[str] | None, limit: int = 250) -> str:
    """Where the model is wrong on validation data: missed secrets by format and place,
    and the clean files with a false alarm. Names places and shapes, never a value."""
    va = subset(data, "val")
    p = m.prob(design_matrix(va, data.xcols, m.extra["variant"], vocab))
    pos = va["label"].to_numpy() == 1
    best = va[pos].assign(p=np.where(va.loc[pos, "rule"].astype(bool), 1.0, p[pos]))
    best = best.sort_values("p").drop_duplicates("secret_id", keep="last")
    low = best[best["p"] < m.tau]
    _, unproposed = secret_ids("val", ("provider",))
    out = [f"{len(best)} secrets proposed, {len(low)} of them rejected, {len(unproposed)} never proposed"]
    for by in ("format", "template", "ident_kind"):
        g = best.assign(missed=best["p"] < m.tau).groupby(by, observed=True)["missed"].agg(["sum", "count"])
        out.append(g[g["sum"] > 0].sort_values("sum", ascending=False).head(15).to_string())
    for r in low.head(limit).itertuples():
        out.append(f"rejected p={r.p:.3f} {r.format} in {r.template}, name {r.ident_kind}: {value_shape(str(r.tok))}")
    worst = va[~pos].assign(p=p[~pos]).sort_values("p", ascending=False).drop_duplicates(["repo", "path"])
    for r in worst[worst["p"] >= m.tau].head(limit).itertuples():
        out.append(f"alarm p={r.p:.3f} {r.repo} {r.path}:{r.line} {r.ntype}/{r.ident_kind}: {value_shape(str(r.tok))}")
    return "\n".join(out)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--kinds", nargs="+", default=["hgb", "lgbm"])
    ap.add_argument("--variants", nargs="+", default=list(VARIANTS), choices=VARIANTS)
    ap.add_argument("--skip-lofo", action="store_true")
    ap.add_argument("--final", action="store_true", help="also evaluate on the test repositories and write the results")
    args = ap.parse_args(argv)
    if args.final and (args.skip_lofo or set(args.variants) != set(VARIANTS)):
        ap.error("--final needs every variant and LOFO")

    t0 = time.time()
    # Asked for first: nothing that can fail may stand between scoring the test data and writing it down.
    schema_version = json.loads(
        subprocess.run(
            ["node", str(REPO_ROOT / "out/ml/featurize.cjs"), "schema"], capture_output=True, text=True, check=True
        ).stdout
    )["version"]
    data = load()
    check_no_leakage(data)
    digest = inputs_digest()
    model_dir = data_dir() / "models"
    model_dir.mkdir(parents=True, exist_ok=True)

    val_results: dict[str, dict[str, Any]] = {}
    fitted: dict[str, tuple[Calibrated, list[str] | None]] = {}
    for variant in args.variants:
        for kind in args.kinds:
            key = f"{variant}/{kind}"
            t = time.time()
            m, vocab = fit_or_resume(data, variant, kind, args.seed, digest)
            res = full_result(data, m, vocab, "val")
            res["train_seconds"] = round(time.time() - t, 1)
            val_results[key] = strip_private(res)  # the per-candidate tables are only plotted for test
            del res["_te"], res["_p"], res["_y"], res["_flag"]
            fitted[key] = (m, vocab)
            blob = pickle.dumps(m)
            (model_dir / f"{variant}__{kind}.pkl").write_bytes(blob)
            # export.py verifies this digest before unpickling.
            (model_dir / f"{variant}__{kind}.pkl.sha256").write_text(hashlib.sha256(blob).hexdigest(), encoding="ascii")
            print(f"[eval] {describe(key, res)}, {res['train_seconds']} s", flush=True)

    # Model kind per variant: most validation secrets found at the same false-alarm budget (ADR-0003).
    def val_score(key: str) -> tuple[float, float]:
        return val_results[key]["secret_level"]["recall_model"], val_results[key]["pr_auc"]

    best_kind = {v: max(args.kinds, key=lambda k, v=v: val_score(f"{v}/{k}")) for v in args.variants}  # type: ignore[misc]

    lofo_rows: list[dict[str, Any]] = []
    if not args.skip_lofo:
        splits = ("val", "test") if args.final else ("val",)
        for variant in args.variants:
            kind = best_kind[variant]
            id_m, id_vocab = fitted[f"{variant}/{kind}"]
            for fam in PROVIDER_FAMILIES:
                rows = lofo_family(data, variant, kind, args.seed, fam, id_m, id_vocab, splits, digest)
                lofo_rows += rows
                print(
                    f"[lofo] {variant}/{kind} -{fam} [val]: recall ID {rows[0]['recall_id']:.3f} -> LOFO {rows[0]['recall_lofo']:.3f}",
                    flush=True,
                )
    lofo = pd.DataFrame(lofo_rows)

    def mean_lofo(v: str, split: str, col: str = "recall_lofo") -> float:
        if not len(lofo):
            return float("nan")
        return float(lofo.loc[(lofo["variant"] == v) & (lofo["split"] == split), col].mean())

    for v in args.variants:
        print(f"[lofo] {v}: mean validation recall {mean_lofo(v, 'val'):.4f}", flush=True)
    if not args.final:
        for v in args.variants:
            if v != "vendor_identity":
                print(f"[report] {v}/{best_kind[v]}\n{validation_report(data, *fitted[f'{v}/{best_kind[v]}'])}")
        print(f"[eval] development run, {time.time() - t0:.0f} s; test data not used")
        return 0

    # Shipped model, decided on validation only: agnostic_novel if it generalises at least as well to
    # unseen families and finds at most 0.5 points fewer known secrets, else agnostic.
    a_key, c_key = f"agnostic/{best_kind['agnostic']}", f"agnostic_novel/{best_kind['agnostic_novel']}"
    ship = (
        c_key
        if mean_lofo("agnostic_novel", "val") >= mean_lofo("agnostic", "val")
        and val_score(c_key)[0] >= val_score(a_key)[0] - 0.005
        else a_key
    )
    print(f"[eval] shipping {ship} (chosen on validation); now evaluating on test", flush=True)

    test_results = {key: full_result(data, m, vocab, "test") for key, (m, vocab) in fitted.items()}
    for key, res in test_results.items():
        print(f"[test] {describe(key, res)}", flush=True)
    shipped = test_results[ship]

    # Written before any table or plot: a failure there must not cost the one-time result.
    metrics = {
        "git_sha": git_sha(),
        "seed": args.seed,
        "feature_schema_version": schema_version,
        "dataset": {
            "candidates_by_split": {s: int((data.cands["split"] == s).sum()) for s in ("train", "val", "test")},
            "positives_by_split": {
                s: int(((data.cands["split"] == s) & (data.cands["label"] == 1)).sum())
                for s in ("train", "val", "test")
            },
            "negative_files_by_split": data.n_files,
            "extractor_misses": int(len(data.misses)),
        },
        "operating_point": {
            "budget_clean_files_per_1k": BUDGET_FILES_PER_1K,
            "budget_clean_files_per_1k_high": BUDGET_FILES_PER_1K_HIGH,
            "budget_holds_for": "90% of random sets of 15 validation repositories",
            "set_on": "val",
        },
        "selection": {
            "decided_on": "val",
            "val_secret_recall_model": {k: v["secret_level"]["recall_model"] for k, v in val_results.items()},
            "val_pr_auc": {k: v["pr_auc"] for k, v in val_results.items()},
            "val_lofo_mean_recall": {v: mean_lofo(v, "val") for v in VARIANTS},
            "best_kind": best_kind,
            "shipped": ship,
            # export.py refuses any other model.
            "shipped_model_sha256": (model_dir / f"{ship.replace('/', '__')}.pkl.sha256").read_text(encoding="ascii"),
            "rule": "agnostic_novel if its mean validation LOFO recall >= agnostic's and its validation secret recall is within 0.005, else agnostic",
        },
        "validation": {k: strip_private(v) for k, v in val_results.items()},
        "in_distribution": {k: strip_private(v) for k, v in test_results.items()},
        "lofo_mean_recall": {v: mean_lofo(v, "test") for v in VARIANTS},
        "lofo_mean_gap": {v: mean_lofo(v, "test", "gap") for v in VARIANTS},
        "environment": {
            "python": platform.python_version(),
            "sklearn": sklearn.__version__,
            "lightgbm": lightgbm.__version__,
            "machine": platform.processor() or platform.machine(),
            "threads": int(__import__("os").environ.get("AEGIS_ML_THREADS", "4")),
        },
        "wall_seconds": round(time.time() - t0, 1),
    }
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    (RESULTS_DIR / "metrics.json").write_text(
        json.dumps(metrics, indent=2, default=float) + "\n", encoding="utf-8", newline="\n"
    )

    lofo.to_csv(RESULTS_DIR / "lofo.csv", index=False)
    plot_lofo(lofo[lofo["split"] == "test"], str(RESULTS_DIR / "lofo.png"))
    per_group_recall(shipped, "family").to_csv(RESULTS_DIR / "per_family_recall.csv", index=False)
    per_group_recall(shipped, "format").to_csv(RESULTS_DIR / "per_format_recall.csv", index=False)
    negative_type_rates(shipped).to_csv(RESULTS_DIR / "negatives_by_type.csv", index=False)
    rel = reliability(shipped["_y"], shipped["_p"])
    rel.to_csv(RESULTS_DIR / "reliability.csv", index=False)
    plot_reliability(rel, str(RESULTS_DIR / "reliability.png"))

    shown = [f"vendor_identity/{best_kind['vendor_identity']}", a_key, c_key]
    alarm_rows = [{"model": k, "split": "test", **r} for k in shown for r in test_results[k]["curve"]]
    pd.DataFrame(alarm_rows).to_csv(RESULTS_DIR / "alarm_curve.csv", index=False)
    clean = shipped["clean_files"]
    plot_alarm_curve(
        {k: test_results[k]["curve"] for k in (a_key, c_key)},
        {
            "shipped, warning threshold": (
                clean["model_at_tau"]["files_with_fp_per_1k"],
                shipped["secret_level"]["recall_end_to_end"],
            ),
            "shipped, high-severity threshold": (
                clean["model_at_tau_high"]["files_with_fp_per_1k"],
                shipped["secret_level_high"]["recall_end_to_end"],
            ),
        },
        (clean["stage1_alone"]["files_with_fp_per_1k"], shipped["stage1_alone"]["recall_secrets"]),
        str(RESULTS_DIR / "alarm_curve.png"),
    )
    curves = {}
    pr_rows = []
    for key in shown:
        r = test_results[key]
        prec, rec, thr = precision_recall_curve(r["_y"], r["_p"])
        curves[key] = (prec, rec)
        for i in range(0, len(thr), max(1, len(thr) // 400)):
            pr_rows.append(
                {"model": key, "threshold": float(thr[i]), "precision": float(prec[i]), "recall": float(rec[i])}
            )
    pd.DataFrame(pr_rows).to_csv(RESULTS_DIR / "pr_curve.csv", index=False)
    s1 = shipped["stage1_alone"]
    plot_pr(curves, (s1["precision"], s1["recall"]), str(RESULTS_DIR / "pr_curve.png"))

    print(f"[eval] shipped {ship}; results in {RESULTS_DIR}; {metrics['wall_seconds']} s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
