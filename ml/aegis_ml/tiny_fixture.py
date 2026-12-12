"""Writes the tiny ONNX fixture used by the stage-2 loader tests.

    python -m aegis_ml.tiny_fixture

Five boosted trees on random data with the current feature count: enough to
exercise loading, backends and probability agreement, useless as a classifier.
Run it after every feature-schema change.
"""

from __future__ import annotations

import hashlib
import json

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier

from aegis_ml.featurize_client import schema
from aegis_ml.paths import REPO_ROOT

OUT = REPO_ROOT / "test" / "fixtures" / "stage2"


def main() -> int:
    from skl2onnx import convert_sklearn
    from skl2onnx.common.data_types import FloatTensorType

    n = len(schema()["names"])
    rng = np.random.default_rng(0)
    probe = rng.normal(size=(4, n)).astype(np.float32)
    X = rng.normal(size=(400, n)).astype(np.float32)
    y = (X[:, 0] + X[:, 1] * X[:, 2] > 0).astype(int)
    model = HistGradientBoostingClassifier(max_iter=5, max_leaf_nodes=4, random_state=0).fit(X, y)
    onx = convert_sklearn(
        model,
        initial_types=[("input", FloatTensorType([None, n]))],
        options={id(model): {"zipmap": False}},
        target_opset={"": 18, "ai.onnx.ml": 3},
    )
    blob = onx.SerializeToString()
    (OUT / "tiny.onnx").write_bytes(blob)
    doc = {
        "note": "5-tree HistGradientBoosting on random data; loader/backends tests only, not the shipped model",
        "sha256": hashlib.sha256(blob).hexdigest(),
        "bytes": len(blob),
        "probe_x": [[float(v) for v in row] for row in probe],
        "probe_raw": [float(v) for v in model.predict_proba(probe)[:, 1]],
    }
    (OUT / "tiny.expected.json").write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8", newline="\n")
    print(f"[tiny] {n} features, {len(blob)} bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
