"""Assemble the candidate table used for training and evaluation.

Rows are candidates (stage-1 proposals). Negatives come from `negatives.parquet`
(whole repositories assigned to one split), positives from
`positives.parquet` (`kind == "cand"`); positives the extractor never proposed
(`kind == "miss"`) are kept separately because they still count against
secret-level recall.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd

from aegis_ml.featurize_client import schema
from aegis_ml.paths import data_dir

SPLITS = ("train", "val", "test")
PROVIDER_SETS = ("provider",)


@dataclass
class Data:
    feature_names: list[str]
    cands: pd.DataFrame  # every candidate row (negatives + proposed positives)
    misses: pd.DataFrame  # positives the extractor did not propose
    n_files: dict[str, int]  # negative-source files per split (for FP-per-file rates)
    bytes_by_split: dict[str, int]

    @property
    def xcols(self) -> list[str]:
        return [f"x{i}" for i in range(len(self.feature_names))]

    def X(self, df: pd.DataFrame) -> np.ndarray:
        out: np.ndarray = df[self.xcols].to_numpy(dtype=np.float32)
        return out


def load() -> Data:
    ds = data_dir() / "datasets"
    return assemble(
        pd.read_parquet(ds / "negatives.parquet"),
        pd.read_parquet(ds / "positives.parquet"),
        pd.read_parquet(ds / "files.parquet"),
        names=schema()["names"],
    )


def assemble(neg: pd.DataFrame, pos: pd.DataFrame, files: pd.DataFrame, *, names: list[str]) -> Data:
    neg = neg.assign(
        family="negative", format="negative", set="negative", secret_id=pd.NA, group=neg["repo"].astype(str), label=0
    )
    pcands = pos[pos["kind"] == "cand"].copy()
    pcands = pcands.assign(secret_id=pcands["id"], group=pcands["id"].astype(str), label=1)
    model_inputs = ["origin", "rule", "s1", "pfx", *[f"x{i}" for i in range(len(names))]]
    keep = ["split", "label", "family", "format", "set", "secret_id", "group", *model_inputs]
    for col in ("ntype", "repo", "path", "line", "ident_kind", "mode", "template", "tok"):
        if col in neg.columns or col in pcands.columns:
            keep.append(col)
    cands = pd.concat([neg.reindex(columns=keep), pcands.reindex(columns=keep)], ignore_index=True)
    # A column missing from one side would be NaN for exactly one class.
    missing = [c for c in model_inputs if cands[c].isna().any()]
    if missing:
        raise ValueError(f"candidates with missing model inputs: {missing}")
    cands["rule"] = cands["rule"].astype(np.int8)
    for col in ("split", "family", "format", "set", "origin", "ntype", "ident_kind", "mode", "template"):
        if col in cands.columns:
            cands[col] = cands[col].astype("category")
    misses = pos[pos["kind"] == "miss"].copy()

    n_files = {s: int((files["split"] == s).sum()) for s in SPLITS}
    bytes_by_split = {s: int(files.loc[files["split"] == s, "bytes"].sum()) for s in SPLITS}
    return Data(names, cands, misses, n_files, bytes_by_split)


def check_no_leakage(data: Data, pos_hosts: pd.DataFrame | None = None) -> None:
    """Every repository's negatives live in exactly one split, and positives
    injected into a repository's files share that repository's split."""
    neg = data.cands[data.cands["label"] == 0]
    per_repo = neg.groupby("group", observed=True)["split"].nunique()
    bad = per_repo[per_repo > 1]
    if len(bad):
        raise AssertionError(f"repositories in more than one split: {list(bad.index)}")
    repo_split = neg.groupby("group", observed=True)["split"].first().astype(str).to_dict()
    if pos_hosts is None:
        pos_hosts = pd.read_parquet(data_dir() / "datasets" / "positives.parquet", columns=["host_repo", "split"])
    pos = pos_hosts[pos_hosts["host_repo"].notna()]
    mismatch = pos[pos["host_repo"].astype(str).map(repo_split) != pos["split"].astype(str)]
    if len(mismatch):
        raise AssertionError(f"{len(mismatch)} positives injected into a repository of another split")


def subset(
    data: Data,
    split: str,
    *,
    exclude_family: str | None = None,
    only_family: str | None = None,
    sets: tuple[str, ...] = PROVIDER_SETS,
) -> pd.DataFrame:
    """Candidates of one split: all negatives plus positives of the given sets,
    optionally without (LOFO training) or only with (LOFO evaluation) one family."""
    c = data.cands
    m = c["split"] == split
    is_pos = c["label"] == 1
    pos_ok = is_pos & c["set"].isin(sets)
    if exclude_family is not None:
        pos_ok &= c["family"] != exclude_family
    if only_family is not None:
        pos_ok &= c["family"] == only_family
    return c[m & (~is_pos | pos_ok)]
