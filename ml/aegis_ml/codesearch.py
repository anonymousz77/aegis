"""Build the code-search benchmark from CodeSearchNet (Husain et al., 2019).

    python -m aegis_ml.codesearch fetch            # download the pinned files (about 110 MB)
    python -m aegis_ml.codesearch build --split test

CodeSearchNet pairs functions of open-source repositories with their
documentation. The documentation becomes the query; it is removed from the code,
and the search has to find the function again among up to 10,000 others of the
same language.

Functions are written back into source files (functions of one original file
together, methods inside their class), because the benchmark runs the product's
own indexer, parser and chunker on a folder, not a special code path. The corpus
stays outside the repository; only aggregate numbers are committed.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
import shutil
import textwrap
import urllib.request
from pathlib import Path

import pandas as pd

from aegis_ml.paths import data_dir

REVISION = "bd0cf261e357a3eb5c8fba490d23ec1a1cd59555"
BASE = f"https://huggingface.co/datasets/code-search-net/code_search_net/resolve/{REVISION}"
EXTENSION = {"python": "py", "javascript": "js", "go": "go", "java": "java", "php": "php", "ruby": "rb"}
CORPUS_SIZE = 10_000
QUERIES = 500
SEED = 20261213


def root() -> Path:
    return data_dir() / "codesearch"


def fetch(splits: list[str]) -> None:
    sums: dict[str, str] = {}
    for lang in EXTENSION:
        for split in splits:
            target = root() / "raw" / f"{lang}-{split}.parquet"
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                part = target.with_suffix(".part")
                request = urllib.request.Request(
                    f"{BASE}/{lang}/{split}-00000-of-00001.parquet", headers={"User-Agent": "dataset-download"}
                )
                with urllib.request.urlopen(request, timeout=120) as res, part.open("wb") as out:
                    shutil.copyfileobj(res, out)
                part.replace(target)
            sums[target.name] = hashlib.sha256(target.read_bytes()).hexdigest()
            print(f"[codesearch] {target.name}: {target.stat().st_size / 1e6:.1f} MB", flush=True)
    (root() / "raw" / f"SHA256-{'-'.join(splits)}.json").write_text(json.dumps(sums, indent=1), encoding="utf-8")


def query_of(doc: str) -> str | None:
    """First paragraph of the documentation, or None when it is not a usable question."""
    first = re.split(r"\n\s*\n|\n\s*(?=[@:]\w)|\n\s*(?:Args|Parameters|Returns|Example)", doc.strip())[0]
    text = re.sub(r"</?\w+[^>]*>|\{@\w+ ([^}]*)\}", r"\1", first)
    text = re.sub(r"\s+", " ", text).strip()
    words = text.split()
    if not 4 <= len(words) <= 60 or not text.isascii():
        return None
    if re.search(r"https?://|inheritdoc|todo|deprecated|auto-?generated|^@|^:", text, re.I):
        return None
    return text


def without_docstring(code: str, doc: str) -> str | None:
    """Python code without its docstring; None when the docstring cannot be located."""
    at = code.find(doc.strip().split("\n")[0])
    if at < 0:
        return None
    for quote in ('"""', "'''", '"', "'"):
        start = code.rfind(quote, 0, at)
        if start >= 0 and code[start + len(quote) : at].strip() == "":
            end = code.find(quote, at)
            line_start = code.rfind("\n", 0, start) + 1
            return None if end < 0 else code[:line_start] + code[end + len(quote) :].lstrip(" \t").removeprefix("\n")
    return None


def dedented(code: str) -> str:
    """The first line of a method comes without its indentation, the others with it."""
    head, _, rest = code.partition("\n")
    return f"{head.strip()}\n{textwrap.dedent(rest)}" if rest else head.strip()


def python_body(code: str) -> str:
    head, _, rest = code.partition("\n")
    return f"{head.strip()}\n{textwrap.indent(textwrap.dedent(rest), '    ')}" if rest else head.strip()


def safe_path(repo: str, path: str) -> str:
    parts = [re.sub(r"[^\w.\-]", "_", p)[:60] for p in f"{repo}/{path}".split("/") if p not in ("", ".", "..")]
    return "/".join(parts)


def build(split: str) -> None:
    for lang, ext in EXTENSION.items():
        rng = random.Random(f"{SEED}-{lang}-{split}")
        raw = pd.read_parquet(root() / "raw" / f"{lang}-{split}.parquet")
        raw = raw.drop_duplicates("func_code_string")
        rows = []
        for r in raw.itertuples():
            code, doc = str(r.func_code_string), str(r.func_documentation_string)
            bare = without_docstring(code, doc) if lang == "python" else code
            if not bare or len(bare) > 20_000 or bare.count("\n") < 2:
                continue
            cls, _, _ = str(r.func_name).rpartition(".")
            name = re.sub(r"\W", "_", cls) or "Code"
            body = python_body(bare) if lang == "python" else dedented(bare)
            rows.append((safe_path(str(r.repository_name), str(r.func_path_in_repository)), name, body, query_of(doc)))
        rng.shuffle(rows)
        rows = rows[:CORPUS_SIZE]

        out = root() / split / lang
        if out.exists():
            shutil.rmtree(out)
        files: dict[str, list[tuple[str, str, str | None]]] = {}
        for path, name, body, query in rows:
            stem = path.rsplit(".", 1)[0]
            files.setdefault(f"{stem}.{ext}".lower(), []).append((name, body, query))
        answers: dict[str, list[tuple[str, int, int]]] = {}
        for path, functions in files.items():
            lines: list[str] = ["<?php"] if lang == "php" else []
            for cls in dict.fromkeys(f[0] for f in functions):
                wrapped = lang in ("java", "php")
                if wrapped:
                    lines.append(f"class {cls} {{")
                for name, body, query in functions:
                    if name != cls:
                        continue
                    start = len(lines) + 1
                    lines += body.rstrip().split("\n")
                    if query:
                        answers.setdefault(query, []).append((path, start, len(lines)))
                    lines.append("")
                if wrapped:
                    lines += ["}", ""]
            target = out / "corpus" / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")

        # The same sentence on two functions has two right answers: not a fair question.
        unique = sorted(q for q, a in answers.items() if len(a) == 1)
        picked = rng.sample(unique, min(QUERIES, len(unique)))
        with (out / "queries.jsonl").open("w", encoding="utf-8", newline="\n") as f:
            for q in picked:
                path, start, end = answers[q][0]
                f.write(json.dumps({"query": q, "file": path, "start": start, "end": end}) + "\n")
        print(
            f"[codesearch] {split}/{lang}: {len(rows)} functions in {len(files)} files, {len(picked)} queries",
            flush=True,
        )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("step", choices=["fetch", "build"])
    ap.add_argument("--split", choices=["validation", "test"], default="test")
    args = ap.parse_args(argv)
    if args.step == "fetch":
        fetch([args.split])
    else:
        build(args.split)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
