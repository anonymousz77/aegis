"""Competitor benchmark on one shared corpus (G3).

    python -m aegis_ml.bench corpus     # write the corpus + ground truth under $AEGIS_DATA_DIR/bench/
    python -m aegis_ml.bench run        # run gitleaks, TruffleHog (--no-verification), detect-secrets, Aegis
    python -m aegis_ml.bench score      # line-level P/R/F1 -> docs/results/benchmark/

Corpus: real files from the *test*-split repositories (never seen in training)
plus test-split placements of every generated format (same generator and
placement code as training, different seeds). Each tool scans the same
directory with its default rules. A ground-truth secret counts as found when a
tool reports any finding on its file and line. Any other finding in a real file
is a false alarm; those in our own template files are counted apart, because a
rule that dislikes one template line would otherwise count dozens of times. Raw
tool outputs are committed with secret values removed.

No tool may check candidate secrets online: TruffleHog runs with
``--no-verification`` and detect-secrets with ``--no-verify``.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import random
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pandas as pd

from aegis_ml.build_positives import HostPool, make_positive, sub_rng
from aegis_ml.generators import FORMATS, Format, sample_spec
from aegis_ml.paths import REPO_ROOT, data_dir

RESULTS = REPO_ROOT / "docs" / "results" / "benchmark"
SEED = 4242
PER_FORMAT = 20
NOVEL_VENDORS = 50
NEG_FILES = 2000


def tool(name: str) -> str:
    found = shutil.which(name)
    if found is None:
        raise SystemExit(f"{name} is not on the PATH")
    return found


def bench_dir() -> Path:
    return data_dir() / "bench"


def line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


# ----------------------------------------------------------------------------- corpus
def build_corpus() -> None:
    root = bench_dir() / "corpus"
    if root.exists():
        shutil.rmtree(root)
    root.mkdir(parents=True)
    files = pd.read_parquet(data_dir() / "datasets" / "files.parquet")
    pool = HostPool(files)
    truth: list[dict[str, Any]] = []

    def write(rel: str, text: str) -> None:
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(text.encode("utf-8"))

    placements: list[tuple[Format, Any, str]] = []
    for fmt in FORMATS:
        for i in range(PER_FORMAT):
            rng = sub_rng(SEED, fmt.name, i)
            placements.append((fmt, rng, f"{fmt.name}-{i}"))
    for v in range(NOVEL_VENDORS):
        spec = sample_spec(sub_rng(SEED, "novel-spec", v))
        fmt = Format(name="novel_vendor", family="novel", gen=spec.sample, note=spec.prefix)
        placements.append((fmt, sub_rng(SEED, "novel", v), f"novel-{v}"))

    for fmt, rng, rid in placements:
        rec, meta = make_positive(rng, pool, fmt, fmt.gen(rng), "test", rid, sibling_share=0)
        rel = f"pos/{rid}/{rec['path']}"
        write(rel, rec["text"])
        p = rec["positives"][0]
        secret = rec["text"][p["start"] : p["end"]]
        truth.append(
            {
                "file": rel,
                "line": line_of(rec["text"], p["start"]),
                "family": fmt.family,
                "format": fmt.name,
                "mode": meta["mode"],
                "ident_kind": meta["ident_kind"],
                "secret_sha256": hashlib.sha256(secret.encode()).hexdigest(),
            }
        )

    neg = files[(files["split"] == "test") & (~files["lockfile"])]
    lock = files[(files["split"] == "test") & (files["lockfile"])]
    rng = random.Random(SEED)
    picks = rng.sample(list(neg.itertuples()), min(NEG_FILES, len(neg))) + list(lock.itertuples())
    for f in picks:
        src = data_dir() / "repos" / str(f.repo).replace("/", "__") / str(f.path)
        write(f"neg/{str(f.repo).replace('/', '__')}/{f.path}", src.read_bytes().decode("utf-8"))

    (bench_dir() / "truth.json").write_text(json.dumps(truth, indent=1), encoding="utf-8")
    RESULTS.mkdir(parents=True, exist_ok=True)
    # Committed answer key: where every credential is and what kind it is, never the credential.
    public = [{k: t[k] for k in ("file", "line", "family", "format", "mode")} for t in truth]
    (RESULTS / "truth.json").write_text(json.dumps(public, indent=0) + "\n", encoding="utf-8", newline="\n")
    print(f"[bench] corpus: {len(truth)} secrets in {len(placements)} files, {len(picks)} negative files")


# ----------------------------------------------------------------------------- tools
def _rel(path: str) -> str:
    """Path inside the corpus, whether a tool prints it absolute or relative to some parent folder."""
    p = Path(path).as_posix().removeprefix("./")
    if p.startswith(("neg/", "pos/")):  # relative already; a repository may have a `corpus` folder of its own
        return p
    marker = "/corpus/"
    return p.split(marker, 1)[1] if marker in p else p


def run_gitleaks(corpus: Path, out: Path) -> list[dict[str, Any]]:
    report = out / "gitleaks.raw.json"
    subprocess.run(
        [tool("gitleaks"), "dir", str(corpus), "--no-banner", "--exit-code", "0",
         "--report-format", "json", "--report-path", str(report), "--redact"],
        check=True, capture_output=True,
    )  # fmt: skip
    rows = json.loads(report.read_text(encoding="utf-8") or "[]")
    report.unlink()
    return [{"file": _rel(r["File"]), "line": int(r["StartLine"]), "rule": r["RuleID"]} for r in rows]


def run_trufflehog(corpus: Path, out: Path) -> list[dict[str, Any]]:
    res = subprocess.run(
        [tool("trufflehog"), "filesystem", str(corpus), "--json", "--no-verification",
         "--no-update", "--results=unverified,unknown,verified"],
        check=True, capture_output=True, text=True, encoding="utf-8",
    )  # fmt: skip
    rows = []
    for line in res.stdout.splitlines():
        if not line.startswith("{"):
            continue
        r = json.loads(line)
        fs_meta = r.get("SourceMetadata", {}).get("Data", {}).get("Filesystem", {})
        if "file" in fs_meta:
            rows.append(
                {"file": _rel(fs_meta["file"]), "line": int(fs_meta.get("line", 0)), "rule": r.get("DetectorName")}
            )
    return rows


def run_detect_secrets(corpus: Path, out: Path) -> list[dict[str, Any]]:
    # It silently skips files outside its working directory.
    res = subprocess.run(
        [sys.executable, "-m", "detect_secrets", "scan", "--no-verify", "--all-files", "."],
        check=True, capture_output=True, text=True, encoding="utf-8", cwd=corpus,
    )  # fmt: skip
    data = json.loads(res.stdout)
    return [
        {"file": _rel(f), "line": int(r["line_number"]), "rule": r["type"]}
        for f, items in data["results"].items()
        for r in items
    ]


def aegis(corpus: Path, *flags: str) -> list[dict[str, Any]]:
    cli = REPO_ROOT / "cli" / "dist" / "aegis.cjs"
    if not cli.exists():
        raise FileNotFoundError(f"{cli} not built (npm run build)")
    res = subprocess.run(
        ["node", str(cli), "scan", "--format", "json", "--fail-on", "never", *flags],
        check=True, capture_output=True, text=True, encoding="utf-8", cwd=corpus,
    )  # fmt: skip
    data = json.loads(res.stdout)
    if not flags and data["stats"]["stage2"] == "off":
        raise RuntimeError("the CLI was built without a stage-2 model")
    total = sum(1 for p in corpus.rglob("*") if p.is_file())
    print(f"[bench] aegis scanned {data['stats']['files']} of {total} files", flush=True)
    if data["stats"]["files"] < 0.98 * total:
        raise RuntimeError("Aegis left out part of the corpus; is it inside a git checkout that ignores it?")
    return [
        {
            "file": _rel(f["file"]),
            "line": int(f["line"]),
            "rule": f.get("ruleId") or f.get("source"),
            "severity": f["severity"],
        }
        for f in data["findings"]
    ]


def run_aegis(corpus: Path, out: Path) -> list[dict[str, Any]]:
    return aegis(corpus)


def run_aegis_stage1(corpus: Path, out: Path) -> list[dict[str, Any]]:
    return aegis(corpus, "--no-stage2")


TOOLS = {
    "gitleaks": run_gitleaks,
    "trufflehog": run_trufflehog,
    "detect-secrets": run_detect_secrets,
    "aegis": run_aegis,
    "aegis-rules-and-entropy": run_aegis_stage1,
}


def versions() -> dict[str, str]:
    """What was compared, so that the table can be reproduced."""

    def first_line(*cmd: str) -> str:
        res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
        return ((res.stdout.strip() or res.stderr.strip()).splitlines() or ["unknown"])[0]

    return {
        "gitleaks": first_line(tool("gitleaks"), "version"),
        "trufflehog": first_line(tool("trufflehog"), "--version").removeprefix("trufflehog "),
        "detect-secrets": importlib.metadata.version("detect-secrets"),
        "aegis": json.loads((REPO_ROOT / "package.json").read_text(encoding="utf-8"))["version"],
    }


def run_tools(only: list[str] | None) -> None:
    corpus = bench_dir() / "corpus"
    RESULTS.mkdir(parents=True, exist_ok=True)
    timings = {}
    for name, fn in TOOLS.items():
        if only and name not in only:
            continue
        t = time.perf_counter()
        rows = fn(corpus, RESULTS)
        timings[name] = round(time.perf_counter() - t, 2)
        known = {(corpus / r["file"]).is_file() for r in rows}
        if known != {True}:
            raise RuntimeError(f"{name} found nothing, or names files that are not in the corpus")
        # Committed raw output: file, line and rule only — never a secret value.
        (RESULTS / f"{name}.findings.json").write_text(
            json.dumps(sorted(rows, key=lambda r: (r["file"], r["line"])), indent=0) + "\n",
            encoding="utf-8",
            newline="\n",
        )
        print(f"[bench] {name}: {len(rows)} findings in {timings[name]} s", flush=True)
    prev = json.loads((RESULTS / "timings.json").read_text()) if (RESULTS / "timings.json").exists() else {}
    prev.update(timings)
    (RESULTS / "timings.json").write_text(json.dumps(prev, indent=2) + "\n", encoding="utf-8", newline="\n")
    (RESULTS / "versions.json").write_text(json.dumps(versions(), indent=2) + "\n", encoding="utf-8", newline="\n")


# ----------------------------------------------------------------------------- scoring
def score() -> None:
    truth = pd.DataFrame(json.loads((bench_dir() / "truth.json").read_text(encoding="utf-8")))
    key = set(zip(truth["file"], truth["line"], strict=True))
    templates = set(truth.loc[truth["mode"] == "template", "file"])
    clean_files = sum(1 for p in (bench_dir() / "corpus" / "neg").rglob("*") if p.is_file())
    (RESULTS / "corpus.json").write_text(
        json.dumps({"secrets": len(truth), "clean_files": clean_files, "seed": SEED}, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    rows = []
    per_family = []
    findings: dict[str, list[dict[str, Any]]] = {}
    for name in TOOLS:
        path = RESULTS / f"{name}.findings.json"
        if not path.exists():
            continue
        findings[name] = json.loads(path.read_text(encoding="utf-8"))
        if name == "aegis":
            findings["aegis-high-severity"] = [r for r in findings[name] if r["severity"] == "high"]
    for name, reported in findings.items():
        hits = {(r["file"], r["line"]) for r in reported}
        tp_mask = truth.apply(lambda r, hits=hits: (r["file"], r["line"]) in hits, axis=1)
        wrong = {h for h in hits if h not in key}
        fp = len({h for h in wrong if h[0] not in templates})
        clean_alarmed = len({f for f, _ in wrong if f.startswith("neg/")})
        tp = int(tp_mask.sum())
        fn = len(truth) - tp
        precision = tp / (tp + fp) if tp + fp else 0.0
        recall = tp / len(truth)
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
        rows.append(
            {
                "tool": name,
                "tp": tp,
                "fp": fp,
                "fn": fn,
                "fp_in_templates": len(wrong) - fp,
                "precision": precision,
                "recall": recall,
                "f1": f1,
                "clean_files_with_alarm": clean_alarmed,
                "clean_files_with_alarm_per_1k": 1000 * clean_alarmed / clean_files,
                "novel_vendor_recall": float(tp_mask[truth["family"] == "novel"].mean()),
            }
        )
        for fam, g in truth.assign(hit=tp_mask).groupby("family"):
            per_family.append({"tool": name, "family": fam, "secrets": len(g), "recall": float(g["hit"].mean())})
    pd.DataFrame(rows).to_csv(RESULTS / "summary.csv", index=False, lineterminator="\n")
    pd.DataFrame(per_family).to_csv(RESULTS / "per_family.csv", index=False, lineterminator="\n")
    print(pd.DataFrame(rows).to_string(index=False))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("step", choices=["corpus", "run", "score"])
    ap.add_argument("--tools", nargs="*")
    args = ap.parse_args(argv)
    if args.step == "corpus":
        build_corpus()
    elif args.step == "run":
        run_tools(args.tools)
    else:
        score()
    return 0


if __name__ == "__main__":
    sys.exit(main())
