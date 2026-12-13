"""Experiment (ADR-0003): a small character-level transformer against the trees.

    python -m aegis_ml.char_transformer --out result.json

Two variants are trained on the same rows as the shipped model, calibrated and
given thresholds on `val` by the same code, and compared there:

  characters             the characters of the candidate only
  characters_features    the same plus the schema features the trees use

The transformer may replace the trees only if it finds more on validation, also
for families left out of training, *and* scores a batch of 64 candidates within
1 ms (p95). Latency is measured on the int8 ONNX export with one thread, like in
the extension. The test repositories are not touched. Needs the `transformer`
extra; CI runs it (.github/workflows/transformer.yml).
"""

from __future__ import annotations

import argparse
import json
import os
import tempfile
import time
from pathlib import Path
from typing import Any

import numpy as np
import onnxruntime as ort
import pandas as pd
import torch
from onnxruntime.quantization import QuantType, quantize_dynamic
from torch import nn

from aegis_ml.dataset import Data, load, subset
from aegis_ml.evaluate import file_codes, secret_ids
from aegis_ml.metrics import clean_file_alarms, fit_calibrator, pr_auc, secret_level_recall, threshold_for_new_repos
from aegis_ml.models import BUDGET_FILES_PER_1K, ambiguous_negatives, design_matrix, negative_weights

MAX_CHARS = 96
VOCAB = 97  # 0 pads, 1 is anything outside printable ASCII, 2.. are the 95 printable characters
WIDTH, HEADS, LAYERS = 64, 4, 2


def encode(tokens: pd.Series) -> np.ndarray:
    """One row of character codes per candidate; long ones keep their start and end."""
    out = np.zeros((len(tokens), MAX_CHARS), dtype=np.int64)
    half = MAX_CHARS // 2
    for i, value in enumerate(tokens.astype(str)):
        text = value if len(value) <= MAX_CHARS else value[:half] + value[-half:]
        codes = np.frombuffer(text.encode("utf-32-le"), dtype=np.uint32).astype(np.int64)
        out[i, : len(codes)] = np.where((codes >= 32) & (codes < 127), codes - 30, 1)
    return out


class CharTransformer(nn.Module):  # type: ignore[misc]
    def __init__(self, n_features: int) -> None:
        super().__init__()
        self.chars = nn.Embedding(VOCAB, WIDTH, padding_idx=0)
        self.places = nn.Parameter(torch.randn(1, MAX_CHARS, WIDTH) * 0.02)
        layer = nn.TransformerEncoderLayer(WIDTH, HEADS, 2 * WIDTH, dropout=0.1, batch_first=True, norm_first=True)
        self.encoder = nn.TransformerEncoder(layer, LAYERS, enable_nested_tensor=False)
        self.norm = nn.BatchNorm1d(n_features) if n_features else None
        self.head = nn.Sequential(nn.Linear(WIDTH + n_features, WIDTH), nn.ReLU(), nn.Dropout(0.1), nn.Linear(WIDTH, 1))

    def forward(self, chars: torch.Tensor, features: torch.Tensor) -> torch.Tensor:
        used = (chars != 0).unsqueeze(-1).to(torch.float32)
        hidden = self.encoder(self.chars(chars) + self.places, src_key_padding_mask=chars == 0)
        pooled = (hidden * used).sum(1) / used.sum(1).clamp(min=1)
        joined = pooled if self.norm is None else torch.cat([pooled, self.norm(features)], dim=1)
        out: torch.Tensor = self.head(joined).squeeze(-1)
        return out


def train(
    model: CharTransformer,
    chars: np.ndarray,
    features: np.ndarray,
    y: np.ndarray,
    w: np.ndarray,
    *,
    epochs: int,
    negatives_per_epoch: int,
    seed: int,
) -> None:
    """Every epoch sees all positives and a fresh sample of the negatives, weighted back to their number."""
    rng = np.random.default_rng(seed)
    pos, neg = np.nonzero(y == 1)[0], np.nonzero(y == 0)[0]
    take = min(negatives_per_epoch, len(neg))
    batch, steps = 256, epochs * ((len(pos) + take) // 256)
    optimizer = torch.optim.AdamW(model.parameters(), lr=2e-3, weight_decay=0.01)
    schedule = torch.optim.lr_scheduler.OneCycleLR(optimizer, max_lr=2e-3, total_steps=steps)
    model.train()
    for epoch in range(epochs):
        started, total = time.perf_counter(), 0.0
        rows = rng.permutation(np.concatenate([pos, rng.choice(neg, take, replace=False)]))
        n_batches = len(rows) // batch
        for i in range(n_batches):
            idx = np.sort(rows[i * batch : (i + 1) * batch])
            target = torch.from_numpy(y[idx].astype(np.float32))
            weight = torch.from_numpy((w[idx] * np.where(y[idx] == 0, len(neg) / take, 1.0)).astype(np.float32))
            logits = model(torch.from_numpy(chars[idx]), torch.from_numpy(features[idx]))
            losses = nn.functional.binary_cross_entropy_with_logits(logits, target, reduction="none")
            loss = (losses * weight).sum() / weight.sum()
            optimizer.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            schedule.step()
            total += float(loss.detach())
        print(f"  epoch {epoch + 1}: loss {total / n_batches:.4f}, {time.perf_counter() - started:.0f} s", flush=True)
    model.eval()


def predict(model: CharTransformer, chars: np.ndarray, features: np.ndarray) -> np.ndarray:
    parts = []
    with torch.inference_mode():
        for i in range(0, len(chars), 1024):
            logits = model(torch.from_numpy(chars[i : i + 1024]), torch.from_numpy(features[i : i + 1024]))
            parts.append(torch.sigmoid(logits).numpy())
    return np.concatenate(parts).astype(np.float64)


def latency(model: CharTransformer, chars: np.ndarray, features: np.ndarray) -> dict[str, float]:
    """Size and speed of the int8 ONNX export: one thread, batches of 64 real candidates."""
    with tempfile.TemporaryDirectory() as tmp:
        full, small = Path(tmp) / "model.onnx", Path(tmp) / "model.int8.onnx"
        example = (torch.from_numpy(chars[:64]), torch.from_numpy(features[:64]))
        names = ["chars", "features"] if features.shape[1] else ["chars"]
        torch.onnx.export(model, example, str(full), input_names=["chars", "features"], opset_version=17, dynamo=False)
        quantize_dynamic(full, small, weight_type=QuantType.QInt8)
        options = ort.SessionOptions()
        options.intra_op_num_threads = options.inter_op_num_threads = 1
        session = ort.InferenceSession(str(small), options, providers=["CPUExecutionProvider"])
        times = []
        for i in range(220):
            at = (i * 64) % (len(chars) - 64)
            inputs = {"chars": chars[at : at + 64], "features": features[at : at + 64]}
            started = time.perf_counter()
            session.run(None, {n: inputs[n] for n in names})
            times.append(1000 * (time.perf_counter() - started))
        size = small.stat().st_size / 1024
    return {
        "batch_of_64_ms_p50": float(np.quantile(times[20:], 0.5)),
        "batch_of_64_ms_p95": float(np.quantile(times[20:], 0.95)),
        "int8_model_kb": size,
    }


def run(data: Data, with_features: bool, epochs: int, negatives_per_epoch: int, seed: int) -> dict[str, Any]:
    torch.manual_seed(seed)
    tr = subset(data, "train", sets=("provider",))
    tr = tr[~ambiguous_negatives(tr, data.feature_names)]
    va = subset(data, "val")

    def inputs(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
        x = design_matrix(df, data.xcols, "agnostic")
        return encode(df["tok"]), x if with_features else x[:, :0]

    chars, features = inputs(tr)
    model = CharTransformer(features.shape[1])
    started = time.perf_counter()
    y, w = tr["label"].to_numpy(), negative_weights(tr, data.feature_names)
    train(model, chars, features, y, w, epochs=epochs, negatives_per_epoch=negatives_per_epoch, seed=seed)
    minutes = (time.perf_counter() - started) / 60

    chars_v, features_v = inputs(va)
    raw, yv = predict(model, chars_v, features_v), va["label"].to_numpy()
    p = fit_calibrator(raw, yv).predict(raw)
    neg, files = yv == 0, file_codes(va)
    repos = va["repo"].astype(str).to_numpy()
    tau = threshold_for_new_repos(p[neg], files[neg], repos[neg], data.files_per_repo["val"], BUDGET_FILES_PER_1K)
    ids, misses = secret_ids("val")
    rule = va["rule"].to_numpy().astype(bool)
    recall = secret_level_recall(
        va.loc[~neg, "secret_id"], (p >= tau)[~neg], rule[~neg], ids, pd.Index(misses.loc[misses["rule"] == 1, "id"])
    )
    alarms = clean_file_alarms((p >= tau)[neg], files[neg], data.n_files["val"])
    return {
        "parameters": sum(t.numel() for t in model.parameters()),
        "training_minutes": minutes,
        "val_pr_auc": pr_auc(yv, p),
        "val_secrets_found_model": recall["recall_model"],
        "val_secrets_found": recall["recall_end_to_end"],
        "val_clean_files_with_alarm_per_1k": alarms["files_with_fp_per_1k"],
        **latency(model, chars_v, features_v),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--epochs", type=int, default=8)
    ap.add_argument("--negatives-per-epoch", type=int, default=120_000)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args(argv)
    torch.set_num_threads(int(os.environ.get("AEGIS_ML_THREADS", str(os.cpu_count() or 4))))
    torch.backends.mha.set_fastpath_enabled(False)  # its fused operator has no ONNX equivalent
    data = load()
    result: dict[str, Any] = {}
    for name, with_features in (("characters", False), ("characters_features", True)):
        print(f"[transformer] {name}", flush=True)
        result[name] = run(data, with_features, args.epochs, args.negatives_per_epoch, args.seed)
        print(json.dumps(result[name]), flush=True)
        args.out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
