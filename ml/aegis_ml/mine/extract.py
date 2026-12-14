"""Mine hard negatives from the pinned OSS clones (ADR-0012).

For every repository in `ml/sources.lock.json`:
  * walk the clone at its pinned commit, keep text files (no NUL byte in the
    first 8 KiB) of a known source/config/docs type up to 200 KB, and lockfiles
    up to 1 MB (the extension's own size cap);
  * sample at most `--files-per-repo` of the non-lockfile files and at most
    `--lockfiles-per-repo` lockfiles, with a seed derived from the repository
    name (some repositories carry dozens of fixture lockfiles, which would
    otherwise dominate the negatives);
  * run the shipped candidate extractor + feature code on each file through
    `out/ml/featurize.cjs` and keep every candidate as a negative, except those
    overlapping a vendor rule (dropped: documentation example keys would be
    label noise; passwords in URLs have no vendor format and stay), recording
    {repo, commit, license, path, line}.

Outputs (under `$AEGIS_DATA_DIR/datasets/`):
  files.parquet      the sampled file index (also the host pool for injection)
  negatives.parquet  one row per negative candidate (features x0…xN, token, provenance)
and the committed summary `docs/results/stage2/negatives_summary.json`
(counts by repository, split and token type — no tokens).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from collections import Counter
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from aegis_ml.featurize_client import featurize_records, schema
from aegis_ml.negtypes import negative_type
from aegis_ml.paths import ML_ROOT, RESULTS_DIR, data_dir

MAX_FILE_BYTES = 200 * 1024
MAX_LOCKFILE_BYTES = 1024 * 1024

LOCKFILES = {
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "go.sum",
    "cargo.lock",
    "poetry.lock",
    "pipfile.lock",
    "gemfile.lock",
    "composer.lock",
    "mix.lock",
    "packages.lock.json",
    "flake.lock",
    "uv.lock",
    "pdm.lock",
    "gradle.lockfile",
    "bun.lock",
}
TEXT_EXT = {
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".go",
    ".java",
    ".kt",
    ".kts",
    ".rb",
    ".php",
    ".cs",
    ".rs",
    ".c",
    ".cc",
    ".cpp",
    ".h",
    ".hpp",
    ".swift",
    ".scala",
    ".sh",
    ".bash",
    ".ps1",
    ".lua",
    ".dart",
    ".vue",
    ".svelte",
    ".json",
    ".yaml",
    ".yml",
    ".toml",
    ".ini",
    ".cfg",
    ".conf",
    ".properties",
    ".xml",
    ".tf",
    ".tfvars",
    ".hcl",
    ".env",
    ".md",
    ".mdx",
    ".rst",
    ".txt",
    ".html",
    ".css",
    ".scss",
    ".sql",
    ".gradle",
    ".erb",
    ".haml",
    ".csproj",
    ".sln",
    ".snap",
    ".lock",
    ".pyi",
    ".proto",
    ".graphql",
}
TEXT_NAMES = {"dockerfile", "makefile", "gemfile", "rakefile", "procfile", ".npmrc", ".gitignore", ".editorconfig"}
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "target", "dist", "build"}


def is_lockfile(name: str) -> bool:
    n = name.lower()
    return n in LOCKFILES or n.endswith(".lock")


def is_text_candidate(path: Path) -> bool:
    name = path.name.lower()
    if is_lockfile(name) or name in TEXT_NAMES or name.startswith(".env"):
        return True
    return path.suffix.lower() in TEXT_EXT


def read_text(path: Path, limit: int) -> str | None:
    try:
        size = path.stat().st_size
        if size == 0 or size > limit:
            return None
        raw = path.read_bytes()
    except OSError:
        return None
    if b"\x00" in raw[:8192]:
        return None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def inside(root: Path, p: Path) -> bool:
    """True if `p` resolves to a location inside `root` (no symlink escapes)."""
    try:
        return p.resolve().is_relative_to(root.resolve())
    except OSError:
        return False


def walk(root: Path) -> Iterator[Path]:
    """Regular text files under `root`. Symlinks are never followed: a cloned
    repository could otherwise point the miner at files outside the clone."""
    stack = [root]
    while stack:
        d = stack.pop()
        try:
            entries = sorted(d.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for p in entries:
            if p.is_symlink():
                continue
            if p.is_dir():
                if p.name not in SKIP_DIRS:
                    stack.append(p)
            elif p.is_file() and is_text_candidate(p) and inside(root, p):
                yield p


def seed_for(name: str) -> int:
    return int.from_bytes(hashlib.sha256(name.encode()).digest()[:8], "big")


def sample_repo(entry: dict[str, str], files_per_repo: int, lockfiles_per_repo: int) -> list[dict[str, Any]]:
    root = data_dir() / "repos" / entry["name"].replace("/", "__")
    if not root.exists():
        raise FileNotFoundError(f"{root} missing — run `python -m aegis_ml.mine.clone` first")
    lock: list[Path] = []
    other: list[Path] = []
    for p in walk(root):
        (lock if is_lockfile(p.name) else other).append(p)
    rng = random.Random(seed_for(entry["name"]))
    picked = (rng.sample(lock, lockfiles_per_repo) if len(lock) > lockfiles_per_repo else lock) + (
        rng.sample(other, files_per_repo) if len(other) > files_per_repo else other
    )
    rows = []
    for p in picked:
        text = read_text(p, MAX_LOCKFILE_BYTES if is_lockfile(p.name) else MAX_FILE_BYTES)
        if text is None:
            continue
        rel = p.relative_to(root).as_posix()
        rows.append(
            {
                "repo": entry["name"],
                "commit": entry["commit"],
                "license": entry["license"],
                "split": entry["split"],
                "path": rel,
                "ext": p.suffix.lower(),
                "lockfile": is_lockfile(p.name),
                "bytes": len(text.encode("utf-8")),
                "text": text,
            }
        )
    return rows


def line_starts(text: str) -> np.ndarray:
    idx = [0]
    pos = text.find("\n")
    while pos != -1:
        idx.append(pos + 1)
        pos = text.find("\n", pos + 1)
    return np.asarray(idx, dtype=np.int64)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--files-per-repo", type=int, default=600)
    ap.add_argument("--lockfiles-per-repo", type=int, default=4)
    ap.add_argument("--processes", type=int, default=4)
    args = ap.parse_args(argv)

    lock = json.loads((ML_ROOT / "sources.lock.json").read_text(encoding="utf-8"))
    names = schema()["names"]
    out_dir = data_dir() / "datasets"
    out_dir.mkdir(parents=True, exist_ok=True)

    files: list[dict[str, Any]] = []
    for entry in lock:
        rows = sample_repo(entry, args.files_per_repo, args.lockfiles_per_repo)
        files.extend(rows)
        print(f"[extract] {entry['name']}: {len(rows)} files", flush=True)

    by_id = {f"{f['repo']}:{f['path']}": f for f in files}
    starts_cache: dict[str, np.ndarray] = {}

    def records() -> Iterator[dict[str, Any]]:
        for fid, f in by_id.items():
            yield {"id": fid, "path": f["path"], "text": f["text"]}

    chunks: list[pd.DataFrame] = []
    meta: list[dict[str, Any]] = []
    xs: list[list[float]] = []
    dropped_rule = Counter[str]()

    def flush() -> None:
        if not meta:
            return
        df = pd.DataFrame(meta)
        feats = pd.DataFrame(np.asarray(xs, dtype=np.float32), columns=[f"x{i}" for i in range(len(names))])
        chunks.append(pd.concat([df, feats], axis=1))
        meta.clear()
        xs.clear()

    for row in featurize_records(records(), out_dir / "_work_neg", flags=["--tokens"], processes=args.processes):
        f = by_id[row["id"]]
        if row["rule"]:
            dropped_rule[f["repo"]] += 1
            continue
        if row["id"] not in starts_cache:
            starts_cache.clear()
            starts_cache[row["id"]] = line_starts(f["text"])
        line = int(np.searchsorted(starts_cache[row["id"]], row["start"], side="right"))
        meta.append(
            {
                "id": row["id"],
                "repo": f["repo"],
                "commit": f["commit"],
                "license": f["license"],
                "split": f["split"],
                "path": f["path"],
                "line": line,
                "start": row["start"],
                "end": row["end"],
                "origin": row["origin"],
                "rule": 0,  # rule-overlapping candidates were dropped above
                "s1": row["s1"],
                "pfx": row["pfx"],
                "tok": row["tok"],
                "ntype": negative_type(row["tok"]),
            }
        )
        xs.append(row["x"])
        if len(meta) >= 50_000:
            flush()
    flush()

    neg = pd.concat(chunks, ignore_index=True)
    for col in ("repo", "commit", "license", "split", "path", "origin", "ntype"):
        neg[col] = neg[col].astype("category")
    neg["label"] = 0
    neg.to_parquet(out_dir / "negatives.parquet", index=False)
    pd.DataFrame([{k: v for k, v in f.items() if k != "text"} for f in files]).to_parquet(
        out_dir / "files.parquet", index=False
    )

    summary = {
        "feature_schema": {"version": schema()["version"], "n_features": len(names)},
        "files_per_repo_cap": args.files_per_repo,
        "lockfiles_per_repo_cap": args.lockfiles_per_repo,
        "files": len(files),
        "negatives": int(len(neg)),
        "dropped_rule_overlap": int(sum(dropped_rule.values())),
        "dropped_rule_overlap_by_repo": dict(sorted(dropped_rule.items())),
        "by_split": {k: int(v) for k, v in neg["split"].value_counts().sort_index().items() if v > 0},
        "by_type": {k: int(v) for k, v in neg["ntype"].value_counts().items() if v > 0},
        "by_repo": {
            r: {
                "split": g["split"].iloc[0],
                "license": g["license"].iloc[0],
                "commit": g["commit"].iloc[0],
                "negatives": int(len(g)),
                "by_type": {k: int(v) for k, v in g["ntype"].value_counts().items() if v > 0},
            }
            for r, g in neg.groupby("repo", observed=True)
        },
        "stage1_flags_on_negatives": int((neg["s1"] >= 1).sum()),
    }
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    (RESULTS_DIR / "negatives_summary.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8", newline="\n"
    )
    print(f"[extract] {len(files)} files -> {len(neg)} negatives ({sum(dropped_rule.values())} rule-overlap dropped)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
