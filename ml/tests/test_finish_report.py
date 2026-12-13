import json

import pytest

from aegis_ml.finish_report import LINE, SHIPPING, alarms, logged_result
from aegis_ml.paths import RESULTS_DIR


def test_alarm_counts_are_recovered_exactly_or_refused() -> None:
    assert alarms("6.79", 7073)["files_with_fp"] == 48
    with pytest.raises(ValueError, match="whole number"):
        alarms("6.85", 7073)


def test_committed_metrics_equal_the_log_of_the_final_run() -> None:
    log = (RESULTS_DIR / "final-run.log").read_text(encoding="utf-8")
    metrics = json.loads((RESULTS_DIR / "metrics.json").read_text(encoding="utf-8"))
    assert SHIPPING.findall(log) == [metrics["selection"]["shipped"]]
    lines = [m for m in map(LINE.match, log.splitlines()) if m and m["stage"] == "test"]
    assert len(lines) == 6
    files = metrics["dataset"]["negative_files_by_split"]["test"]
    for line in lines:
        stored = dict(metrics["in_distribution"][line["key"]])
        stored.pop("curve", None)
        assert stored == logged_result(line, files)
