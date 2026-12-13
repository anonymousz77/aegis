"""Write docs/results/stage2/metrics.json for the final run of 2026-12-13.

    python -m aegis_ml.finish_report

That run scored the test repositories once, wrote its tables and plots, and then stopped
before metrics.json because Node could not be started (the machine was out of memory).
Scoring the test repositories again was ruled out, so this module never does it:

  * test figures are read from the run's own output (final-run.log, rounded as printed, and
    the CSV files it wrote);
  * validation figures are computed again from the saved models and must print exactly the
    lines in the log, which shows that these are the models the run evaluated.
"""

from __future__ import annotations

import json
import platform
import re
import sys
from typing import Any

import pandas as pd

from aegis_ml.dataset import load
from aegis_ml.evaluate import (
    VARIANTS,
    describe,
    full_result,
    git_sha,
    plot_alarm_curve,
    plot_lofo,
    strip_private,
)
from aegis_ml.export import load_pickled_model
from aegis_ml.featurize_client import schema
from aegis_ml.models import BUDGET_FILES_PER_1K, BUDGET_FILES_PER_1K_HIGH
from aegis_ml.paths import RESULTS_DIR

SEED = 7
LINE = re.compile(
    r"^\[(?P<stage>eval|test)\] (?P<key>\w+/\w+) \[(?P<split>val|test)\]: PR-AUC (?P<pr_auc>[\d.]+), "
    r"secrets found (?P<found>[\d.]+) \(model (?P<model>[\d.]+), high (?P<high>[\d.]+)\), "
    r"clean files alarmed per 1k (?P<fp>[\d.]+) \(high (?P<fp_high>[\d.]+), stage-1 (?P<fp_s1>[\d.]+)\), "
    r"novel (?P<novel>[\d.]+), tau (?P<tau>[\d.]+)/(?P<tau_high>[\d.]+), trees (?P<trees>\d+)"
)
SHIPPING = re.compile(r"^\[eval\] shipping (\S+) \(chosen on validation\); now evaluating on test$", re.M)


def alarms(per_1k: str, files: int) -> dict[str, float]:
    """One file moves the rate by more than the rounding of the log, so the count is exact."""
    digits = len(per_1k.split(".")[1])
    count = round(float(per_1k) * files / 1000)
    rate = count / files * 1000
    if f"{rate:.{digits}f}" != per_1k:
        raise ValueError(f"{per_1k} per 1k is not a whole number of {files} files")
    return {"files_with_fp": count, "files_with_fp_per_1k": rate}


def logged_result(line: re.Match[str], files: int) -> dict[str, Any]:
    g = line.groupdict()
    return {
        "split": g["split"],
        "pr_auc": float(g["pr_auc"]),
        "tau": float(g["tau"]),
        "tau_high": float(g["tau_high"]),
        "secret_level": {"recall_end_to_end": float(g["found"]), "recall_model": float(g["model"])},
        "secret_level_high": {"recall_model": float(g["high"])},
        "clean_files": {
            "files": files,
            "model_at_tau": alarms(g["fp"], files),
            "model_at_tau_high": alarms(g["fp_high"], files),
            "stage1_alone": alarms(g["fp_s1"], files),
        },
        "novel_vendors": {"recall_model": float(g["novel"])},
        "n_trees": int(g["trees"]),
    }


def redraw(shipped: str, result: dict[str, Any], curve: pd.DataFrame, lofo: pd.DataFrame) -> None:
    """The two plots whose legend covered data, drawn again from the CSV files of the run."""
    families = pd.read_csv(RESULTS_DIR / "per_family_recall.csv")
    stage1 = float((families["secrets"] * families["recall_stage1_alone"]).sum() / families["secrets"].sum())
    rows = curve[curve["model"] == shipped]
    clean = result["clean_files"]
    # The log has no end-to-end recall at the high threshold; the curve has it at the same number of alarms.
    high = clean["model_at_tau_high"]
    at_high = rows.loc[rows["files_with_fp"] == high["files_with_fp"], "secret_recall_end_to_end"].item()
    plot_alarm_curve(
        {str(k): g.to_dict("records") for k, g in curve.groupby("model") if str(k).startswith("agnostic")},
        {
            "shipped, warning threshold": (
                clean["model_at_tau"]["files_with_fp_per_1k"],
                result["secret_level"]["recall_end_to_end"],
            ),
            "shipped, high-severity threshold": (high["files_with_fp_per_1k"], at_high),
        },
        (clean["stage1_alone"]["files_with_fp_per_1k"], stage1),
        str(RESULTS_DIR / "alarm_curve.png"),
    )
    plot_lofo(lofo[lofo["split"] == "test"], str(RESULTS_DIR / "lofo.png"))


def main() -> int:
    log = (RESULTS_DIR / "final-run.log").read_text(encoding="utf-8")
    lines = [m for m in map(LINE.match, log.splitlines()) if m]
    logged_val = {m["key"]: m for m in lines if m["stage"] == "eval"}
    logged_test = {m["key"]: m for m in lines if m["stage"] == "test"}
    shipping = SHIPPING.findall(log)
    if len(shipping) != 1 or len(logged_val) != 6 or set(logged_val) != set(logged_test):
        raise SystemExit("final-run.log is not the log of one complete final run")

    data = load()
    val_results: dict[str, dict[str, Any]] = {}
    for key, line in logged_val.items():
        m = load_pickled_model(*key.split("/"))
        res = full_result(data, m, m.extra["vocab"], "val")
        now = f"[eval] {describe(key, res)}"
        if not line.string.startswith(now):
            raise SystemExit(f"{key}: the saved model is not the one in the log\n  log: {line.string}\n  now: {now}")
        val_results[key] = strip_private(res)
        print(f"[report] {key}: validation figures equal the log", flush=True)

    files = data.n_files["test"]
    test_results = {key: logged_result(line, files) for key, line in logged_test.items()}
    curve = pd.read_csv(RESULTS_DIR / "alarm_curve.csv")
    for key, rows in curve.groupby("model"):
        test_results[str(key)]["curve"] = rows.drop(columns=["model", "split"]).to_dict("records")
    lofo = pd.read_csv(RESULTS_DIR / "lofo.csv")
    redraw(shipping[0], test_results[shipping[0]], curve, lofo)

    def mean_lofo(split: str, col: str) -> dict[str, float]:
        rows = lofo[lofo["split"] == split]
        return {v: float(rows.loc[rows["variant"] == v, col].mean()) for v in VARIANTS}

    import lightgbm
    import sklearn

    cands = data.cands
    metrics = {
        "provenance": {
            "test_scored": "once, 2026-12-13",
            "note": "The final run stopped after scoring the test repositories and before writing this file. "
            "Test figures come from final-run.log (rounded as printed there) and the CSV files of that run; "
            "validation figures were computed again from the saved models and equal the log.",
            "written_by": "python -m aegis_ml.finish_report",
        },
        "git_sha": git_sha(),
        "seed": SEED,
        "feature_schema_version": schema()["version"],
        "dataset": {
            "candidates_by_split": {s: int((cands["split"] == s).sum()) for s in ("train", "val", "test")},
            "positives_by_split": {
                s: int(((cands["split"] == s) & (cands["label"] == 1)).sum()) for s in ("train", "val", "test")
            },
            "negative_files_by_split": data.n_files,
            "extractor_misses": int(len(data.misses)),
        },
        "operating_point": {
            "budget_clean_files_per_1k": BUDGET_FILES_PER_1K,
            "budget_clean_files_per_1k_high": BUDGET_FILES_PER_1K_HIGH,
            "set_on": "val",
        },
        "selection": {
            "decided_on": "val",
            "val_secret_recall_model": {k: v["secret_level"]["recall_model"] for k, v in val_results.items()},
            "val_pr_auc": {k: v["pr_auc"] for k, v in val_results.items()},
            "val_lofo_mean_recall": mean_lofo("val", "recall_lofo"),
            "shipped": shipping[0],
            "rule": "agnostic_novel if its mean validation LOFO recall >= agnostic's and its validation secret recall is within 0.005, else agnostic",
        },
        "validation": val_results,
        "in_distribution": test_results,
        "lofo_mean_recall": mean_lofo("test", "recall_lofo"),
        "lofo_mean_gap": mean_lofo("test", "gap"),
        "environment": {
            "python": platform.python_version(),
            "sklearn": sklearn.__version__,
            "lightgbm": lightgbm.__version__,
            "machine": platform.processor() or platform.machine(),
        },
    }
    (RESULTS_DIR / "metrics.json").write_text(
        json.dumps(metrics, indent=2, default=float) + "\n", encoding="utf-8", newline="\n"
    )
    print(f"[report] metrics.json written; shipped {shipping[0]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
