# Database component tests

For `algorithm-net-pnl-read.int.test.ts` and `maker-quant-telemetry.int.test.ts` only, imports from `features/capability-plane`, the SQL builders in `features/wallet-analysis/server/{algorithm-net-pnl-read,maker-ledger-snapshot-read}`, the P&L calculator, `createMakerQuantTelemetryStore`, the maker control and runtime stores with their writer fence, and the node-ai bootstrap reader modules are permitted to exercise the real account capability, APP-role RLS and calculator authorization against PostgreSQL. This exception is limited to those integration seams; the parent component-test boundaries otherwise apply.

For `market-maker-ledger.int.test.ts` only, imports from the order reconciler bootstrap job, market-maker risk runtime, and trading ledger and recovery modules are permitted to exercise real-PostgreSQL recovery, reservation, and risk integration, including the reconciler binding. This exception covers only those seams.

For `maker-quant-telemetry.int.test.ts` only, the maker-risk-exposure account-read handler is permitted to exercise its authorized, condition-scoped PostgreSQL risk read and limits.
