# Database component tests

For `algorithm-net-pnl-read.int.test.ts` and `maker-quant-telemetry.int.test.ts` only, imports from `features/capability-plane`, the SQL builders in `features/wallet-analysis/server/{algorithm-net-pnl-read,maker-ledger-snapshot-read}`, the P&L calculator, `createMakerQuantTelemetryStore`, and the node-ai bootstrap reader modules are permitted to exercise the real account capability, APP-role RLS and calculator authorization against PostgreSQL. This exception is limited to those integration seams; the parent component-test boundaries otherwise apply.

`paper-experiment-execution.int.test.ts` may import the paper experiment feature, algorithm command writer, and executor bootstrap to prove the actual tenant reservation/dispatch boundary against isolated PostgreSQL with recording HTTP. No live venue, signer or external network may be used.

`own-trades.int.test.ts` may import `createOrderLedger` and the `features/capability-plane` own-trades read to prove the per-fill write (all-or-none, retry) and the delegated `poly.account.own-trades.v1` read against PostgreSQL under APP-role RLS (task.1791071157).
