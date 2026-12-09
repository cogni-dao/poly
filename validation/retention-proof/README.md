# POL93 retention harness v1 — AUTHORING ONLY, NOT EXECUTED

Target: cogni-dao/poly PR418 `832b9a32916f802f8ca23e41ae1617b83eba0a13`.
Method: bug5103 revision22, independent approval revision23. Existing release hold wia611582ba remains.
Separate review artifact; production files and flock-leader PR418 are untouched.

Layout in a prepared target checkout/image: copy this directory to `app/retention-proof`.
Use the exact target pnpm-lock.yaml (SHA256 in source-manifest.json), pnpm9.12.2 and
Node24 as the source repository specifies. Dependencies must already be present before
isolation. No package installation, migrations, testcontainers setup, .env loading,
repository setup hook or workflow change is performed by this harness.

## Review before execution

POL95 must independently approve this immutable harness commit before anyone builds or
runs its test code. Method approval is not harness approval. This artifact supplies no
CI workflow modification or permission to expand the existing lane. The manager may
have an authorized runner owner prepare an image offline from target frozen dependencies,
record image digest and exact source/harness commits, then run the declared invocation.
Image tags alone are insufficient: require both image references to match
`@sha256:[0-9a-f]{64}` before launch. Actual runner/Postgres digests and a CI run URL are
not available at authoring time; they are REQUIRED execution packet fields, not claimed results.

Existing CI discovery at target: `.github/workflows/ci.yaml` unit/component lanes delegate
to node-template node-ci@904e63d569ebb864f16dffd4b57fd6c406d55e00. App unit config discovers
`tests/unit`, component config discovers `tests/component/**/*.int.test.ts`, loads .env.test,
starts testcontainers and migrates with DML roles. Neither discovers this separate artifact.
Do not claim a standard green job ran it. Do not copy it into auto-discovery before review.
Custom config explicitly includes branches.test.ts and sql.test.ts and bypasses shared setup.
If adding CI integration needs expanded workflow/package authority, stop and report it.

After review and runner authorization, invocation is Docker Compose with the supplied file,
using a UNIQUE project name and two digest-pinned images. The runner image must include
exact source plus this artifact and preinstalled frozen dependencies at `/work`.
Use `docker compose -p pol93-proof-<unique> -f compose.yaml up --abort-on-container-exit
--exit-code-from proof-runner`; collect stdout/stderr and terminal status; then
`docker compose -p pol93-proof-<unique> -f compose.yaml down --volumes`.
No external network, published ports, host mounts, Docker socket or live credential injection.
Inspect network attachment before execution: only the declared internal network is permitted.
The runner filesystem is read-only; /tmp is ephemeral. If Vitest requires another write path,
stop and review the exact path rather than widening mounts. No source/config changes to fix a run silently.

## Evidence and limits

branches.test.ts calls actual exported tick with persistent walk, injected virtual clock/store,
real defaults and capture logger; it does not set deadlineMs or reimplement the walker.
Each scenario prints calls, timestamps, walk before/after and feature events as raw JSON.
Virtual 10s windows prove deadline selection, not real statement latency. Delete methods trip.
SQL test calls actual createLineageRetentionStore over real disposable Postgres; setup role
closes before SELECT-only proof_read begins. DSNs/roles/database are hardcoded synthetic
identities; caller DSNs are not accepted. Execution has no DDL/DML grants and default read-only.
Mutation SQL and prune calls trip. Fixtures use six minimal synthetic tables required by
selected predicates. This is NOT full application-schema/RLS/FK or production-scale proof.
Independent fixture categories and raw pg_column_size oracle judge grouped counts/bytes,
references, status/newest guards, age and sample expiry, one-vs1000 windows and pair scope.
Fixture hash before/after must match. Pool max1 plus transaction instrumentation reports
concurrency and statement timings; calls include actual SET LOCAL statement_timeout5000.
TOAST block-counter proof is explicitly UNPROVEN in this artifact. Native leader safety,
executed-fill join safety and final production complete=true report remain separate owner evidence.
If source violates the approved sample contract, retain the failing results and return to owner;
do not adjust oracle to source or change production source. A seam pass never lifts the hold.

Required packet: reviewed harness commit/archive SHA256, target source SHA and checked file
hashes; actual runner/Postgres image digests; lockfile hash; CI configuration and exact command,
run URL and terminal exit; network/env/role isolation evidence; complete raw scenario JSON
and errors; fixture hash, expected/observed SQL summaries/IDs/bytes; statement/connection data;
explicit unproven items. Retain failed receipts. POL95 judges results independently.

Followed: poly-architect§7, poly-storage-retention (cfa90e81), poly-job-runtime,
poly-runtime-budgets and validate-candidate§3/4/6, approved method/review at hub revisions22/23.

## v2 review corrections (not executed)

H1: setup changes proof_setup to NOLOGIN, terminates other setup sessions and closes its own
session before reader execution. A fresh setup reconnect must fail with SQLSTATE28000;
reader SELECT, zero surviving setup sessions, no role memberships and all-six-table DML
rights/role flags are recorded. No bootstrap login remains available to execution.
The disposable database service may use local trust, but trust cannot override NOLOGIN.
The runner receives no Docker socket or alternate DB service. Failure to revoke or refuse
reconnect stops the harness before the store is invoked.

H2: contract-fixtures.ts independently enumerates targetA/targetB same-hour samples,
decision-over-run and lowest-decision target precedence, shared sampled-snapshot oldest/later
runs, null-snapshot expiry, both sides and exact48h/90d ages and adjacent UTC hours. The
SELECT-only hypothetical-removal relation shadows runs without modifying stored data.
Actual small/large-window sample counts/bytes and actual expired-run IDs are compared to
these expectations with soft assertions, so all raw discrepancies survive one run.
Expected sample IDs/keys are explicit; actual store API exposes aggregate sample counts/bytes,
not selected sample IDs/keys. Exact production key selection remains explicitly UNPROVEN
when aggregates disagree; the harness must not fabricate an observed selected-ID list.

Static source discrepancy identified while adding H2 (NOT an execution finding): pinned
retention.ts dryRunSnapshotsStatement ranks by algorithm_id,input_contract_version,hour,
without target; runIsExpired has no replay-sample oldest-run exemption; sample age uses >=
90d boundary. These appear inconsistent with the cfa90e81 contract. Keep contract oracle
unchanged and return any failing raw receipt to design/code owner. This harness does not
repair PR418 or claim this source is contract-conformant. Independent reviewer must judge
whether expanded cases and disclosed selected-ID observation limitation meet the method;
no complete scenario5 conformance or PASS is claimed.

N1/N2: statement traces include backend/session metadata and effective statement_timeout;
reader role/DML/membership/session assertions are expanded. Hourly reset now returns a
new cutoff, asserts its use in the next boundary and checks a complete dry-run event.

## v3 oracle correction (not executed)

Replay membership and reporting now have separate explicit ID oracles. The eight replay
members define oldest-run retention. Two members (shared-sample and decision-wins-run-key)
are independently retained by kept runs, so reported sample totals include only the other
six members. Three explicit eligible IDs remain after kept-reference/sample exclusions;
two IDs are young. Disjoint/exhaustive classification, grouped before-sample and final
eligible rows/stored bytes, kept-run rows, total rows/bytes and six reported-sample bytes
are asserted at both window sizes and after SELECT-only hypothetical removal. No expected
value comes from observed production output. The prior v2 conflation is corrected; source
mismatches and exact observed selected-ID/key limitations remain unchanged. This remains
a limited diagnostic harness requiring independent approval before execution, never a
complete scenario5 or release PASS substitute.
