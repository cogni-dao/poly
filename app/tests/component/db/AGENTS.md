# Database component tests

For `algorithm-net-pnl-read.int.test.ts` and `maker-quant-telemetry.int.test.ts` only, imports from `features/capability-plane`, the SQL builders in `features/wallet-analysis/server/{algorithm-net-pnl-read,maker-ledger-snapshot-read}`, the P&L calculator, `createMakerQuantTelemetryStore`, and the node-ai bootstrap reader modules are permitted to exercise the real account capability, APP-role RLS and calculator authorization against PostgreSQL. This exception is limited to those integration seams; the parent component-test boundaries otherwise apply.

`paper-experiment-execution.int.test.ts` may import the paper experiment feature, algorithm command writer, and executor bootstrap to prove the actual tenant reservation/dispatch boundary against isolated PostgreSQL with recording HTTP. No live venue, signer or external network may be used.

`own-trades.int.test.ts` may import `createOrderLedger` and the `features/capability-plane` own-trades read to prove the per-fill write (all-or-none, retry) and the delegated `poly.account.own-trades.v1` read against PostgreSQL under APP-role RLS (task.1791071157).

`maker-order-lifecycle.int.test.ts` may import the `features/capability-plane` read and the SQL builder in `features/wallet-analysis/server/maker-order-lifecycle-read` to prove the delegated `poly.account.maker-order-lifecycle.v1` read and its plan against PostgreSQL under APP-role RLS (task.1791071199).

`twin-replay-orders.int.test.ts` may import `adapters/server/db/twin-replay-orders` and `bootstrap/capabilities/{twin-fidelity-calculator,twin-fidelity-readers}` to prove `poly_twin_replay_orders` RLS, upsert guards, retention, index plans, live-state counting, and `poly.twin-fidelity@1` end-to-end against PostgreSQL (task.1791071199).

`backtest-runs.int.test.ts` may import `adapters/server/db/backtest-runs`, `bootstrap/jobs/backtest-reconciler.job`, and `bootstrap/capabilities/{backtest-health-calculator,backtest-health-reader}` to prove `poly_backtest_runs` RLS, terminal-state/engine/`completed_at` upsert guards, reconciler `not_found -> process_lost`, 90d retention, and `poly.backtest-health@1` end-to-end against PostgreSQL (task.1791071317).

`research-runs.int.test.ts` may import `adapters/server/db/research-runs` and `bootstrap/jobs/backtest-reconciler.job` to prove `poly_research_runs` RLS, upsert `COALESCE`/terminal/`result_truncated`/overflow-note guards, `markResearchRunStopped`, NUL/surrogate safety, SQL `262144` formatting cap fallback, all 6 CHECK constraints, SQL `#>` projections (including string leaves and `null` leaf vs missing), filtered list queries, reconciler backfill/retry/`not_found -> process_lost`, and 90d `ctid` retention against PostgreSQL (task.1791071447).
