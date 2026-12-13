"""The benchmark must never let a tool check candidate secrets online."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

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


def test_trufflehog_runs_without_network_verification(commands: list[list[str]], tmp_path: Path) -> None:
    bench.run_trufflehog(tmp_path, tmp_path)
    assert "--no-verification" in commands[0]
    assert "--no-update" in commands[0]
