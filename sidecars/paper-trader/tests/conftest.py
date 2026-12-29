# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

# Adds the sidecar root (parent of `tests/`) to sys.path so `import server`
# resolves both locally (pytest tests/) and inside the Docker test stage
# (pytest /app/tests with /app/server.py).

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

INITIAL_RUNTIME_ENV = {
    key: os.environ.get(key)
    for key in (
        "PAPER_QUEUE_POSITION",
        "PAPER_PLACE_LATENCY_MS",
        "PAPER_CANCEL_LATENCY_MS",
        "PAPER_MAKER_REBATE_ENABLED",
    )
}


@pytest.fixture(autouse=True)
def _isolate_paper_calibration_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep legacy zero-latency suites isolated from Dockerfile runtime ENV defaults."""
    monkeypatch.setenv("PAPER_PLACE_LATENCY_MS", "0")
    monkeypatch.setenv("PAPER_CANCEL_LATENCY_MS", "0")
    monkeypatch.setenv("PAPER_MAKER_REBATE_ENABLED", "false")
