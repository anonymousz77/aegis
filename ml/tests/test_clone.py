"""The license check must give the same answer on every file system."""

from pathlib import Path

import pytest

from aegis_ml.mine.clone import checked_out, license_file_present, run


@pytest.mark.parametrize("name", ["LICENSE", "license", "License.txt", "Licence"])
def test_finds_the_license_however_it_is_written(tmp_path: Path, name: str) -> None:
    (tmp_path / name).write_text("MIT", encoding="utf-8")
    assert license_file_present(tmp_path) == name


def test_an_unfinished_clone_has_no_commit(tmp_path: Path) -> None:
    run(["git", "init", "-q"], cwd=tmp_path)
    assert checked_out(tmp_path) is None


def test_prefers_the_plain_license_over_the_variants(tmp_path: Path) -> None:
    for name in ("COPYING", "LICENSE-APACHE", "license.md", "readme.md"):
        (tmp_path / name).write_text("x", encoding="utf-8")
    assert license_file_present(tmp_path) == "license.md"


def test_reports_nothing_without_a_license(tmp_path: Path) -> None:
    (tmp_path / "README.md").write_text("x", encoding="utf-8")
    assert license_file_present(tmp_path) is None
