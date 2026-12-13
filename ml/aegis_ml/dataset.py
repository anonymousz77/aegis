"""Assemble the candidate table used for training and evaluation.

Rows are candidates (stage-1 proposals). Negatives come from `negatives.parquet`
(whole repositories assigned to one split), positives from
`positives.parquet` (`kind == "cand"`); positives the extractor never proposed
(`kind == "miss"`) are kept separately because they still count against
secret-level recall.
"""

from __future__ import annotations

import gc
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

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
    files_per_repo: dict[str, pd.Series] = field(default_factory=dict)  # the same per repository
    cred: pd.DataFrame | None = None  # human-labelled candidates (aegis_ml.creddata)
    cred_secrets: pd.DataFrame | None = None  # every labelled credential, proposed by the extractor or not

    @property
    def xcols(self) -> list[str]:
        return [f"x{i}" for i in range(len(self.feature_names))]

    def X(self, df: pd.DataFrame) -> np.ndarray:
        out: np.ndarray = df[self.xcols].to_numpy(dtype=np.float32)
        return out


# Provenance that training and evaluation never read.
UNUSED_COLUMNS = {"commit", "license", "host_repo", "host_path"}


def read_compact(path: Path, columns: list[str] | None = None) -> pd.DataFrame:
    """A Parquet file as a DataFrame whose text columns share one copy of every
    distinct value. Plain object columns need several times the memory."""
    names = [c for c in pq.read_schema(path).names if c not in UNUSED_COLUMNS and (columns is None or c in columns)]
    table = pq.read_table(path, columns=names)
    for i, column in enumerate(table.schema):
        if pa.types.is_string(column.type) or pa.types.is_large_string(column.type):
            table = table.set_column(i, column.name, table.column(i).dictionary_encode())
    frame: pd.DataFrame = table.to_pandas(split_blocks=True, self_destruct=True)
    return frame


def load() -> Data:
    ds = data_dir() / "datasets"
    data = assemble(
        read_compact(ds / "negatives.parquet"),
        read_compact(ds / "positives.parquet"),
        read_compact(ds / "files.parquet", ["repo", "split", "bytes"]),
        names=schema()["names"],
    )
    if (ds / "creddata.parquet").exists():
        data.cred = pd.read_parquet(ds / "creddata.parquet")
        data.cred_secrets = pd.read_parquet(ds / "creddata_secrets.parquet")
    gc.collect()
    pa.default_memory_pool().release_unused()
    return data


# CredData markup categories that are identifiers, not secrets: knowing one grants nothing.
# A value also marked with another category ("Token:UUID") does count as a credential.
NOT_SECRET = {
    "UUID", "AWS S3 Bucket", "Nonce", "Salt", "Auth:Nonce", "Nonce:Salt", "Firebase Domain",
    "Tencent WeChat API App ID", "Info", "Google OAuth Client ID", "Twilio Account SID",
}  # fmt: skip
# Categories that name a kind of value, not a vendor. Leave-one-family-out training keeps only these,
# so no example of the held-out vendors comes in through CredData.
GENERIC_WORDS = {
    "Key", "Password", "Secret", "Token", "Auth", "Credential", "API", "UUID", "Nonce", "Salt", "PEM Private Key",
    "Basic Authorization", "Bearer Authorization", "URL Credentials", "SQL Password", "CMD Password", "CMD Token",
    "CMD Secret", "BASE64 Private Key", "JWK", "JSON Web Token", "Certificate", "Other", "OTP / 2FA Secret",
}  # fmt: skip


def cred_training(data: Data, split: str, *, generic_only: bool = False) -> pd.DataFrame:
    """Labelled CredData candidates of one split: credentials (T) against everything
    reviewers rejected (F) or nothing ever flagged (U). Examples and placeholders
    (X) and credential-typed identifiers are neither and are left out."""
    if data.cred is None:
        return pd.DataFrame()
    c = data.cred[data.cred["split"] == split]
    cat = c["category"].astype(str)
    secret = (c["gt"] == "T") & ~cat.isin(NOT_SECRET)
    if generic_only:
        secret &= cat.map(lambda s: all(w in GENERIC_WORDS for w in s.split(":"))) & (c["rule"] == 0)
    keep = secret | c["gt"].isin(["F", "U"])
    out: pd.DataFrame = c[keep].assign(label=secret[keep].astype(np.int8), secret_id=c["span_id"], set="creddata")
    return out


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
    files_per_repo = {s: files.loc[files["split"] == s, "repo"].astype(str).value_counts() for s in SPLITS}
    return Data(names, cands, misses, n_files, bytes_by_split, files_per_repo)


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
