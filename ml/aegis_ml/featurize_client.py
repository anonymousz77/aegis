"""Runs the TypeScript feature service (`out/ml/featurize.cjs`) from Python (ADR-0002).

Records are sharded across up to `processes` Node processes. Each shard is
written to a JSONL file, fed to one `node featurize.cjs files …` process, and
its output streamed back. Output rows keep the input record order within a
shard; shards are yielded in order, so the overall order is deterministic.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from collections.abc import Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from aegis_ml.paths import REPO_ROOT

FEATURIZE_JS = REPO_ROOT / "out" / "ml" / "featurize.cjs"


def node_binary() -> str:
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("node is required (ADR-0002: features are computed by the TypeScript code)")
    return node


def ensure_built() -> None:
    if not FEATURIZE_JS.exists():
        subprocess.run([node_binary(), "esbuild.js"], cwd=REPO_ROOT, check=True)


def schema() -> dict[str, Any]:
    ensure_built()
    out = subprocess.run([node_binary(), str(FEATURIZE_JS), "schema"], capture_output=True, text=True, check=True)
    parsed: dict[str, Any] = json.loads(out.stdout)
    return parsed


def _run_shard(shard_in: Path, shard_out: Path, flags: list[str]) -> None:
    with shard_in.open("rb") as fin, shard_out.open("wb") as fout:
        res = subprocess.run(
            [node_binary(), "--max-old-space-size=2048", str(FEATURIZE_JS), "files", *flags],
            stdin=fin,
            stdout=fout,
            stderr=subprocess.PIPE,
        )
    if res.returncode != 0:
        raise RuntimeError(f"featurize failed on {shard_in.name}: {res.stderr.decode(errors='replace')[-2000:]}")


def featurize_records(
    records: Iterable[dict[str, Any]],
    workdir: Path,
    *,
    flags: list[str] | None = None,
    processes: int = 4,
    shard_size: int = 2000,
) -> Iterator[dict[str, Any]]:
    """Featurize `records` ({id, path, text, positives?}) and yield output rows.

    `done` marker rows are consumed here; every other row is yielded."""
    ensure_built()
    workdir.mkdir(parents=True, exist_ok=True)
    flags = flags or []
    shards: list[tuple[Path, Path]] = []
    buf: list[str] = []

    def flush() -> None:
        if not buf:
            return
        idx = len(shards)
        p_in = workdir / f"shard-{idx:05d}.in.jsonl"
        p_out = workdir / f"shard-{idx:05d}.out.jsonl"
        p_in.write_text("\n".join(buf) + "\n", encoding="utf-8", newline="\n")
        shards.append((p_in, p_out))
        buf.clear()

    for rec in records:
        buf.append(json.dumps(rec, ensure_ascii=False))
        if len(buf) >= shard_size:
            flush()
    flush()

    with ThreadPoolExecutor(max_workers=max(1, processes)) as pool:
        futures = [pool.submit(_run_shard, p_in, p_out, flags) for p_in, p_out in shards]
        for fut, (p_in, p_out) in zip(futures, shards, strict=True):
            fut.result()
            done = 0
            with p_out.open(encoding="utf-8") as f:
                for line in f:
                    row = json.loads(line)
                    if row["kind"] == "done":
                        done += 1
                        continue
                    yield row
            expected = sum(1 for _ in p_in.open(encoding="utf-8"))
            if done != expected:
                raise RuntimeError(f"{p_out.name}: {done} records completed, expected {expected}")
            p_in.unlink()
            p_out.unlink()
