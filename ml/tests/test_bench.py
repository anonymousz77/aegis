"""The benchmark must never let a tool check candidate secrets online."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pandas as pd
import pytest

from aegis_ml import bench


@pytest.fixture
def commands(monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    seen: list[list[str]] = []

    def fake_run(cmd: list[str], **_: Any) -> subprocess.CompletedProcess[str]:
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"results": {}}), stderr="")

    monkeypatch.setattr(bench.subprocess, "run", fake_run)
    monkeypatch.setattr(bench, "tool", lambda name: name)
    return seen


def test_detect_secrets_runs_without_network_verification(commands: list[list[str]], tmp_path: Path) -> None:
    assert bench.run_detect_secrets(tmp_path, tmp_path) == []
    assert "--no-verify" in commands[0]


def test_paths_are_the_same_however_a_tool_prints_them() -> None:
    for printed in ("/data/bench/corpus/neg/a/b.py", ".data/bench/corpus/neg/a/b.py", "./neg/a/b.py", "neg/a/b.py"):
        assert bench._rel(printed) == "neg/a/b.py"
    assert bench._rel("neg/a/fuzz/corpus/seed.json") == "neg/a/fuzz/corpus/seed.json"


def test_a_tool_that_finds_nothing_stops_the_comparison(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, commands: list[list[str]]
) -> None:
    monkeypatch.setattr(bench, "bench_dir", lambda: tmp_path)
    monkeypatch.setattr(bench, "RESULTS", tmp_path / "results")
    (tmp_path / "corpus" / "neg").mkdir(parents=True)
    with pytest.raises(RuntimeError, match="found nothing"):
        bench.run_tools(["detect-secrets"])


def test_scoring_counts_false_alarms_in_real_files_only(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    results = tmp_path / "results"
    results.mkdir()
    monkeypatch.setattr(bench, "bench_dir", lambda: tmp_path)
    monkeypatch.setattr(bench, "RESULTS", results)
    (tmp_path / "corpus" / "neg").mkdir(parents=True)
    (tmp_path / "corpus" / "neg" / "clean.py").write_text("x = 1\n", encoding="utf-8")
    truth = [
        {"file": "pos/a/host.py", "line": 3, "family": "aws", "format": "a", "mode": "oss"},
        {"file": "pos/b/.env", "line": 2, "family": "novel", "format": "b", "mode": "template"},
    ]
    (tmp_path / "truth.json").write_text(json.dumps(truth), encoding="utf-8")
    found = [
        ("pos/a/host.py", 3, "high"),
        ("pos/a/host.py", 9, "medium"),
        ("pos/b/.env", 1, "medium"),
        ("neg/clean.py", 1, "medium"),
    ]
    rows = [{"file": f, "line": n, "rule": "r", "severity": s} for f, n, s in found]
    (results / "aegis.findings.json").write_text(json.dumps(rows), encoding="utf-8")
    bench.score()
    table = pd.read_csv(results / "summary.csv").set_index("tool")
    assert table.loc["aegis", ["tp", "fp", "fn", "fp_in_templates"]].tolist() == [1, 2, 1, 1]
    assert table.loc["aegis", "clean_files_with_alarm"] == 1
    assert table.loc["aegis-high-severity", ["tp", "fp", "fn", "fp_in_templates"]].tolist() == [1, 0, 1, 0]


def test_trufflehog_runs_without_network_verification(commands: list[list[str]], tmp_path: Path) -> None:
    bench.run_trufflehog(tmp_path, tmp_path)
    assert "--no-verification" in commands[0]
    assert "--no-update" in commands[0]


def test_the_committed_answer_key_holds_no_credential() -> None:
    key = bench.RESULTS / "truth.json"
    if not key.exists():
        pytest.skip("the comparison has not been run yet")
    for row in json.loads(key.read_text(encoding="utf-8")):
        assert set(row) == {"file", "line", "family", "format", "mode"}
