"""Generate positives: synthetic credentials placed in OSS context and templates.

Usage:
    python -m aegis_ml.build_positives [--per-format 600] [--seed 20261212]

Every generated value is labelled through the same TypeScript extractor and
features the extension ships (`featurize.cjs files --positives-only`).
Outputs `$AEGIS_DATA_DIR/datasets/positives.parquet` with one row per
candidate overlapping an injected secret, plus one `kind=miss` row for each
secret the extractor did not propose at all (it counts against recall).

Splits: an OSS-context positive takes the split of its host repository
(chosen first with probabilities 0.6 / 0.2 / 0.2); a template positive uses a
template kind assigned to that split (`inject.TEMPLATE_SPLIT`). Novel-vendor
positives (family `novel`) come in two disjoint sets: `novel_aug` (train only,
used by ablation c) and `novel_eval` (val/test, a family of never-seen vendors).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from collections.abc import Iterator
from typing import Any

import numpy as np
import pandas as pd

from aegis_ml.featurize_client import featurize_records, schema
from aegis_ml.generators import FORMATS, Format, Secret, sample_spec
from aegis_ml.inject import (
    LANG_OF_EXT,
    TEMPLATE_SPLIT,
    add_siblings,
    host_path_is_test,
    insert_into_file,
    render_template,
)
from aegis_ml.mine.extract import inside
from aegis_ml.paths import data_dir

SPLIT_PROBS = (("train", 0.6), ("val", 0.2), ("test", 0.2))
OSS_CONTEXT_SHARE = 0.7
TEST_HOST_SHARE = 0.1
SIBLING_SHARE = 0.15  # placements whose file holds 1-4 more secrets of the same format
MAX_HOST_BYTES = 100 * 1024


def sub_rng(seed: int, *parts: object) -> random.Random:
    h = hashlib.sha256(("/".join(map(str, (seed, *parts)))).encode()).digest()
    return random.Random(int.from_bytes(h[:8], "big"))


def choose_split(rng: random.Random) -> str:
    r = rng.random()
    acc = 0.0
    for s, p in SPLIT_PROBS:
        acc += p
        if r < acc:
            return s
    return SPLIT_PROBS[-1][0]


class HostPool:
    """Real files (from files.parquet) to inject into, per split, test/non-test."""

    def __init__(self, files: pd.DataFrame) -> None:
        f = files[(~files["lockfile"]) & (files["bytes"] <= MAX_HOST_BYTES) & files["ext"].isin(list(LANG_OF_EXT))]
        f = f.assign(is_test=f["path"].map(host_path_is_test))
        self.pool = {
            (split, is_test): g[["repo", "path", "ext"]].to_dict("records")
            for (split, is_test), g in f.groupby(["split", "is_test"])
        }
        self._cache: dict[tuple[str, str], str] = {}

    def pick(self, rng: random.Random, split: str) -> dict[str, str]:
        want_test = rng.random() < TEST_HOST_SHARE
        candidates = self.pool.get((split, want_test)) or self.pool[(split, not want_test)]
        return rng.choice(candidates)

    def text(self, repo: str, path: str) -> str:
        key = (repo, path)
        if key not in self._cache:
            if len(self._cache) > 4000:
                self._cache.clear()
            root = data_dir() / "repos" / repo.replace("/", "__")
            p = root / path
            if p.is_symlink() or not inside(root, p):
                raise ValueError(f"{repo}:{path} resolves outside the clone")
            self._cache[key] = p.read_bytes().decode("utf-8")
        return self._cache[key]


def make_positive(
    rng: random.Random,
    pool: HostPool,
    fmt: Format,
    secret: Secret,
    split: str,
    rid: str,
    force_template: bool = False,
    sibling_share: float = SIBLING_SHARE,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """One file with one labelled secret. Some files get unlabelled siblings of the same format,
    which only suits training: a benchmark must know every secret, so it passes `sibling_share=0`."""
    templates_for_split = [t for t, s in TEMPLATE_SPLIT.items() if s == split]
    if not force_template and rng.random() < OSS_CONTEXT_SHARE:
        host = pool.pick(rng, split)
        text, start, end, ident_kind = insert_into_file(
            rng, pool.text(host["repo"], host["path"]), host["ext"], fmt, secret
        )
        path = host["path"]
        meta: dict[str, Any] = {"mode": "oss", "host_repo": host["repo"], "template": None}
    else:
        tname = rng.choice(templates_for_split)
        path, text, start, end, ident_kind = render_template(rng, tname, fmt, secret)
        meta = {"mode": "template", "host_repo": None, "template": tname}
    siblings = 0
    if rng.random() < sibling_share:
        siblings = rng.randint(1, 4)
        text, start, end = add_siblings(rng, text, start, end, lambda r: fmt.gen(r).secret, siblings)
    assert text[start:end] == secret.secret, (fmt.name, rid)
    rec = {
        "id": rid,
        "path": path,
        "text": text,
        "positives": [{"start": start, "end": end, "family": fmt.family, "format": fmt.name}],
    }
    meta.update({"id": rid, "split": split, "ident_kind": ident_kind, "secret_len": end - start, "siblings": siblings})
    return rec, meta


def generate(
    per_format: int, seed: int, novel_aug: tuple[int, int], novel_eval: tuple[int, int]
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    files = pd.read_parquet(data_dir() / "datasets" / "files.parquet")
    pool = HostPool(files)
    records: list[dict[str, Any]] = []
    metas: dict[str, dict[str, Any]] = {}

    for fmt in FORMATS:
        for i in range(per_format):
            rng = sub_rng(seed, fmt.name, i)
            split = choose_split(rng)
            rec, meta = make_positive(rng, pool, fmt, fmt.gen(rng), split, f"pos:{fmt.name}:{i}")
            meta["set"] = "provider"
            records.append(rec)
            metas[rec["id"]] = meta

    # Novel vendors for augmentation (train only) and for evaluation (val/test), from disjoint seeds.
    for set_name, (n_vendors, per_vendor), splits in (
        ("novel_aug", novel_aug, ("train",)),
        ("novel_eval", novel_eval, ("val", "test")),
    ):
        for v in range(n_vendors):
            vrng = sub_rng(seed, set_name, "spec", v)
            spec = sample_spec(vrng)
            split = splits[v % len(splits)]
            for j in range(per_vendor):
                rng = sub_rng(seed, set_name, v, j)
                fmt = Format(name=f"{set_name}:{v}", family="novel", gen=spec.sample, note=spec.prefix)
                rec, meta = make_positive(rng, pool, fmt, spec.sample(rng), split, f"{set_name}:{v}:{j}")
                rec["positives"][0]["format"] = set_name
                meta.update({"set": set_name, "vendor": v})
                records.append(rec)
                metas[rec["id"]] = meta
    return records, metas


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--per-format", type=int, default=600)
    ap.add_argument("--seed", type=int, default=20261213)
    ap.add_argument("--novel-aug", type=int, nargs=2, default=(400, 15), metavar=("VENDORS", "PER_VENDOR"))
    ap.add_argument("--novel-eval", type=int, nargs=2, default=(120, 10), metavar=("VENDORS", "PER_VENDOR"))
    ap.add_argument("--processes", type=int, default=4)
    args = ap.parse_args(argv)

    names = schema()["names"]
    records, metas = generate(args.per_format, args.seed, tuple(args.novel_aug), tuple(args.novel_eval))
    print(f"[positives] {len(records)} placements generated", flush=True)

    out_dir = data_dir() / "datasets"

    def stream() -> Iterator[dict[str, Any]]:
        yield from records

    meta_rows: list[dict[str, Any]] = []
    xs: list[list[float]] = []
    for row in featurize_records(
        stream(), out_dir / "_work_pos", flags=["--positives-only", "--tokens"], processes=args.processes
    ):
        m = metas[row["id"]]
        meta_rows.append(
            {
                "id": row["id"],
                "kind": row["kind"],
                "split": m["split"],
                "set": m["set"],
                "mode": m["mode"],
                "template": m["template"],
                "host_repo": m["host_repo"],
                "ident_kind": m["ident_kind"],
                "siblings": m["siblings"],
                "family": row["family"],
                "format": row["format"],
                "start": row["start"],
                "end": row["end"],
                "origin": row.get("origin"),
                "rule": row["rule"],
                "s1": row["s1"],
                "pfx": row.get("pfx"),
                "tok": row.get("tok"),
            }
        )
        xs.append(row["x"] if row["kind"] == "cand" else [np.nan] * len(names))

    meta_df = pd.DataFrame(meta_rows)
    feats = pd.DataFrame(np.asarray(xs, dtype=np.float32), columns=[f"x{i}" for i in range(len(names))])
    pos = pd.concat([meta_df, feats], axis=1)
    pos["label"] = np.int8(1)  # every row is an injected secret; `kind` says whether the extractor proposed it
    for col in ("kind", "split", "set", "mode", "template", "host_repo", "ident_kind", "family", "format", "origin"):
        pos[col] = pos[col].astype("category")
    pos.to_parquet(out_dir / "positives.parquet", index=False)
    n_secrets = len(records)
    n_miss = int((pos["kind"] == "miss").sum())
    (out_dir / "positives_meta.json").write_text(
        json.dumps(
            {
                "placements": n_secrets,
                "candidate_rows": int((pos["kind"] == "cand").sum()),
                "misses": n_miss,
                "seed": args.seed,
                "per_format": args.per_format,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    print(
        f"[positives] {n_secrets} secrets -> {int((pos['kind'] == 'cand').sum())} candidate rows, {n_miss} missed by the extractor"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
