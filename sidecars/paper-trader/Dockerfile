# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

# poly-paper-sidecar — hosted paper venue. One NautilusTrader BacktestEngine per
# paper account matches orders against one shared live Polymarket market feed
# (public market WS, placeholder credentials, never real orders). The TS
# PaperAdapter speaks to it over the workload's private allocation binding.
#
# nautilus_trader (LGPL-3.0) is a pinned pip dependency, not vendored. Poly
# writes no fill, queue or fee logic; see AGENTS.md.

FROM python:3.12-slim AS runtime

WORKDIR /app

ARG BUILD_SHA=unknown
ENV BUILD_SHA=${BUILD_SHA}

# One resolution pass so the solver picks a starlette that satisfies fastapi's
# pin alongside nautilus_trader's polymarket extra (and s3fs, for the market-tape
# recorder's object store, task.1791071223). Do not split.
RUN pip install --no-cache-dir \
  "nautilus_trader[polymarket]==1.231.0" \
  "fastapi>=0.115,<0.116" \
  "uvicorn[standard]>=0.32,<0.33" \
  "pydantic>=2.9,<3" \
  "httpx>=0.27,<1" \
  "s3fs>=2024.6,<2027" \
  "cryptography>=42,<52" \
  "websockets>=13,<18"

COPY server.py paper_engine.py live_feed.py instrument_loader.py recorder.py slate.py external_signals.py kalshi_orderbook.py export_tape.py catalog_feed.py replay_tape.py /app/

ENV PAPER_QUEUE_POSITION=true
ENV PAPER_PLACE_LATENCY_MS=170
ENV PAPER_CANCEL_LATENCY_MS=40
ENV PAPER_MAKER_REBATE_ENABLED=false
ENV PINO_LOG_LEVEL=info
# Cap glibc per-thread malloc arenas inside the 768 MiB container (bug.5331):
# default 8 * host_cores retains freed pages across worker/executor/IO threads.
ENV MALLOC_ARENA_MAX=2

EXPOSE 9100

# Exactly one worker: every engine, the feed and every HTTP handler share one
# event-loop thread, and bootId identifies that one process.
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "9100"]

# ---- test stage: the hosted engine and HTTP contract run on a recorded real
# public market-WS tape (tests/fixtures). No network. The published base target
# copies proof from this stage, so the suite is a build dependency even when
# CI selects --target=base.
FROM runtime AS test

RUN pip install --no-cache-dir "pytest>=8"

COPY tests /app/tests

RUN pytest -q -p no:cacheprovider /app/tests \
  && printf 'paper-smoke-passed\n' > /tmp/paper-smoke-proof

# Only the constant proof crosses from test. Runtime keeps its existing
# environment, dependencies and command without pytest or test-only files.
FROM runtime AS base
COPY --from=test /tmp/paper-smoke-proof /app/paper-smoke-proof
