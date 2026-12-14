"""Recall by group counts every credential once, also those the extractor never proposed."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from aegis_ml import evaluate


def test_recall_by_the_kind_of_name(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def secret(id: str, name: str, kind: str = "cand", split: str = "test") -> dict[str, object]:
        return {
            "id": id, "kind": kind, "split": split, "set": "provider", "family": "chat", "format": "token",
            "ident_kind": name, "rule": 0, "s1": 0,
        }  # fmt: skip

    rows = [
        secret("a", "credential"),
        secret("b", "credential"),
        secret("c", "none"),
        secret("d", "none", kind="miss"),
        secret("e", "none", split="val"),
    ]
    (tmp_path / "datasets").mkdir()
    pd.DataFrame(rows).to_parquet(tmp_path / "datasets" / "positives.parquet")
    monkeypatch.setattr(evaluate, "data_dir", lambda: tmp_path)
    te = pd.DataFrame(
        [{"label": 1, "secret_id": i, "rule": 0, "s1": 0} for i in ("a", "a", "b", "c")]
        + [{"label": 0, "secret_id": None, "rule": 0, "s1": 0}]
    )
    flag = np.array([False, True, False, True, True])

    table = evaluate.per_group_recall({"_te": te, "_flag": flag, "_split": "test"}, "ident_kind").set_index(
        "ident_kind"
    )

    assert table["secrets"].to_dict() == {"credential": 2, "none": 2}
    assert table["recall_end_to_end"].to_dict() == {"credential": 0.5, "none": 0.5}
    assert table["extractor_miss_rate"].to_dict() == {"credential": 0.0, "none": 0.5}
