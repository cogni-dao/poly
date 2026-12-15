# Database component tests

For `algorithm-net-pnl-read.int.test.ts` only, imports from `features/capability-plane` the SQL builder in `features/wallet-analysis/server/algorithm-net-pnl-read`, the P&L calculator, and the two node-ai bootstrap reader modules are permitted to exercise the real account capability, APP-role RLS and calculator authorization against PostgreSQL. This exception is limited to that integration seam; the parent component-test boundaries otherwise apply.
