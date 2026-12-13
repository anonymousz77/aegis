"""Shallow-clone the pinned hard-negative sources and verify their licenses.

Usage:
    python -m aegis_ml.mine.clone [--pin] [--workers 4]

`--pin` records the current default-branch HEAD of every repository in
`ml/sources.lock.json`; without it, the commits already in the lock file are
fetched, so a rebuild sees exactly the same code. Clones go to
`$AEGIS_DATA_DIR/repos/<owner>__<name>` (default `~/.cache/aegis-ml`).
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import yaml

from aegis_ml.paths import ML_ROOT, data_dir

PERMISSIVE = {"MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Unlicense"}
LICENSE_FILES = (
    "LICENSE",
    "LICENSE.md",
    "LICENSE.txt",
    "LICENSE-MIT",
    "LICENSE-APACHE",
    "COPYING",
    "LICENCE",
    "MIT-LICENSE",
)


def run(cmd: list[str], cwd: Path | None = None) -> str:
    res = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if res.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)} failed: {res.stderr.strip()[:500]}")
    return res.stdout.strip()


def github_meta(name: str) -> dict[str, str]:
    out = run(["gh", "api", f"repos/{name}", "--jq", "[.license.spdx_id, .default_branch] | @tsv"])
    spdx, branch = out.split("\t")
    return {"spdx": spdx, "branch": branch}


def head_commit(name: str, branch: str) -> str:
    return run(["gh", "api", f"repos/{name}/commits/{branch}", "--jq", ".sha"])


def checked_out(dest: Path) -> str | None:
    """The commit in the working tree; None when the first checkout did not finish."""
    try:
        return run(["git", "rev-parse", "--verify", "--quiet", "HEAD"], cwd=dest)
    except RuntimeError:
        return None


def clone_at(name: str, commit: str, dest: Path) -> None:
    if (dest / ".git").exists() and checked_out(dest) == commit:
        return
    dest.mkdir(parents=True, exist_ok=True)
    if not (dest / ".git").exists():
        run(["git", "init", "-q"], cwd=dest)
        run(["git", "remote", "add", "origin", f"https://github.com/{name}.git"], cwd=dest)
    # Keep upstream bytes: a global core.autocrlf=true (Git for Windows default)
    # would turn LF into CRLF and make mined files differ from injected lines.
    run(["git", "config", "core.autocrlf", "false"], cwd=dest)
    run(["git", "config", "core.eol", "lf"], cwd=dest)
    # Some repositories have paths beyond the 260 characters Windows allows by default.
    run(["git", "config", "core.longpaths", "true"], cwd=dest)
    # Check symlinks out as plain files so nothing in a clone can point outside it.
    run(["git", "config", "core.symlinks", "false"], cwd=dest)
    run(["git", "-c", "protocol.version=2", "fetch", "-q", "--depth", "1", "origin", commit], cwd=dest)
    run(["git", "checkout", "-q", "--force", commit], cwd=dest)


def license_file_present(dest: Path) -> str | None:
    """The license file's name as the repository spells it ("license", "License.txt").

    Comparing without case keeps Linux in step with Windows and macOS, whose file
    systems find "LICENSE" whichever way it is written.
    """
    present = {entry.name.lower(): entry.name for entry in dest.iterdir()}
    for f in LICENSE_FILES:
        if f.lower() in present:
            return present[f.lower()]
    return None


def process(entry: dict[str, str], lock: dict[str, dict[str, str]], pin: bool) -> dict[str, str]:
    name = entry["name"]
    meta = github_meta(name)
    if meta["spdx"] not in PERMISSIVE:
        raise RuntimeError(f"{name}: license {meta['spdx']} is not in the permissive allow-list")
    commit = lock.get(name, {}).get("commit") if not pin else None
    if not commit:
        commit = head_commit(name, meta["branch"])
    dest = data_dir() / "repos" / name.replace("/", "__")
    clone_at(name, commit, dest)
    lic = license_file_present(dest)
    if lic is None:
        raise RuntimeError(f"{name}: no LICENSE file at {commit}")
    return {"name": name, "commit": commit, "license": meta["spdx"], "license_file": lic, "split": entry["split"]}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pin", action="store_true", help="re-pin every repository to its current HEAD")
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args(argv)

    sources = yaml.safe_load((ML_ROOT / "sources.yaml").read_text(encoding="utf-8"))["repos"]
    lock_path = ML_ROOT / "sources.lock.json"
    lock = {r["name"]: r for r in json.loads(lock_path.read_text(encoding="utf-8"))} if lock_path.exists() else {}

    results: list[dict[str, str]] = []
    failures: list[str] = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {pool.submit(process, e, lock, args.pin): e["name"] for e in sources}
        for fut in as_completed(futures):
            name = futures[fut]
            try:
                results.append(fut.result())
                print(f"[clone] ok   {name}", flush=True)
            except Exception as exc:  # noqa: BLE001 - report every failure, then exit non-zero
                failures.append(f"{name}: {exc}")
                print(f"[clone] FAIL {name}: {exc}", flush=True)

    results.sort(key=lambda r: r["name"])
    lock_path.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"[clone] {len(results)} ok, {len(failures)} failed; lock written to {lock_path}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
