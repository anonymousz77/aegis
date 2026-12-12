"""Runs the TypeScript feature service (`out/ml/featurize.cjs`) from Python (ADR-0002).

Records are sharded across up to `processes` Node processes. Each shard is
written to a JSONL file, fed to one `node featurize.cjs files …` process, and
its output streamed back. Output rows keep the input record order within a
shard; shards are yielded in order, so the overall order is deterministic.

Offsets: Python indexes strings by code point, JavaScript by UTF-16 code unit.
Callers always pass and receive code-point offsets; the client converts for
texts that contain characters outside the Basic Multilingual Plane.
"""

from __future__ import annotations

import bisect
import json
import shutil
import subprocess
from collections.abc import Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from aegis_ml.paths import REPO_ROOT

FEATURIZE_JS = REPO_ROOT / "out" / "ml" / "featurize.cjs"


@dataclass(frozen=True)
class OffsetMap:
    """Converts between code-point and UTF-16 offsets for one text."""

    cp: list[int]  # code-point index of each astral character
    u16: list[int]  # UTF-16 index of the same characters

    @staticmethod
    def build(text: str) -> OffsetMap | None:
        cp = [i for i, ch in enumerate(text) if ord(ch) > 0xFFFF]
        if not cp:
            return None
        return OffsetMap(cp, [c + k for k, c in enumerate(cp)])

    def to_u16(self, offset: int) -> int:
        return offset + bisect.bisect_left(self.cp, offset)

    def to_cp(self, offset: int) -> int:
        # An offset inside a surrogate pair maps to the start of that character.
        return offset - bisect.bisect_left(self.u16, offset)


def _to_node(rec: dict[str, Any], m: OffsetMap | None) -> dict[str, Any]:
    if m is None or not rec.get("positives"):
        return rec
    pos = [{**p, "start": m.to_u16(p["start"]), "end": m.to_u16(p["end"])} for p in rec["positives"]]
    return {**rec, "positives": pos}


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
    maps: dict[Any, OffsetMap] = {}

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
        m = OffsetMap.build(rec["text"])
        if m is not None:
            maps[rec["id"]] = m
        buf.append(json.dumps(_to_node(rec, m), ensure_ascii=False))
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
                    m = maps.get(row["id"])
                    if m is not None:
                        row["start"], row["end"] = m.to_cp(row["start"]), m.to_cp(row["end"])
                    yield row
            expected = sum(1 for _ in p_in.open(encoding="utf-8"))
            if done != expected:
                raise RuntimeError(f"{p_out.name}: {done} records completed, expected {expected}")
            p_in.unlink()
            p_out.unlink()
