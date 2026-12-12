"""Train, calibrate and evaluate stage-2; write every result file.

    python -m aegis_ml.evaluate [--seed 7] [--kinds hgb lgbm]

Steps
  1. In-distribution (ID): for each feature variant
       vendor_identity  v2 features + rule flag + one-hot 4-char token prefix (ablation a)
       agnostic         v2 features only                                         (ablation b)
       agnostic_novel   v2 features, training augmented with novel vendors        (ablation c)
     and each model kind (HistGradientBoosting, LightGBM): train on `train`,
     calibrate (isotonic) and pick τ (precision ≥ 0.95) on `val`, evaluate on `test`.
  2. Leave-one-family-out (LOFO): for every provider family F and variant,
     retrain without F's positives (train and val), then measure recall on F's
     test secrets. The gap to the ID model's recall on the same secrets is the
     out-of-distribution (OOD) recall gap.
  3. End-to-end comparison against stage-1 alone (ADR-0001 decision rule).

Results go to docs/results/stage2/ (JSON, CSV, PNG; no tokens); fitted
models are pickled under $AEGIS_DATA_DIR/models/ for `aegis_ml.export`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pickle
import platform
import subprocess
import sys
import time
from typing import Any

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
from sklearn.metrics import precision_recall_curve  # noqa: E402

from aegis_ml.dataset import Data, check_no_leakage, load, subset  # noqa: E402
from aegis_ml.generators import FAMILIES  # noqa: E402
from aegis_ml.metrics import expected_calibration_error, pr_auc, prf, reliability, secret_level_recall  # noqa: E402
from aegis_ml.models import Calibrated, design_matrix, fit_calibrated, vendor_identity_columns  # noqa: E402
from aegis_ml.paths import REPO_ROOT, RESULTS_DIR, data_dir  # noqa: E402

VARIANTS = ("vendor_identity", "agnostic", "agnostic_novel")
PROVIDER_FAMILIES = [f for f in FAMILIES]


def train_sets(variant: str) -> tuple[str, ...]:
    return ("provider", "novel_aug") if variant == "agnostic_novel" else ("provider",)


def fit_variant(
    data: Data, variant: str, kind: str, seed: int, exclude_family: str | None = None
) -> tuple[Calibrated, list[str] | None]:
    tr = subset(data, "train", exclude_family=exclude_family, sets=train_sets(variant))
    va = subset(data, "val", exclude_family=exclude_family)
    vocab = vendor_identity_columns(tr) if variant == "vendor_identity" else None
    Xtr = design_matrix(tr, data.xcols, variant, vocab)
    Xva = design_matrix(va, data.xcols, variant, vocab)
    m = fit_calibrated(kind, Xtr, tr["label"].to_numpy(), Xva, va["label"].to_numpy(), seed, data.xcols)
    m.extra = {"variant": variant, "vocab": vocab, "n_train": int(len(tr)), "n_train_pos": int(tr["label"].sum())}
    return m, vocab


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


def evaluate_on_test(
    data: Data, m: Calibrated, vocab: list[str] | None, sets: tuple[str, ...] = ("provider",)
) -> dict[str, Any]:
    te = subset(data, "test", sets=sets)
    X = design_matrix(te, data.xcols, m.extra["variant"], vocab)
    p = m.prob(X)
    y = te["label"].to_numpy()
    flag2 = p >= m.tau
    rule = te["rule"].to_numpy().astype(bool)
    s1 = te["s1"].to_numpy() >= 1
    ids, misses = secret_ids("test", sets)
    pos_mask = y == 1
    sl_model = secret_level_recall(
        te.loc[pos_mask, "secret_id"],
        flag2[pos_mask],
        rule[pos_mask],
        ids,
        pd.Index(misses.loc[misses["rule"] == 1, "id"]),
    )
    sl_stage1 = secret_level_recall(
        te.loc[pos_mask, "secret_id"],
        s1[pos_mask],
        np.zeros(pos_mask.sum(), bool),
        ids,
        pd.Index(misses.loc[misses["s1"] >= 1, "id"]),
    )
    neg = y == 0
    n_files = data.n_files["test"]
    mb = data.bytes_by_split["test"] / 1e6
    system_flag = flag2 | rule
    return {
        "candidates": int(len(te)),
        "positive_candidates": int(pos_mask.sum()),
        "pr_auc": pr_auc(y, p),
        "tau": m.tau,
        "tau_high": m.tau_high,
        "candidate_level": prf(y, flag2).as_dict(),
        "ece": expected_calibration_error(y, p),
        "secret_level": sl_model,
        "end_to_end": {
            "stage1_plus_stage2": {
                **prf(y, system_flag).as_dict(),
                "recall_secrets": sl_model["recall_end_to_end"],
                "fp_per_1k_files": float(np.sum(system_flag & neg) / n_files * 1000),
                "fp_per_mb": float(np.sum(system_flag & neg) / mb),
            },
            "stage1_alone": {
                **prf(y, s1).as_dict(),
                "recall_secrets": sl_stage1["recall_end_to_end"],
                "fp_per_1k_files": float(np.sum(s1 & neg) / n_files * 1000),
                "fp_per_mb": float(np.sum(s1 & neg) / mb),
            },
            "test_negative_files": n_files,
            "test_negative_mb": mb,
        },
        "_p": p,
        "_y": y,
        "_te": te,
        "_flag": flag2,
    }


def per_group_recall(res: dict[str, Any], by: str) -> pd.DataFrame:
    te: pd.DataFrame = res["_te"]
    flag = res["_flag"]
    rows = []
    pos = te["label"].to_numpy() == 1
    ids_all, misses = secret_ids("test")
    pos_df = pd.read_parquet(
        data_dir() / "datasets" / "positives.parquet",
        columns=["id", "kind", "split", "set", "family", "format", "rule", "s1"],
    )
    pos_df = pos_df[(pos_df["split"] == "test") & (pos_df["set"] == "provider")]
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
    data: Data, variant: str, kind: str, seed: int, family: str, id_model: Calibrated, id_vocab: list[str] | None
) -> dict[str, Any]:
    m, vocab = fit_variant(data, variant, kind, seed, exclude_family=family)
    te = subset(data, "test", only_family=family)
    y = te["label"].to_numpy()
    p_lofo = m.prob(design_matrix(te, data.xcols, variant, vocab))
    p_id = id_model.prob(design_matrix(te, data.xcols, variant, id_vocab))
    ids, misses = secret_ids("test", family=family)
    pos = y == 1
    no_rule = np.zeros(pos.sum(), bool)
    r_lofo = secret_level_recall(te.loc[pos, "secret_id"], (p_lofo >= m.tau)[pos], no_rule, ids, pd.Index([]))
    r_id = secret_level_recall(te.loc[pos, "secret_id"], (p_id >= id_model.tau)[pos], no_rule, ids, pd.Index([]))
    return {
        "variant": variant,
        "family": family,
        "secrets": r_lofo["secrets"],
        "recall_id": r_id["recall_model"],
        "recall_lofo": r_lofo["recall_model"],
        "gap": r_id["recall_model"] - r_lofo["recall_model"],
        "pr_auc_id": pr_auc(y, p_id),
        "pr_auc_lofo": pr_auc(y, p_lofo),
        "tau_lofo": m.tau,
    }


def novel_eval_recall(data: Data, m: Calibrated, vocab: list[str] | None) -> dict[str, Any]:
    te = subset(data, "test", sets=("novel_eval",), only_family="novel")
    y = te["label"].to_numpy()
    p = m.prob(design_matrix(te, data.xcols, m.extra["variant"], vocab))
    ids, misses = secret_ids("test", sets=("novel_eval",))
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
    fig, ax = plt.subplots(figsize=(8.5, 4.2), dpi=150)
    width = 0.2
    x = np.arange(len(fams))
    bars = [("agnostic", "recall_id", "ID (agnostic)")] + [(v, "recall_lofo", f"LOFO ({v})") for v in VARIANTS]
    for i, (variant, col, label) in enumerate(bars):
        sub = lofo[lofo["variant"] == variant].set_index("family").reindex(fams)
        ax.bar(x + (i - 1.5) * width, sub[col].to_numpy(), width, label=label)
    ax.set_xticks(x, fams, rotation=30, ha="right")
    ax.set_ylabel("Secret recall at τ (model only)")
    ax.set_ylim(0, 1.05)
    ax.legend(fontsize=7, ncol=2)
    ax.grid(axis="y", alpha=0.3)
    ax.set_title("Leave-one-family-out recall (held-out family never seen in training)")
    fig.tight_layout()
    fig.savefig(path)
    plt.close(fig)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--kinds", nargs="+", default=["hgb", "lgbm"])
    ap.add_argument("--skip-lofo", action="store_true")
    args = ap.parse_args(argv)

    t0 = time.time()
    data = load()
    check_no_leakage(data)
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    model_dir = data_dir() / "models"
    model_dir.mkdir(parents=True, exist_ok=True)

    id_results: dict[str, dict[str, Any]] = {}
    fitted: dict[str, tuple[Calibrated, list[str] | None]] = {}
    val_prauc: dict[str, float] = {}
    for variant in VARIANTS:
        for kind in args.kinds:
            key = f"{variant}/{kind}"
            t = time.time()
            m, vocab = fit_variant(data, variant, kind, args.seed)
            va = subset(data, "val")
            val_prauc[key] = pr_auc(va["label"].to_numpy(), m.prob(design_matrix(va, data.xcols, variant, vocab)))
            res = evaluate_on_test(data, m, vocab)
            res["novel_vendors"] = novel_eval_recall(data, m, vocab)
            res["val_pr_auc"] = val_prauc[key]
            res["train_seconds"] = round(time.time() - t, 1)
            res["n_trees"] = m.n_trees
            res["n_train"] = m.extra["n_train"]
            res["n_train_pos"] = m.extra["n_train_pos"]
            id_results[key] = res
            fitted[key] = (m, vocab)
            blob = pickle.dumps(m)
            (model_dir / f"{variant}__{kind}.pkl").write_bytes(blob)
            # export.py verifies this digest before unpickling.
            (model_dir / f"{variant}__{kind}.pkl.sha256").write_text(hashlib.sha256(blob).hexdigest(), encoding="ascii")
            print(
                f"[eval] {key}: val PR-AUC {val_prauc[key]:.4f}, test PR-AUC {res['pr_auc']:.4f}, "
                f"secret recall (model) {res['secret_level']['recall_model']:.3f}, {res['train_seconds']} s",
                flush=True,
            )

    # model kind chosen per variant by validation PR-AUC (ADR-0003)
    best_kind = {v: max(args.kinds, key=lambda k, v=v: val_prauc[f"{v}/{k}"]) for v in VARIANTS}  # type: ignore[misc]

    lofo_rows: list[dict[str, Any]] = []
    if not args.skip_lofo:
        for variant in VARIANTS:
            kind = best_kind[variant]
            id_m, id_vocab = fitted[f"{variant}/{kind}"]
            for fam in PROVIDER_FAMILIES:
                t = time.time()
                row = lofo_family(data, variant, kind, args.seed, fam, id_m, id_vocab)
                row["kind"] = kind
                row["seconds"] = round(time.time() - t, 1)
                lofo_rows.append(row)
                print(
                    f"[lofo] {variant}/{kind} -{fam}: recall ID {row['recall_id']:.3f} -> LOFO {row['recall_lofo']:.3f}",
                    flush=True,
                )
    lofo = pd.DataFrame(lofo_rows)
    if len(lofo):
        lofo.to_csv(RESULTS_DIR / "lofo.csv", index=False)
        plot_lofo(lofo, str(RESULTS_DIR / "lofo.png"))

    # shipped model: agnostic_novel if it has the better mean LOFO recall and its ID PR-AUC is within 0.005, else agnostic
    def mean_lofo(v: str) -> float:
        return float(lofo.loc[lofo["variant"] == v, "recall_lofo"].mean()) if len(lofo) else float("nan")

    a_key, c_key = f"agnostic/{best_kind['agnostic']}", f"agnostic_novel/{best_kind['agnostic_novel']}"
    ship = (
        c_key
        if (
            mean_lofo("agnostic_novel") >= mean_lofo("agnostic")
            and id_results[c_key]["pr_auc"] >= id_results[a_key]["pr_auc"] - 0.005
        )
        else a_key
    )
    shipped = id_results[ship]

    # detail tables for the shipped model
    per_family = per_group_recall(shipped, "family")
    per_format = per_group_recall(shipped, "format")
    per_family.to_csv(RESULTS_DIR / "per_family_recall.csv", index=False)
    per_format.to_csv(RESULTS_DIR / "per_format_recall.csv", index=False)
    ntypes = negative_type_rates(shipped)
    ntypes.to_csv(RESULTS_DIR / "negatives_by_type.csv", index=False)
    rel = reliability(shipped["_y"], shipped["_p"])
    rel.to_csv(RESULTS_DIR / "reliability.csv", index=False)
    plot_reliability(rel, str(RESULTS_DIR / "reliability.png"))

    curves = {}
    pr_rows = []
    for key in (f"vendor_identity/{best_kind['vendor_identity']}", a_key, c_key):
        r = id_results[key]
        prec, rec, thr = precision_recall_curve(r["_y"], r["_p"])
        curves[key] = (prec, rec)
        step = max(1, len(thr) // 400)
        for i in range(0, len(thr), step):
            pr_rows.append(
                {"model": key, "threshold": float(thr[i]), "precision": float(prec[i]), "recall": float(rec[i])}
            )
    pd.DataFrame(pr_rows).to_csv(RESULTS_DIR / "pr_curve.csv", index=False)
    s1 = shipped["end_to_end"]["stage1_alone"]
    plot_pr(curves, (s1["precision"], s1["recall"]), str(RESULTS_DIR / "pr_curve.png"))

    import lightgbm
    import sklearn

    metrics = {
        "git_sha": git_sha(),
        "seed": args.seed,
        "feature_schema_version": json.loads(
            subprocess.run(
                ["node", str(REPO_ROOT / "out/ml/featurize.cjs"), "schema"], capture_output=True, text=True, check=True
            ).stdout
        )["version"],
        "dataset": {
            "candidates_by_split": {s: int((data.cands["split"] == s).sum()) for s in ("train", "val", "test")},
            "positives_by_split": {
                s: int(((data.cands["split"] == s) & (data.cands["label"] == 1)).sum())
                for s in ("train", "val", "test")
            },
            "negative_files_by_split": data.n_files,
            "extractor_misses": int(len(data.misses)),
        },
        "selection": {
            "val_pr_auc": val_prauc,
            "best_kind": best_kind,
            "shipped": ship,
            "rule": "agnostic_novel if mean LOFO recall >= agnostic and test PR-AUC within 0.005, else agnostic",
        },
        "in_distribution": {k: strip_private(v) for k, v in id_results.items()},
        "lofo_mean_recall": {v: mean_lofo(v) for v in VARIANTS},
        "lofo_mean_gap": {
            v: float(lofo.loc[lofo["variant"] == v, "gap"].mean()) if len(lofo) else float("nan") for v in VARIANTS
        },
        "environment": {
            "python": platform.python_version(),
            "sklearn": sklearn.__version__,
            "lightgbm": lightgbm.__version__,
            "machine": platform.processor() or platform.machine(),
            "threads": int(__import__("os").environ.get("AEGIS_ML_THREADS", "4")),
        },
        "wall_seconds": round(time.time() - t0, 1),
    }
    (RESULTS_DIR / "metrics.json").write_text(
        json.dumps(metrics, indent=2, default=float) + "\n", encoding="utf-8", newline="\n"
    )
    print(f"[eval] shipped {ship}; results in {RESULTS_DIR}; {metrics['wall_seconds']} s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
