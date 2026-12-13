"""Filesystem locations used by the pipeline."""

from __future__ import annotations

import os
from pathlib import Path

ML_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = ML_ROOT.parent
RESULTS_DIR = REPO_ROOT / "docs" / "results" / "stage2"


def data_dir() -> Path:
    """Large, regenerable data (clones, datasets). Never inside the repository."""
    d = Path(os.environ.get("AEGIS_DATA_DIR") or Path.home() / ".cache" / "aegis-ml")
    d.mkdir(parents=True, exist_ok=True)
    return d
