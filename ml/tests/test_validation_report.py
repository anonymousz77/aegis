"""The report about validation errors names places and shapes, never a value."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pandas as pd
import pytest

from aegis_ml import evaluate
from aegis_ml.dataset import Data
from aegis_ml.models import Calibrated


def test_a_shape_tells_the_kind_of_a_value_but_not_the_value() -> None:
    assert evaluate.value_shape("hunter2!") == "a6 0 #"
    assert evaluate.value_shape("AKIAabc__99") == "A4 a3 #2 02"
    assert evaluate.value_shape("") == ""


def row(**over: Any) -> dict[str, Any]:
    return {
        "split": "val", "label": 0, "set": "provider", "secret_id": None, "rule": 0, "repo": "o/r", "path": "a.py", "line": 3,
        "ntype": "other", "ident_kind": "none", "template": None, "format": None, "tok": "unremarkable", "x0": 0.0, **over,
    }  # fmt: skip


def test_rejected_secrets_and_false_alarms_are_listed_once(monkeypatch: pytest.MonkeyPatch) -> None:
    secret = {"label": 1, "format": "strong_password", "template": "yaml", "tok": "lantern72fjord"}
    cands = pd.DataFrame(
        [
            row(**secret, secret_id="found", x0=0.9),
            row(**secret, secret_id="rejected", x0=0.2),
            row(**secret, secret_id="rejected", x0=0.1),
            row(**secret, secret_id="by a rule", rule=1, x0=0.0),
            row(**secret, split="test", secret_id="of the test data", x0=0.0),
            row(path="loud.py", x0=0.8),
            row(path="loud.py", line=9, x0=0.7),
            row(path="close.py", x0=0.4),
            row(path="quiet.py", x0=0.1),
            row(path="of_the_test_data.py", split="test", x0=0.99),
        ]
    )
    data = cast(Data, SimpleNamespace(cands=cands, xcols=["x0"]))
    model = SimpleNamespace(prob=lambda x: x[:, 0], tau=0.5, extra={"variant": "agnostic"})
    monkeypatch.setattr(evaluate, "design_matrix", lambda df, xcols, _variant, _vocab: df[xcols].to_numpy(np.float32))
    monkeypatch.setattr(evaluate, "secret_ids", lambda _split, _sets: (pd.Index([]), pd.DataFrame(index=range(2))))

    report = evaluate.validation_report(data, cast(Calibrated, model), None)

    assert report.startswith("3 secrets proposed, 1 of them rejected, 2 never proposed")
    assert "rejected p=0.200 strong_password in yaml, name none: a7 02 a5" in report
    assert report.count("rejected p=") == 1
    assert "alarm p=0.800 o/r loud.py:3 other/none: a12" in report
    assert report.count("alarm p=") == 1
    assert "close p=0.400 o/r close.py:3 other/none: a12" in report
    assert report.count("close p=") == 1 and "quiet.py" not in report
    assert "lantern" not in report and "test_data" not in report
