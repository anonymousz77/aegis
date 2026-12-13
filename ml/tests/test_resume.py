from __future__ import annotations

from pathlib import Path
from typing import Any, cast

import pytest

from aegis_ml import evaluate
from aegis_ml.dataset import Data
from aegis_ml.models import Calibrated


class Fitted:
    """Stands in for a calibrated model; at module level so that it can be pickled."""

    def __init__(self, name: str) -> None:
        self.name = name
        self.extra = {"vocab": [name]}


@pytest.fixture
def fits(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> list[str]:
    calls: list[str] = []

    def fit(_data: Data, variant: str, kind: str, seed: int, family: str | None = None) -> tuple[Calibrated, list[str]]:
        calls.append(f"{variant}/{kind}/{family}/{seed}")
        return cast(Calibrated, Fitted(calls[-1])), [calls[-1]]

    monkeypatch.setattr(evaluate, "fit_variant", fit)
    monkeypatch.setattr(evaluate, "data_dir", lambda: tmp_path)
    return calls


def resume(variant: str, kind: str, digest: str, family: str | None = None) -> tuple[str, Any]:
    m, vocab = evaluate.fit_or_resume(cast(Data, None), variant, kind, 7, digest, exclude_family=family)
    return cast(Fitted, m).name, vocab


def test_a_fitted_model_is_not_fitted_again(fits: list[str]) -> None:
    first = resume("agnostic", "lgbm", "d1")
    assert resume("agnostic", "lgbm", "d1") == first == ("agnostic/lgbm/None/7", ["agnostic/lgbm/None/7"])
    assert len(fits) == 1


def test_every_model_has_its_own_file(fits: list[str]) -> None:
    wanted = [("agnostic", "lgbm", None), ("agnostic", "hgb", None), ("agnostic", "lgbm", "vcs")]
    for _ in range(2):
        for variant, kind, family in wanted:
            assert resume(variant, kind, "d1", family)[0] == f"{variant}/{kind}/{family}/7"
    assert len(fits) == len(wanted)


def test_changed_code_or_data_means_a_new_fit(fits: list[str]) -> None:
    resume("agnostic", "lgbm", "d1")
    resume("agnostic", "lgbm", "d2")
    assert len(fits) == 2


def test_a_damaged_file_is_fitted_again(fits: list[str], tmp_path: Path) -> None:
    resume("agnostic", "lgbm", "d1")
    (file,) = tmp_path.rglob("*.pkl")
    file.write_bytes(file.read_bytes()[:-3])
    assert resume("agnostic", "lgbm", "d1")[0] == "agnostic/lgbm/None/7"
    assert len(fits) == 2
