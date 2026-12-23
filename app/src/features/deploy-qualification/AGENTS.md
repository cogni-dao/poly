# deploy-qualification · AGENTS.md

## Purpose

Bounded release proof for Poly's declared private paper companion. The service owns useful-work policy; bootstrap composes its dependencies and the route only validates and maps HTTP.

## Public Surface

- `verifyQualificationChallenge`: wire v1 HKDF/jose verification against runtime node, environment and full source SHA.
- `observePaperCompanion`: wire and before/after identity policy through the injected native HTTP transport; no native fetch or adapter construction.
- `createQualificationIntentSelector`: useful-work market policy through injected discovery.
- `classifyQualificationFailure`, `classifyDbConnectFailure`, `classifyReachFailure`, `classifyReachResponse`: fixed snake_case codes that name the failing dependency (database, paper companion, venue discovery, env, secret, infra) and its class (unreachable, timeout, http_429/4xx/5xx) for the operator timeline; a connect failure is named at its call, never from errno alone. A timeout at an unnamed call is `qualification_dependency_timeout`; a caller abort is `qualification_request_aborted`.
- `qualifyRelease`: fixed-fixture reservation, authorized placement, cancellation, persisted receipt and current-helper readback.
- `qualificationFixtures`: public IDs created through normal per-environment agent registration. Keys never belong here.
- `assertQualificationFixture`: registered machine owner, consent principal, paper-only connection and real wallet-grant checks under owner RLS.

## Invariants

- Only a confirmed committed ledger-PK insertion winner may place once. Errors, conflicts, pending operations and caller restarts are readback-only.
- Qualification and readback use the normal authorized paper executor. The service never POSTs directly to the helper.
- Known open/partial/pending receipts get bounded normal cancellation immediately before receipt persistence. A blocked save cannot consume that opportunity; the original save error wins even if cancellation also fails. Unknown outcomes never qualify or permit another dispatch.
- The purpose-specific capability is verified before reading the strict mode body (256 bytes / 1 second). The exported POST starts one 19-second deadline before its lightweight logging/span prelude; it authenticates before loading qualification/container dependencies. Authentication, body, initialization, action and required disposal share that original deadline. Timeout returns failure even if cleanup never settles; native close retains its singleflight slot until completion. Check the request signal and absolute deadline after disposal and immediately before success publication.
- Every actual discovery, companion and executor HTTP dispatch checks both native abort and the optional absolute action deadline, even before timer callbacks run. Fixture, authorization and ledger transactions share the remaining deadline on one action-owned app-role connection; only that connection is closed on abort. At most one qualification connection per process; shared pools are never closed.
- The bounded paper executor forwards the absolute action deadline to the existing helper placement endpoint. Native account/registry lock waits, discovery and SQLite mutation/commit enforce expiry; aborting fetch alone is insufficient. Ordinary callers omit the optional deadline and retain their defaults.
- Every proof binds the exact signed release, digest set, attempt, allocation and current helper boot. Changed subjects fail closed.
- Signed readiness and boot maps cover the exact selected companion set. Poly accepts only paper-trader on private port 9100 in candidate-a/preview; production requires empty maps. No legacy missing claims are accepted.
- Observe the signed safe relative readiness path through the configured PAPER_SIDECAR_URL before/after useful work and on readback. Bracket readiness with build/boot reads; all HTTP shares the action signal, refuses redirects and uses one bounded native observation budget. Saved reservations also bind the readiness declaration.
- A missing fixture, real grant, terminal receipt, fresh boot or market is a named failure. No user fixture, live venue, SQL repair or fabricated fill is allowed.
- Helper state is volatile. A restarted helper cannot recover success by placing again.
- Production explicitly returns not_declared; only candidate-a and preview select this companion.
