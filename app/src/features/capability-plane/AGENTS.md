# capability-plane · AGENTS.md

> Scope: this directory only.

## Purpose

The one read path for account/trading data. A capability is defined ONCE as a
pure descriptor in `@cogni/poly-node-contracts`; this directory binds it to a
runtime handler and executes it. Every actor — owner session, approved external
agent, internal agent — is a client of the same executor and differs only by
the principal it carries.

## Public Surface

- `executeAccountRead(args)` — the executor. Validates input, opens an app-role
  tenant transaction, applies read-only isolation, authorizes, consults any
  cache, runs the handler, validates output, emits exactly one terminal event.
- `AccountReadHandler<I, O>` — `(tx, input, accountId) => Promise<O | null>`.
  Receives validated input, the already-authorized app-role transaction, and the
  account id `authorize()` allowed. **ACCOUNT_IS_EXPLICIT: filter every query by
  that `accountId`.** RLS is a backstop, not a tenant selector — a delegated
  principal sees both the account it owns and every account it holds a grant on,
  so an unfiltered handler merges two accounts into one response. This is
  decisive for `accountFrom: "principal"` operations (no account id on the wire)
  and for `poly_trader_*`, which has no RLS at all. Returning `null` means "no
  such saved fact" and is rendered as a non-disclosing not-found, never zeroes.
- **SUBJECT_IS_NOT_CALLER** — for `accountFrom: "principal"`, the subject is the
  single account the principal can *reach* for the scope (granted ∪ owned), not
  the account it owns. Every agent from `/agent/register` owns one, so resolving
  by ownership hands a delegate its own empty tenant and authorizes it as
  `owner`. Reachable by several → `invalid_input` asking the caller to name one;
  never a guess. An explicit `billing_account_id` on the wire always wins, which
  is why agent-facing transports declare `accountFrom: "input"`.
- `AccountReadOutcome<O>`, `AccountReadStatus`, `ACCOUNT_READ_HTTP_STATUS`,
  `ACCOUNT_READ_ERROR_CODES` — the outcome union and its renderings.
- `ACCOUNT_READ_TERMINAL_EVENTS` + the per-capability handlers and `extra`
  builders in `handlers.ts`.
- `marketDeltasAccountReadHandler` (`market-deltas-handler.ts`) —
  `poly.account.market-deltas.v1` (story.5031): saved market-delta rows,
  keyset-paged by `abs_gap` or `finished_at`, with SQL aggregates (histogram,
  median, both within-threshold shares, follow rate, fee share) and run
  freshness. The dashboard Closed view and the KPI `poly.market-delta@2`
  (as `node-ai`) are its clients; it calls no data API.
- `algorithmNetPnlAccountReadHandler` (`algorithm-net-pnl-handler.ts`) —
  `poly.account.algorithm-net-pnl.v1` (task.1791071044): realized net P&L after
  fees of one algorithm in one account over a window, from the order ledger and
  saved payouts, in one SQL aggregate. The KPI `poly.algorithm-net-pnl@1` (as
  `node-ai`) is its client; it calls no data API.
- `accountReadDiscoveryActions`, `accountReadDiscoveryEndpoints` — pure
  projection of the catalog into `.well-known/agent.json`.

REST transport lives in `@app/_lib/capability-plane/account-read-route`; route
modules only name a descriptor, its binding, and `resolveDb: resolveAppDb`.

### Account writes (story.5037)

- `executeAccountWrite(args)` — the write executor: input parse → tenant
  transaction → `authorizeAccountWrite()` (write scope, plus `account:read` for a
  delegate) → access-decision event → handler → output parse inside the
  transaction → ONE terminal event. A handler refusal
  (`invalid_input` 400, `conflict` 409, `not_found` 404) rolls back. Every
  denial is the same 404 as an absent account.
- `POLY_ACCOUNT_WRITE_OPERATIONS` (in `@cogni/poly-node-contracts`) is the write
  catalog; `ACCOUNT_WRITE_TERMINAL_EVENTS` (`write-handlers.ts`) and the write
  `DISCOVERY_NAMES` (`discovery.ts`) are keyed by its id union.
- `copySetupApplyHandler(binding)` — the ONE handler of
  `poly.account.copy-setup-apply.v1`. `POST /api/v1/poly/account/copy-setup` and
  the owner's `POST /copy-trade/targets`, `PATCH`/`DELETE /copy-trade/targets/:id`
  all call it. `poly.account:write` means "change the account's settings the
  same as the owner can": a delegate runs the owner's code path (same fields,
  sizing kinds, amounts and rows; revision and idempotency 409s apply to both)
  and its change also writes one `poly_copy_setup_audit` row, a record of who
  changed what, not a gate. There is no agent-only ceiling, lease, own-rows
  rule, target cap or environment allowlist; money stays bounded by the wallet
  grant caps `authorizeIntent` enforces on every order.
- REST transport: `@app/_lib/capability-plane/account-write-route`.

To add a write: add a descriptor to `poly.account-write.v1.contract.ts`, its
event to `ACCOUNT_WRITE_TERMINAL_EVENTS`, its names to `WRITE_DISCOVERY_NAMES`,
its route id to a `routeOnlyCapabilities` entry in `app/src/node-extensions.ts`,
and delegated write policies (both scopes, checking only the grant) for every
table it writes.

## Prioritizer guidance

`prioritizer-guidance.ts` owns fixed-target configuration validation, request
admission, response acceptance and acting-principal authorization. Bootstrap
constructs the signer and transport and injects them; no enrollment or remote
writes are enabled.

## Invariants

- DISPATCH_ORDER_IS_THE_CONTRACT — input parse → tenant transaction →
  `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` → `authorize()` +
  access-decision event → cache → handler → output parse → ONE terminal event.
  The isolation statement must stay the first statement after the tenant
  `SET LOCAL`; Postgres rejects it once a query has run.
- AUTHORIZE_BEFORE_CACHE — cache hooks take an `AccountReadAccess` argument, so
  they are unreachable before an allow. Access decisions are never cached.
- NO_PRIVILEGED_TRANSPORT — the transport injects `resolveAppDb()`. Never
  `resolveServiceDb` / `resolveServiceReadDb`; RLS is the backstop.
- EXACTLY_ONE_TERMINAL_EVENT — the executor is the sole emitter, including on
  the parse and error paths. Transports pass counts through `extra`.
- FAIL_CLOSED_NON_DISCLOSING — every denial renders the identical 404 and the
  terminal event carries no access kind and no account id. The separate
  `access_decision` audit event does name the principal/account/grant, because
  proving a denial in Loki requires naming its subject and object.
- NO_FABRICATED_VALUES — a null handler result is `not_found`, never zeroes.
- NO_HANDLER_REGISTRY_IN_PACKAGES — descriptors are pure; binding lives here.
- Features must not import `@/bootstrap`: the `Database` handle is injected.

## Adding a capability

1. Add a descriptor to `poly.capability-plane.v1.contract.ts` by composing the
   existing operation (never edit a frozen contract file).
2. Add its terminal event to `ACCOUNT_READ_TERMINAL_EVENTS` (keyed by the id
   union, so this is a compile error until you do) and its handler to
   `handlers.ts`.
3. Add its public names to `DISCOVERY_NAMES` in `discovery.ts`.
4. Bind a route with `accountReadGetHandler`, passing `resolveDb: resolveAppDb`.
   Add no query and no auth there.
5. Add delegated SELECT RLS policies for any newly read private table.
