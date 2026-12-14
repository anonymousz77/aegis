from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from aegis_ml.dataset import Data, assemble, check_no_leakage, read_compact, subset
from aegis_ml.models import design_matrix, vendor_identity_columns


def make_data(neg_splits: dict[str, list[str]]) -> Data:
    rows = []
    for repo, splits in neg_splits.items():
        for s in splits:
            rows.append(
                {
                    "split": s,
                    "label": 0,
                    "family": "negative",
                    "set": "negative",
                    "group": repo,
                    "rule": 0,
                    "pfx": "abcd",
                    "x0": 0.0,
                }
            )
    rows += [
        {
            "split": "train",
            "label": 1,
            "family": "vcs",
            "set": "provider",
            "group": "p1",
            "rule": 1,
            "pfx": "ghp_",
            "x0": 1.0,
        },
        {
            "split": "train",
            "label": 1,
            "family": "chat",
            "set": "provider",
            "group": "p2",
            "rule": 0,
            "pfx": "xoxb",
            "x0": 1.0,
        },
        {
            "split": "train",
            "label": 1,
            "family": "novel",
            "set": "novel_aug",
            "group": "p3",
            "rule": 0,
            "pfx": "qqq_",
            "x0": 1.0,
        },
        {
            "split": "test",
            "label": 1,
            "family": "chat",
            "set": "provider",
            "group": "p4",
            "rule": 0,
            "pfx": "xoxp",
            "x0": 1.0,
        },
    ]
    df = pd.DataFrame(rows)
    return Data(["f0"], df, pd.DataFrame(), {"train": 1, "val": 1, "test": 1}, {"train": 1, "val": 1, "test": 1})


def test_leakage_check_accepts_clean_splits() -> None:
    data = make_data({"a/a": ["train"], "b/b": ["test"]})
    hosts = pd.DataFrame({"host_repo": ["a/a", None, "b/b"], "split": ["train", "val", "test"]})
    check_no_leakage(data, hosts)


def test_leakage_check_rejects_repo_in_two_splits() -> None:
    data = make_data({"a/a": ["train", "test"]})
    with pytest.raises(AssertionError, match="more than one split"):
        check_no_leakage(data, pd.DataFrame({"host_repo": [], "split": []}))


def test_leakage_check_rejects_positive_hosted_in_other_split() -> None:
    data = make_data({"a/a": ["train"]})
    with pytest.raises(AssertionError, match="another split"):
        check_no_leakage(data, pd.DataFrame({"host_repo": ["a/a"], "split": ["test"]}))


def test_subset_family_and_set_filters() -> None:
    data = make_data({"a/a": ["train"], "b/b": ["test"]})
    tr = subset(data, "train")
    assert set(tr["set"]) == {"negative", "provider"}
    tr_aug = subset(data, "train", sets=("provider", "novel_aug"))
    assert "novel_aug" in set(tr_aug["set"])
    lofo_train = subset(data, "train", exclude_family="chat")
    assert "chat" not in set(lofo_train.loc[lofo_train["label"] == 1, "family"])
    assert (lofo_train["label"] == 0).sum() == 1  # negatives kept
    lofo_test = subset(data, "test", only_family="chat")
    assert set(lofo_test.loc[lofo_test["label"] == 1, "family"]) == {"chat"}


def test_vendor_identity_design_matrix_appends_rule_and_prefix_onehot() -> None:
    data = make_data({"a/a": ["train"]})
    tr = subset(data, "train")
    vocab = vendor_identity_columns(tr)
    X = design_matrix(tr, ["x0"], "vendor_identity", vocab)
    assert X.shape == (len(tr), 1 + 1 + len(vocab))
    agn = design_matrix(tr, ["x0"], "agnostic")
    assert agn.shape == (len(tr), 1)
    assert np.all(X[:, 0] == agn[:, 0])


def _frames(with_rule: bool) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    neg = pd.DataFrame(
        {
            "repo": ["o/r", "o/r"],
            "split": ["train", "train"],
            "origin": ["string", "assignment"],
            "s1": [-1, -1],
            "pfx": ["abcd", "efgh"],
            "x0": [0.1, 0.2],
        }
    )
    if with_rule:
        neg["rule"] = 0
    pos = pd.DataFrame(
        {
            "id": ["p1", "p2"],
            "kind": ["cand", "miss"],
            "split": ["train", "train"],
            "family": ["vcs", "vcs"],
            "format": ["github_pat", "github_pat"],
            "set": ["provider", "provider"],
            "origin": ["string", None],
            "rule": [1, 0],
            "s1": [2, -1],
            "pfx": ["ghp_", None],
            "x0": [0.9, None],
        }
    )
    files = pd.DataFrame({"repo": "o/r", "split": ["train"], "bytes": [100]})
    return neg, pos, files


def test_assemble_keeps_rule_as_an_integer_flag() -> None:
    data = assemble(*_frames(with_rule=True), names=["f0"])
    assert data.cands["rule"].tolist() == [0, 0, 1]
    assert not data.cands["rule"].isna().any()


def test_assemble_rejects_candidates_with_missing_model_inputs() -> None:
    # A missing column would become NaN for one class only: a perfect label leak
    # for NaN-aware learners and a wrong `rule` flag in the end-to-end metrics.
    with pytest.raises(ValueError, match="rule"):
        assemble(*_frames(with_rule=False), names=["f0"])


def test_compact_loading_gives_the_same_candidates(tmp_path: Path) -> None:
    n = 40
    rng = np.random.default_rng(1)
    neg = pd.DataFrame(
        {
            "id": [f"n{i}" for i in range(n)],
            "repo": [f"r{i % 3}" for i in range(n)],
            "commit": "c",
            "license": "MIT",
            "split": ["train", "val"] * (n // 2),
            "path": [f"p{i % 7}" for i in range(n)],
            "line": range(n),
            "origin": "keyword",
            "rule": 0,
            "s1": 1,
            "pfx": "abcd",
            "tok": [f"t{i}" for i in range(n)],
            "ntype": "hex",
            "x0": rng.random(n).astype(np.float32),
        }
    )
    pos = pd.DataFrame(
        {
            "id": ["s1", "s2", "s3"],
            "kind": ["cand", "cand", "miss"],
            "split": ["train", "val", "val"],
            "set": "provider",
            "family": ["aws", "stripe", "aws"],
            "format": "f",
            "mode": "line",
            "template": "t",
            "host_repo": ["r0", None, "r1"],
            "ident_kind": "named",
            "origin": ["keyword", "rule", "rule"],
            "rule": [0, 1, 1],
            "s1": [1, 2, 2],
            "pfx": ["AKIA", "sk_l", None],
            "tok": ["a", "b", None],
            "x0": np.float32([0.1, 0.2, 0.3]),
        }
    )
    files = pd.DataFrame({"repo": "r", "split": ["train", "val"], "path": ["a", "b"], "bytes": [10, 20]})
    for name, frame in {"neg": neg, "pos": pos, "files": files}.items():
        frame.to_parquet(tmp_path / f"{name}.parquet")
    plain = assemble(*(pd.read_parquet(tmp_path / f"{f}.parquet") for f in ("neg", "pos", "files")), names=["a"])
    compact = assemble(*(read_compact(tmp_path / f"{f}.parquet") for f in ("neg", "pos", "files")), names=["a"])
    assert "license" not in read_compact(tmp_path / "neg.parquet")
    assert list(plain.cands.columns) == list(compact.cands.columns)
    for col in plain.cands.columns:
        a, b = plain.cands[col].astype(object), compact.cands[col].astype(object)
        assert a.where(a.notna(), None).tolist() == b.where(b.notna(), None).tolist(), col
    assert plain.misses["id"].tolist() == compact.misses["id"].tolist()
    assert plain.n_files == compact.n_files


def test_design_matrix_on_disk_equals_the_one_in_memory(tmp_path: Path) -> None:
    df = pd.DataFrame(
        {
            "x0": np.float32([0.1, 2.5, -1]),
            "x1": np.float32([1, 0, 7]),
            "rule": [0, 1, 0],
            "pfx": ["AKIA", "none", "sk_l"],
        }
    )
    expected = [[0.1, 1, 0, 0, 1], [2.5, 0, 1, 0, 0], [-1, 7, 0, 1, 0]]
    memory = design_matrix(df, ["x0", "x1"], "vendor_identity", ["sk_l", "AKIA"])
    disk = design_matrix(df, ["x0", "x1"], "vendor_identity", ["sk_l", "AKIA"], dtype=np.float64, file=tmp_path / "x.f")
    assert memory.dtype == np.float32 and disk.dtype == np.float64
    np.testing.assert_array_equal(memory, np.float32(expected))
    np.testing.assert_array_equal(np.asarray(disk), memory.astype(np.float64))
    assert design_matrix(df, ["x0", "x1"], "agnostic").shape == (3, 2)
