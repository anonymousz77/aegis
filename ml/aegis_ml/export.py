"""Export the shipped stage-2 model to ONNX, with metadata and parity fixtures.

    python -m aegis_ml.export

Reads the selection written by `aegis_ml.evaluate` (docs/results/stage2/metrics.json),
loads that pickled model and writes:

  models/stage2.onnx            TreeEnsembleClassifier, input "input" float32[N, F],
                                outputs "label" and "probabilities" float32[N, 2]
  models/stage2.meta.json       schema version, feature names, isotonic table,
                                thresholds, sha256, metrics summary
  test/fixtures/stage2/feature-parity.json
                                synthetic files (text split into short parts so no
                                credential-shaped string is ever contiguous) with the
                                expected feature vectors and probabilities, checked by
                                the TypeScript parity tests

The ONNX output is checked against the Python model before anything is written.
"""

from __future__ import annotations

import hashlib
import json
import pickle
import random
import sys
from datetime import UTC, datetime
from typing import Any

import numpy as np
import onnxruntime as ort

from aegis_ml.dataset import load, subset
from aegis_ml.featurize_client import OffsetMap, featurize_records, schema
from aegis_ml.generators import FORMATS
from aegis_ml.inject import TEMPLATES, render_template
from aegis_ml.models import Calibrated, design_matrix
from aegis_ml.paths import REPO_ROOT, RESULTS_DIR, data_dir

MODEL_DIR = REPO_ROOT / "models"
FIXTURE_DIR = REPO_ROOT / "test" / "fixtures" / "stage2"
PART_LEN = 6
PARITY_FILES = 60
PARITY_ATOL = 1e-5


SHIPPABLE_VARIANTS = ("agnostic", "agnostic_novel")  # never the vendor-identity ablation
MODEL_KINDS = ("hgb", "lgbm")


def load_pickled_model(variant: str, kind: str, evaluated_sha256: str) -> Calibrated:
    """Load a model written by `aegis_ml.evaluate` in the local data directory.

    Unpickling runs code, so the file must be the one evaluate wrote: the path is
    built from allow-listed names only and the bytes must match the SHA-256 that
    evaluate stored next to it."""
    model_dir = (data_dir() / "models").resolve()
    path = (model_dir / f"{variant}__{kind}.pkl").resolve()
    if not path.is_relative_to(model_dir):
        raise SystemExit(f"{path} is outside {model_dir}")
    blob = path.read_bytes()
    expected = path.with_name(path.name + ".sha256").read_text(encoding="ascii").strip()
    if hashlib.sha256(blob).hexdigest() != expected:
        raise SystemExit(f"{path.name}: SHA-256 does not match the digest written by aegis_ml.evaluate")
    if expected != evaluated_sha256:
        raise SystemExit(f"{path.name} is newer than metrics.json: run `python -m aegis_ml.evaluate --final` first")
    model: Calibrated = pickle.loads(blob)  # noqa: S301 - digest-verified local artifact (see docstring)
    return model


def to_onnx(m: Calibrated, n_features: int) -> bytes:
    if m.kind == "lgbm":
        from onnxmltools import convert_lightgbm
        from onnxmltools.convert.common.data_types import FloatTensorType as MLFloat

        onx = convert_lightgbm(
            m.model, initial_types=[("input", MLFloat([None, n_features]))], zipmap=False, target_opset=15
        )
        # The converter declares one label per run, however many rows go in; the runtime
        # then prints a warning on every batch.
        for output in onx.graph.output:
            output.type.tensor_type.shape.dim[0].dim_param = "rows"
    else:
        from skl2onnx import convert_sklearn
        from skl2onnx.common.data_types import FloatTensorType

        onx = convert_sklearn(
            m.model,
            initial_types=[("input", FloatTensorType([None, n_features]))],
            options={id(m.model): {"zipmap": False}},
            target_opset={"": 18, "ai.onnx.ml": 3},
        )
    data: bytes = onx.SerializeToString()
    return data


def onnx_proba(model_bytes: bytes, X: np.ndarray) -> np.ndarray:
    sess = ort.InferenceSession(model_bytes, providers=["CPUExecutionProvider"])
    out = sess.run(["probabilities"], {"input": X.astype(np.float32)})[0]
    return np.asarray(out[:, 1], dtype=np.float64)


def split_parts(text: str, spans: list[tuple[int, int]]) -> list[str]:
    """Split `text` so that every secret span is broken into ≤ PART_LEN pieces."""
    cuts = {0, len(text)}
    for s, e in spans:
        cuts.update(range(s, e, PART_LEN))
        cuts.add(e)
    ordered = sorted(cuts)
    return [text[a:b] for a, b in zip(ordered, ordered[1:], strict=False) if b > a]


def parity_fixture(m: Calibrated, model_bytes: bytes, seed: int = 99) -> dict[str, Any]:
    rng = random.Random(seed)
    files: list[dict[str, Any]] = []
    for i in range(PARITY_FILES):
        fmt = FORMATS[i % len(FORMATS)]
        tname = sorted(TEMPLATES)[i % len(TEMPLATES)]
        path, text, s, e, _ = render_template(rng, tname, fmt, fmt.gen(rng))
        # The TS parity test compares offsets as UTF-16 units; keep fixtures in the BMP.
        if OffsetMap.build(text) is not None:
            raise ValueError(f"parity fixture {i} contains characters outside the BMP")
        files.append(
            {
                "id": f"parity:{i}",
                "path": path,
                "text": text,
                "positives": [{"start": s, "end": e, "family": fmt.family, "format": fmt.name}],
            }
        )
    rows = list(featurize_records(iter(files), data_dir() / "_work_parity", processes=1))
    by_file: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        if r["kind"] == "cand":
            by_file.setdefault(r["id"], []).append(r)
    X = np.asarray([r["x"] for f in files for r in by_file.get(f["id"], [])], dtype=np.float32)
    raw = onnx_proba(model_bytes, X)
    cal = m.cal.predict(raw)
    out_files, k = [], 0
    for f in files:
        cands = []
        for r in by_file.get(f["id"], []):
            cands.append(
                {
                    "start": r["start"],
                    "end": r["end"],
                    "label": r["label"],
                    "x": r["x"],
                    "raw": float(raw[k]),
                    "p": float(cal[k]),
                }
            )
            k += 1
        spans = [(p["start"], p["end"]) for p in f["positives"]]
        out_files.append({"path": f["path"], "parts": split_parts(f["text"], spans), "candidates": cands})
    return {"schema_version": schema()["version"], "atol": PARITY_ATOL, "files": out_files}


def main() -> int:
    metrics = json.loads((RESULTS_DIR / "metrics.json").read_text(encoding="utf-8"))
    ship = metrics["selection"]["shipped"]
    variant, kind = ship.split("/")
    if variant not in SHIPPABLE_VARIANTS or kind not in MODEL_KINDS:
        raise SystemExit(f"refusing to export {ship!r}: only {SHIPPABLE_VARIANTS} x {MODEL_KINDS} can ship")
    m = load_pickled_model(variant, kind, metrics["selection"]["shipped_model_sha256"])

    sch = schema()
    data = load()
    model_bytes = to_onnx(m, len(sch["names"]))

    va = subset(data, "val")
    X = design_matrix(va, data.xcols, variant, None)
    sample = np.random.default_rng(0).choice(len(X), size=min(20000, len(X)), replace=False)
    py = m.raw(X[sample])
    ox = onnx_proba(model_bytes, X[sample])
    diff = np.abs(py - ox)
    flips = int(np.sum((m.cal.predict(py) >= m.tau) != (m.cal.predict(ox) >= m.tau)))
    print(
        f"[export] ONNX vs Python on {len(sample)} validation rows: max |dp| = {diff.max():.2e}, decision flips at tau = {flips}"
    )
    if diff.max() > 1e-3 or flips > 0:
        raise SystemExit("ONNX output disagrees with the trained model")

    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    (MODEL_DIR / "stage2.onnx").write_bytes(model_bytes)
    shipped = metrics["in_distribution"][ship]
    meta = {
        "schema_version": sch["version"],
        "feature_names": sch["names"],
        "model": {
            "kind": kind,
            "variant": variant,
            "n_trees": m.n_trees,
            "opset": {"ai.onnx.ml": 3} if kind == "hgb" else {"ai.onnx.ml": 1},
        },
        "input": "input",
        "output": "probabilities",
        "calibration": {
            "method": "isotonic",
            "x": [float(v) for v in m.cal.x],
            "y": [float(v) for v in m.cal.y],
        },
        "threshold": m.tau,
        "threshold_high": m.tau_high,
        "sha256": hashlib.sha256(model_bytes).hexdigest(),
        "bytes": len(model_bytes),
        "metrics": {
            "test_pr_auc": shipped["pr_auc"],
            "test_secret_recall": shipped["secret_level"]["recall_end_to_end"],
            "test_secret_recall_model": shipped["secret_level"]["recall_model"],
            "test_clean_files_with_alarm_per_1k": shipped["clean_files"]["model_at_tau"]["files_with_fp_per_1k"],
            "lofo_mean_recall": metrics["lofo_mean_recall"].get(variant),
        },
        "onnx_parity": {"rows": int(len(sample)), "max_abs_diff": float(diff.max())},
        "evaluated_at_commit": metrics["git_sha"],
        "exported_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    (MODEL_DIR / "stage2.meta.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8", newline="\n")

    FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
    fixture = parity_fixture(m, model_bytes)
    (FIXTURE_DIR / "feature-parity.json").write_text(
        json.dumps(fixture, separators=(",", ":")) + "\n", encoding="utf-8", newline="\n"
    )
    n = sum(len(f["candidates"]) for f in fixture["files"])
    print(
        f"[export] models/stage2.onnx ({len(model_bytes)} bytes, sha256 {meta['sha256'][:12]}...); parity fixture: {n} candidates"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
