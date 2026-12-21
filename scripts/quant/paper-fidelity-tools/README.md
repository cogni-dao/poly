# Paper fidelity tools (scratch, not reviewed)

Preserved from the port-moresby workspace on 2026-12-20 before deletion. Not wired into CI.

- `t1147_replay.py`: replays hosted paper-sidecar orders from operator Loki logs on recorded capture-game tapes in a fresh NautilusTrader BacktestEngine and scores five spike.5019 cells. Run with nautilus_trader[polymarket]==1.231.0: `T1147_ENV=preview|candidate-a python t1147_replay.py --start <rfc3339> --end <rfc3339> --tapes '<glob>'`. Needs COGNI_OPERATOR_API_KEY in .env.cogni.
- `t1147_diag2.py`: per-order replay diagnostic (WANT=<order ids>).
- `b5182_validate.py`: bug.5182 placement-gate log validator: `python3 -I b5182_validate.py <env> <start> [end]`.
- `arm.mjs`: preview arm host (provision/configure/enable/disable/read). Owner keys live in ~/dev/poly/.env.cogni as COGNI_PREVIEW_ARM_KEY_<ALIAS>; arm.mjs reads `<dir>/<alias>/credential`, so write the key there (mode 0600) before use.
- `arm-configs/`: R policy and T0/T5 band configs (20-slot variants used), and the candidate c424 original config.
