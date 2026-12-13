"""The exported model declares outputs of any length, for both libraries."""

from typing import Any, cast

import numpy as np
import onnx
import pytest
from lightgbm import LGBMClassifier
from sklearn.ensemble import HistGradientBoostingClassifier

from aegis_ml.export import onnx_proba, to_onnx
from aegis_ml.metrics import Calibrator
from aegis_ml.models import Calibrated

FEATURES = 4


@pytest.mark.parametrize("kind", ["lgbm", "hgb"])
def test_outputs_have_one_entry_per_row(kind: str) -> None:
    rng = np.random.default_rng(0)
    X = rng.normal(size=(200, FEATURES)).astype(np.float32)
    y = (X[:, 0] > 0).astype(int)
    model: Any = (
        LGBMClassifier(n_estimators=3, verbose=-1) if kind == "lgbm" else HistGradientBoostingClassifier(max_iter=3)
    )
    model.fit(X, y)
    fitted = Calibrated(kind=kind, model=model, cal=cast(Calibrator, None), tau=0.5, tau_high=0.9, columns=[])
    data = to_onnx(fitted, FEATURES)

    for output in onnx.load_from_string(data).graph.output:
        assert not output.type.tensor_type.shape.dim[0].HasField("dim_value"), output.name
    np.testing.assert_allclose(onnx_proba(data, X[:7]), model.predict_proba(X[:7])[:, 1], atol=1e-5)
