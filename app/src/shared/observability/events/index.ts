// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/observability/events`
 * Purpose: App-local event registry for structured logging.
 * Scope: Extends shared node event names with Poly app events that are not
 *   exported from `@cogni/node-shared`.
 * Invariants: New app log event names are registered here; callsites do not
 *   inline event strings.
 * Side-effects: none
 * @public
 */

import {
	type EventBase,
	EVENT_NAMES as SHARED_EVENT_NAMES,
} from "@cogni/node-shared/observability/events";

export const EVENT_NAMES = {
	...SHARED_EVENT_NAMES,
	POLY_ORDER_TOKEN_SCOPE: "poly.order.token_scope",
	DB_POOL_CONFIGURED: "adapter.db_pool.configured",
	// bug.5261: once a minute, cumulative log lines and bytes this process wrote to stdout (compare with what Loki holds).
	APP_LOG_LINE_COUNT: "app.log_line_count",
	// bug.5226: once a minute, where a pool's connections went (units, held and queued ms, top tables; no SQL text).
	DB_POOL_UTILIZATION: "adapter.db_pool.utilization",
	// bug.5227: a one-connection pool had a pending unit and no progress for 300 s; names the unit (no SQL text). Preview then exits 70.
	DB_POOL_FROZEN: "adapter.db_pool.frozen",
	// task.1791071193: the deep readiness probe saw a one-connection pool with a unit pending over 3 s; once per episode, postgres still reads ok.
	DB_POOL_SATURATED: "adapter.db_pool.saturated",
	// bug.5200: the service-read watchdog found a stalled generation (its pg_stat_activity rows), then recycled it.
	DB_SERVICE_READ_STALLED: "adapter.db_service_read.stalled",
	DB_SERVICE_READ_RECYCLED: "adapter.db_service_read.recycled",
	// bug.5200: a retired generation's terminate missed its budget and was retried.
	DB_SERVICE_READ_TERMINATE_RETRIED:
		"adapter.db_service_read.terminate_retried",
	// task.1791071082: the leader keeps its one app connection open while a quote session runs (start, stop, ping failure).
	DB_POOL_KEEP_WARM: "adapter.db_pool.keep_warm",
	// Node AI sandbox (story.0090): the push-token env provider warning and the cleanup tick.
	ADAPTER_SANDBOX_PUSH_TOKEN: "adapter.sandbox.push_token",
	ADAPTER_SANDBOX_TICK: "adapter.sandbox.tick",
	// Hosted sandbox backtest (task.1791071242, task.1791071317): run lifecycle without secrets or raw request payloads.
	POLY_BACKTEST_STARTED: "poly.backtest.started",
	POLY_BACKTEST_FAILED: "poly.backtest.failed",
	POLY_BACKTEST_PERSIST_FAILED: "poly.backtest.persist_failed",
	// Hosted sandbox zero-CI research runner (task.1791071425): run lifecycle without script bodies or secrets.
	POLY_RESEARCH_STARTED: "poly.research.started",
	POLY_RESEARCH_FAILED: "poly.research.failed",
	POLY_RESEARCH_STOPPED: "poly.research.stopped",
	POLY_RESEARCH_RESULT_READ: "poly.research.result_read",
	POLY_RESEARCH_PERSIST_FAILED: "poly.research.persist_failed",
	// Agent self-probe (`/api/v1/agent/me`) and MCP endpoint (`/api/v1/mcp`, task.1791071320).
	// MCP event strings repeat `@cogni-dao/node-mcp`'s `NODE_MCP_EVENTS` (checked by server unit test) to keep `@modelcontextprotocol/server` out of shared observability.
	AGENT_ME_COMPLETE: "agent.me.complete",
	MCP_REQUEST: "mcp.request",
	MCP_TOOL_CALL: "mcp.tool_call",
	KNOWLEDGE_SEARCH: "knowledge.search",
	// Admin AI access (story.0090): one terminal event per permission operation, and the admin session's audit.
	ADMIN_ACTION: "admin.action",
	// An admin check that denied a session (user id and via; no credential).
	ADMIN_DENIED: "admin.denied",
	AI_PERMISSION_COMPLETE: "ai_permission.complete",
	// Agent authority host (`@cogni/agent-grants/host`, AGENT_HOST_EVENTS): the names repeat the package's values (parity test).
	AGENT_TOOL_AUTHZ: "agent_tool.authz",
	// In-process provider (`@cogni-dao/langgraph-graphs/inproc`, INPROC_EVENTS): the names repeat the package's values (parity test).
	/** A run ended cleanly because a tool was denied or every write tool was withheld. */
	AGENT_RUN_DENIED: "agent_run.denied",
	/** A coding run stopped before its first model call (identity_mismatch, policy_denied, authz_unavailable, sandbox_unavailable). */
	AGENT_RUN_START_DENIED: "agent_run.start_denied",
	/** Poly's own: an autoresearch run kept calling tools past its fuse and was aborted (runId, toolCalls). */
	AGENT_RUN_TOOL_FUSE_TRIPPED: "agent_run.tool_fuse_tripped",
	/** The shell was withheld from a run that continues (unclaimed, not_audience). */
	AGENT_CODING_SHELL_WITHHELD: "agent_coding.shell_withheld",
	AGENT_ROLE_GRANTED: "agent_role.granted",
	AGENT_ROLE_REVOKED: "agent_role.revoked",
	AGENT_ROLE_REQUESTED: "agent_role.requested",
	AGENT_ROLE_DENIED: "agent_role.denied",
	AGENT_ROLES_UNAVAILABLE: "agent.roles.unavailable",
	// Revocable v2 agent credentials (task.1791071437): userId/credentialId/routeId only; never keys, prefixes, hashes, or SQL messages.
	AGENT_CREDENTIAL_UPGRADED: "agent.credential.upgraded",
	AGENT_CREDENTIAL_ROTATED: "agent.credential.rotated",
	AGENT_CREDENTIAL_CONFIRMED: "agent.credential.confirmed",
	AGENT_CREDENTIAL_REVOKED: "agent.credential.revoked",
	AGENT_CREDENTIAL_REFUSED: "agent.credential.refused",
	AGENT_CREDENTIAL_STORE_UNAVAILABLE: "agent.credential.store_unavailable",
	AGENT_CREDENTIAL_V1_SUPERSEDED_DENIED:
		"agent.credential.v1_superseded_denied",
	AGENT_CREDENTIAL_INVALID_DENIED: "agent.credential.invalid_denied",
	AGENT_CREDENTIAL_RATE_LIMITED: "agent.credential.rate_limited",
	// Payer bindings and org accounts (AGENT_HOST_EVENTS since agent-grants 0.14.0). Poly wires neither yet, so neither emits today.
	PAYER_BOUND: "payer.bound",
	PAYER_REVOKED: "payer.revoked",
	PAYER_SELECTED: "payer.selected",
	ORG_ENSURED: "org.ensured",
	ORG_ACT: "org.act",
	// Wallet-analysis slice failed and was swallowed into a response warning (bug.5064).
	POLY_WALLET_ANALYSIS_SLICE_FAILED: "poly.wallet_analysis.slice_failed",
	// Research read refused because Postgres had no connection to give (bug.5064): 503, not 500.
	POLY_RESEARCH_DB_CAPACITY_UNAVAILABLE:
		"poly.research.db_capacity_unavailable",
	// Market protocol resolver (task.1791071013, `@cogni/poly-market-provider` POLYMARKET_MARKET_PROTOCOL_EVENTS): the names repeat the package's values.
	// A fill-less placement resolved its market's protocol from CLOB `/clob-markets` field `v` (once per condition; cache hits do not log).
	POLY_MARKET_PROTOCOL_RESOLVED: "poly.market_protocol.resolved",
	// The CLOB protocol lookup failed or returned an unknown `v` (unavailable, never a defaulted protocol).
	POLY_MARKET_PROTOCOL_LOOKUP_FAILED: "poly.market_protocol.lookup_failed",
	// The market `v` and the trading token's id shape disagree; the placement fails closed.
	POLY_MARKET_PROTOCOL_MISMATCH: "poly.market_protocol.protocol_mismatch",
	// Reconciler skipped an account with no buildable executor (bug.5050): one per account per tick.
	POLY_MIRROR_RECONCILE_ACCOUNT_UNAVAILABLE:
		"poly.mirror.reconcile.account_unavailable",
	// Reconciler list read (task.1791071195): one line per tick with duration_ms and rows; the failure line names phase and sqlstate.
	POLY_MIRROR_RECONCILE_LIST_OPEN: "poly.mirror.reconcile.list_open",
	POLY_MIRROR_RECONCILE_LIST_OPEN_FAILED:
		"poly.mirror.reconcile.list_open_failed",
	// Reconciler canceled sweep (task.1791071195 stage 2): pages read, canceled rows returned, open rows, whether the sweep wrapped to the newest rows.
	POLY_MIRROR_RECONCILE_CANCELED_SWEEP: "poly.mirror.reconcile.canceled_sweep",
	// Hourly read-only report of the unresolved-orders read (task.1791071195): table facts, plan summary, predicate count, one code per step.
	POLY_FILLS_UNRESOLVED_REPORT: "poly.fills_unresolved.report",
	// Position-gap lineage retention (task.1791071028, poly-storage-retention). Pruned: delete-mode tick with rows/bytes per table.
	POLY_DB_RETENTION_PRUNED: "poly.db_retention.pruned",
	// Production dry run: exact rows and stored bytes a delete would remove, for the human delete decision.
	POLY_DB_RETENTION_DRY_RUN: "poly.db_retention.dry_run",
	// Tick probed nothing because a required CONCURRENTLY-built index is missing or invalid.
	POLY_DB_RETENTION_SKIPPED: "poly.db_retention.skipped",
	// The retention job failed to start at boot: unreferenced lineage is not expiring.
	POLY_DB_RETENTION_BOOT_FAILED: "poly.db_retention.boot_failed",
	// Decision-retention dry run (task.1791071201): the last 24 h of poly_copy_trade_decisions by algorithm and outcome with stored bytes, and the maker skipped rows a delete would remove. Deletes nothing.
	POLY_DB_RETENTION_DECISIONS_REPORT: "poly.db_retention.decisions_report",
	// A retention unit failed (statement timeout, connection loss); `code` is the Postgres error code. The next tick resumes.
	POLY_DB_RETENTION_FAILED: "poly.db_retention.failed",
	// Goal metrics (story.0021): refresh dispatch receipt and goals read.
	METRIC_REFRESH_COMPLETE: "metric.refresh_complete",
	GOALS_PROGRESS_READ: "goals.progress_read",
	// Work item expectations read (task.0112): one terminal event per request, no row content.
	WORK_EXPECTATIONS_READ: "work.expectations.read",
	// Row history reads (story.0023): one terminal event per read, counts only.
	WORK_ITEMS_HISTORY_READ: "work.items.history_read",
	// Bounded work reads (task.0056): one terminal event per /work/summaries or /work/board request.
	WORK_ITEMS_LIST_COMPLETE: "work.items.list_complete",
	// bug.0063: the package route core emits these; the names repeat WORK_ITEM_WRITE_EVENTS.
	WORK_ITEMS_CREATE_SUCCESS: "work.items.create_success",
	WORK_ITEMS_CREATE_REFUSED: "work.items.create_refused",
	WORK_ITEMS_PATCH_SUCCESS: "work.items.patch_success",
	WORK_ITEMS_PATCH_REFUSED: "work.items.patch_refused",
	// The single-item read (story.0085): one terminal event per GET from the package route core; ids, parts and codes only. The names repeat WORK_ITEM_READ_EVENTS.
	WORK_ITEMS_GET_SUCCESS: "work.items.get_success",
	WORK_ITEMS_GET_REFUSED: "work.items.get_refused",
	// Active work-item ranking policy inspection (`GET /api/v1/work/rank-policy`, task.1791071445): one terminal event per GET. The name repeats WORK_RANK_POLICY_EVENTS.getSuccess.
	WORK_RANK_POLICY_GET_SUCCESS: "work.rank_policy.get_success",
	// Work-item PR repo pin at boot (task.0122): unset or malformed leaves it unpinned; entries that are not owner/repo are ignored. Once at boot, never per request.
	ADAPTER_WORK_ITEMS_PR_REPO_UNPINNED: "adapter.work_items.pr_repo_unpinned",
	ADAPTER_WORK_ITEMS_PR_REPO_IGNORED: "adapter.work_items.pr_repo_ignored",
	// task.0028: one terminal event per artifacts call; the package's ArtifactLog names the event, codes and counts only.
	WORK_ITEMS_ARTIFACT_RECORDED: "work.items.artifact_recorded",
	WORK_ITEMS_ARTIFACT_REFUSED: "work.items.artifact_refused",
	WORK_ITEMS_ARTIFACTS_READ: "work.items.artifacts_read",
	WORK_ITEMS_MERGE_READINESS_READ: "work.items.merge_readiness_read",
	// Service assertions from trusted home nodes (no tokens logged).
	SERVICE_AUTH_VERIFIED: "service_auth.verified",
	SERVICE_AUTH_REJECTED: "service_auth.rejected",
	KNOWLEDGE_HISTORY_READ: "knowledge.history_read",
	KNOWLEDGE_CONTRIBUTION_DIFF_SUCCESS: "knowledge.contribution.diff_success",
	KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY: "knowledge.contributions.diff_parity",
	KNOWLEDGE_CONTRIBUTIONS_DIFF_PARITY_FAILED:
		"knowledge.contributions.diff_parity_failed",
	KNOWLEDGE_CONTRIBUTION_MERGE_CHECK: "knowledge.contribution.merge_check",
	KNOWLEDGE_CONTRIBUTION_STATUS_COMPLETE:
		"knowledge.contribution.status_complete",
	// task.1791071012: a written metric spec refused at authoring; metricId, reason and issue paths only, never stored values.
	KNOWLEDGE_CONTRIBUTIONS_METRIC_SPEC_REJECTED:
		"knowledge.contributions.metric_spec_rejected",
	// Auth perimeter (proxy): request rejected before reaching any route handler,
	// so the request-scoped logger never sees it — emitted directly from the proxy.
	AUTH_PERIMETER_DENIED: "auth.perimeter.denied",
	// /admin/payments money-plane snapshot: one terminal event per page read
	// (outcome success|error, durationMs, worst grade, per-plane grade enums).
	MONEY_PLANE_SNAPSHOT: "money_plane.snapshot",

	POLY_WALLET_ENABLE_TRADING_COMPLETE:
		"feature.poly_wallet_enable_trading.complete",
	POLY_TRADER_TARGET_POSITIONS_V2: "poly.trader.target_positions_v2",
	// Economic observation recovery: one attempt per observer tick, with the
	// per-condition refusal reasons (bug.5147, bug.5195).
	POLY_ECONOMIC_OBSERVATION_RECOVERY: "poly.economic_observation.recovery",
	ADAPTER_POLY_WALLET_RESOLVE_ERROR: "adapter.poly_wallet.resolve_error",

	// Poly redeem lifecycle bridge (task.5006)
	POLY_REDEEM_CATCHUP_COMPLETE: "feature.poly_redeem.catchup.complete",
	POLY_REDEEM_CATCHUP_FAILED: "feature.poly_redeem.catchup.failed",
	POLY_REDEEM_CATCHUP_TICK_SKIPPED: "poly.ctf.redeem.catchup_tick_skipped",
	POLY_REDEEM_DIFF_TICK_COMPLETE: "feature.poly_redeem.diff_tick.complete",
	POLY_REDEEM_DIFF_TICK_FAILED: "feature.poly_redeem.diff_tick.failed",
	POLY_REDEEM_DIFF_TICK_SKIPPED: "poly.ctf.redeem.diff_tick_skipped",
	POLY_REDEEM_LIFECYCLE_MIRRORED: "feature.poly_redeem.lifecycle_mirrored",
	POLY_REDEEM_LIFECYCLE_MIRROR_FAILED:
		"feature.poly_redeem.lifecycle_mirror_failed",

	// Market-outcome writer (bug.5098): the research tier timed out or failed; the tick continued on held tokens.
	POLY_MARKET_OUTCOME_RESEARCH_SELECT_FAILED:
		"poly.market-outcome.research_select_failed",

	POLY_AGENT_GRANT_ACCESS_DECISION: "feature.poly_agent_grant.access_decision",
	POLY_RESEARCH_COPY_TRADE_PNL_COMPLETE:
		"feature.poly_research.copy_trade_pnl.complete",
	POLY_RESEARCH_COPY_TRADE_INVESTIGATION_COMPLETE:
		"feature.poly_research.copy_trade_investigation.complete",
	POLY_RESEARCH_TRADER_COMPARISON_COMPLETE:
		"feature.poly_research.trader_comparison.complete",

	// Copy-operations account reads (task.1791070959). One terminal event per
	// capability, emitted ONLY by `executeAccountRead`.
	POLY_ACCOUNT_VENUE_OPEN_ORDERS_COMPLETE:
		"feature.poly_account.venue_open_orders.complete",
	POLY_ACCOUNT_ALGORITHMS_COMPLETE: "feature.poly_account.algorithms.complete",
	POLY_ACCOUNT_ALGORITHMS_APPLY_COMPLETE:
		"feature.poly_account.algorithms_apply.complete",
	POLY_ACCOUNT_SETTLEMENT_COMPLETE: "feature.poly_account.settlement.complete",
	POLY_ACCOUNT_SETTLEMENT_APPLY_COMPLETE:
		"feature.poly_account.settlement_apply.complete",
	POLY_ACCOUNT_RECENT_ATTEMPTS_COMPLETE:
		"feature.poly_account.recent_attempts.complete",
	POLY_ACCOUNT_TARGET_POSITIONS_COMPLETE:
		"feature.poly_research.target_positions.complete",
	POLY_ACCOUNT_MARKET_DELTAS_COMPLETE:
		"feature.poly_account.market_deltas.complete",
	// task.1791071044 — Stage A service-role backfill for pnl_condition_digest.
	POLY_PNL_DIGEST_BACKFILL_START: "poly.pnl_digest.backfill_start",
	POLY_PNL_DIGEST_BACKFILL_COMPLETE: "poly.pnl_digest.backfill_complete",
	POLY_PNL_DIGEST_BACKFILL_STOPPED: "poly.pnl_digest.backfill_stopped",
	POLY_PNL_DIGEST_BACKFILL_FAILED: "poly.pnl_digest.backfill_failed",
	// task.1791071044 — net P&L after fees of one algorithm over the order ledger.
	POLY_ACCOUNT_ALGORITHM_NET_PNL_COMPLETE:
		"feature.poly_account.algorithm_net_pnl.complete",
	// task.1791071157 — own CLOB executions from saved facts.
	POLY_ACCOUNT_OWN_TRADES_COMPLETE: "feature.poly_account.own_trades.complete",
	// task.1791071199 — placed live orders of one algorithm from the saved ledger.
	POLY_ACCOUNT_MAKER_ORDER_LIFECYCLE_COMPLETE:
		"feature.poly_account.maker_order_lifecycle.complete",
	// task.1791071228 — one algorithm's decision reasons classed, failures first.
	POLY_ACCOUNT_ALGORITHM_FAILURES_COMPLETE:
		"feature.poly_account.algorithm_failures.complete",
	// task.1791071233 — one maker account's status in one fixed schema.
	POLY_ACCOUNT_MAKER_STATUS_COMPLETE:
		"feature.poly_account.maker_status.complete",
	// task.1791071342 — deterministic active-market trace projection and SVG artifact.
	POLY_ACCOUNT_ACTIVE_MARKET_TRACE_COMPLETE:
		"feature.poly_account.active_market_trace.complete",
	// Account writes (story.5037): one terminal event per write capability, emitted ONLY by `executeAccountWrite`.
	POLY_COPY_TRADE_ORDERS_COMPLETE: "feature.poly_copy_trade.orders.complete",
	POLY_WALLET_REFRESH_COMPLETE: "feature.poly_wallet_refresh.complete",
	POLY_WALLET_DASHBOARD_COMPLETE: "feature.poly_wallet_dashboard.complete",
	POLY_WALLET_POSITIONS_CLOSE_COMPLETE:
		"feature.poly_wallet_positions_close.complete",

	// bug.5129 — one info line per executor placeIntent (live and paper, every algorithm):
	// outcome, reason, authorize_ms, authorize_db_{wall,exec,wait}_ms, collateral_ms, venue_ms,
	// ledger_insert_ms, event_loop_lag_max_ms, executor_total_ms.
	POLY_TRADE_EXECUTOR_PLACE_TIMING: "poly.trade.executor.place_timing",
	POLY_MIRROR_SWEEP_UNAVAILABLE: "poly.mirror.sweep.unavailable",
	POLY_WALLET_WATCH_WS_WAKE_CALLBACK_THREW:
		"poly.wallet_watch.ws.wake_callback_threw",

	POLY_RECONCILER_STATUS_UPDATED: "poly.reconciler.status_updated",
	// bug.5135: a not_found order resolved from authenticated CLOB trade history
	// on a closed market (released zero-trade cancel, or a recorded fill).
	POLY_RECONCILER_NOT_FOUND_RESOLVED: "poly.reconciler.not_found_resolved",
	// bug.5162: self-healing CLOB fee provenance reconciler (leader-only).
	POLY_FEE_PROVENANCE_RECONCILE_TICK: "poly.fee_provenance.reconcile_tick",
	POLY_FEE_PROVENANCE_RECONCILE_ERROR: "poly.fee_provenance.reconcile_error",
	POLY_FEE_PROVENANCE_EXHAUSTED: "poly.fee_provenance.exhausted",
	// Paper-account fact projection (story.5016). Background work has no HTTP
	// reqId, so these registry-backed terminal events are the correlation seam.
	POLY_PAPER_ACCOUNT_ADDRESS_MISMATCH: "poly.paper.account_address_mismatch",
	POLY_PAPER_ACCOUNT_FUNDER_MISMATCH: "poly.paper.account_funder_mismatch",
	POLY_PAPER_ACCOUNT_SEED_MISSING: "poly.paper.account_seed_missing",
	POLY_PAPER_POSITION_INCOHERENT: "poly.paper.position_incoherent",
	POLY_PAPER_NAV_WITHHELD: "poly.paper.nav_withheld",
	POLY_PAPER_NAV_NEGATIVE: "poly.paper.nav_negative",
	POLY_PAPER_OBSERVE: "poly.paper.observe",
	POLY_PAPER_PROJECT: "poly.paper.project",
	// Hourly market-delta writer (story.5031): one `wallet` line per wallet run (run id, wallet,
	// complete, reason, pages, changed legs/rows, stuck events, duration) and one `tick` line.
	POLY_MARKET_DELTA_REFRESH: "poly.market_delta.refresh",
	POLY_ALGORITHM_ATTEMPT_COMPLETE: "feature.poly_algorithm.attempt.complete",
	// Quote session (task.1791071054, poly.market-maker.two-sided): `state` on every session
	// transition, start, sync and failure (errorCode, never a message); `quote` when the plan's
	// quotes change; `refusal` when a refusal or block reason changes; `latency` per venue ack
	// (latency_ms = book change observed -> resting ack, the p95 < 1 s proof read).
	POLY_MAKER_CONTROL: "poly.maker_control.state",
	POLY_MAKER_STATE_PRUNED: "poly.maker_runtime_state.pruned",
	// bug.5293: one line per minute per leader: the connection the 1 s control poll used
	// (`leader` session or `read` pool), poll counts per connection, failed leader polls and
	// fallback reasons. The falsifier's leader share reads these, not a transition line.
	POLY_MAKER_CONTROL_CONNECTION: "poly.maker_control.connection",
	POLY_MAKER_CONTROL_DISPATCH: "poly.maker_control.dispatch",
	POLY_MAKER_CONTROL_CANCEL: "poly.maker_control.cancel",
	POLY_QUOTE_SESSION_STATE: "poly.quote_session.state",
	// bug.5253: one line per lane per minute: per-game Gamma reads, their phase bins, failures by kind, reads per second.
	POLY_MARKET_MAKER_GAME_READ_SUMMARY: "poly.market_maker.game_read_summary",
	POLY_QUOTE_SESSION_QUOTE: "poly.quote_session.quote",
	POLY_QUOTE_SESSION_REFUSAL: "poly.quote_session.refusal",
	POLY_QUOTE_SESSION_LATENCY: "poly.quote_session.latency",
	// task.1791071079: one line per venue cancel of a quote session — book frame to cancel ack
	// (`frame_to_ack_ms`), with the queue, decision, venue and ledger split. The cancel-latency read
	// (`features/trading/cancel-latency.ts`, `scripts/quant/cancel-latency-read.ts`) takes its p95.
	POLY_QUOTE_SESSION_CANCEL_TIMING: "poly.quote_session.cancel_timing",
	// task.1791071099 (story.5043 Task B): saved-facts capability terminal event and
	// scheduled 1-2h production maker quant/health review loop outputs.
	POLY_ACCOUNT_MAKER_LEDGER_SNAPSHOT_COMPLETE:
		"feature.poly_account.maker_ledger_snapshot.complete",
	POLY_MAKER_QUANT_REPORT: "poly.maker_quant.report",
	POLY_MAKER_QUANT_BREACH: "poly.maker_quant.breach",
	POLY_MAKER_QUANT_TELEMETRY_FLUSH_FAILED:
		"poly.maker_quant_telemetry.flush_failed",
	// task.1791071152 (hub atom production-twin): the public stamp read, one line per follower
	// tick (plan, journal state, refusal) and one line per follower command.
	POLY_MAKER_TWIN_SOURCE_COMPLETE: "feature.poly_maker.twin_source.complete",
	POLY_MAKER_TWIN_FOLLOW_TICK: "poly.maker_twin.follow_tick",
	POLY_MAKER_TWIN_FOLLOW_COMMAND: "poly.maker_twin.follow_command",
	// task.1791071087 (maker-ledger-lane decision 0): one line per maker ledger operation — `op`,
	// `outcome`, `ledger_ms`, and per pool `<pool>_db_wall_ms` / `<pool>_db_wait_ms` /
	// `<pool>_db_exec_ms` (pool = app | trading | service), so a before/after read names the
	// connection that waited (`features/trading/ledger-timing.ts`).
	POLY_QUOTE_SESSION_LEDGER_TIMING: "poly.quote_session.ledger_timing",
	// bug.5264 (maker-ledger-lane decision 7): one line per minute of the maker read gate's own
	// admissions — per op statements, members (find_open_rows: one per token requested), expired,
	// errors, distinct scopes, wait/exec p95 and max, and since-boot statements_total /
	// members_total, so counts are exact across lost lines. Written at the first admission after a
	// minute boundary; a minute with no admission writes nothing.
	POLY_MAKER_READ_GATE_MINUTE: "poly.maker_read_gate.minute",
	// bug.5281 — the guard exposure statement's plan, once per process.
	POLY_MAKER_GUARD_READ_PLAN: "poly.maker_guard_read.plan",
	// bug.5289 — one line per assignment-guard marks read: how many marks came from the
	// feed, from kept final rows and from Gamma, the Gamma requests sent, and
	// process-cumulative totals (with the old code's request count) that survive log loss.
	POLY_MAKER_RISK_MARKS_READ: "poly.maker_risk_marks.read",
	// task.1791071081: one line per re-rank of the market-maker's ranked universe — X and Y, the
	// chosen markets with their inputs, and the first excluded markets with reasons (bug.5202:
	// rank no longer releases a slot; an idle session yields one, `market_released slot_yield`). Carries planner_digest (the ranker lives in the planner dir).
	POLY_MARKET_MAKER_RANK: "poly.market_maker.rank",
	// task.1791071371: one line per rewards_ranked_universe slot rotation off a dropped,
	// sub-cliff, materially outranked, capped, or terminally refused market.
	POLY_MARKET_MAKER_REWARDS_SLOT_ROTATED:
		"poly.market_maker.rewards_slot_rotated",
	// task.1791071173: one line per Gamma sports-universe read of the process-wide shared source
	// (outcome, pages = Gamma requests, rows, duration_ms, callers served from the previous
	// snapshot, joiners, covering lookback/lookahead). Count per minute = universe reads per minute.
	POLY_MARKET_UNIVERSE_READ: "poly.market_universe.read",
	// One line per minute per lane: venue frame time minus local receipt time (p50/max/min, n) of
	// the maker's book frames, so a provider clock drift is visible. Ages never use the venue clock.
	POLY_MARKET_MAKER_CLOCK_SKEW: "poly.market_maker.clock_skew",
	// task.1791071296 (story.5062 Wave 3): shadow-only dc2_both (70%/2s) dual-side bid-depth collapse
	// telemetry on maker WS books; never cancels or alters quotes/plans.
	POLY_MARKET_MAKER_SHADOW_DEPTH_COLLAPSE:
		"poly.market_maker.shadow_depth_collapse",
	// story.5071 (task.1791071413): bounded per-token StreamingFeatureEngine telemetry
	// (max 1 line/token/60s plus first warmedUp/trade transition); never alters quotes/plans.
	POLY_MARKET_MAKER_STREAMING_FEATURES: "poly.market_maker.streaming_features",
	// Market-data facts (task.1791071064, `@cogni/poly-market-provider` POLYMARKET_BOOK_EVENTS and
	// POLYMARKET_TOKEN_METADATA_EVENTS): the names repeat the package's values. One book `summary` per
	// subscribed token per minute, `refused` the first time per interval a token enters a refusal
	// reason, `listener_error` for a throwing BookTop listener; `token_metadata.unavailable` per
	// condition and reason at most once a minute.
	POLY_MARKET_DATA_BOOK_SUMMARY: "poly.market_data.book.summary",
	POLY_MARKET_DATA_BOOK_REFUSED: "poly.market_data.book.refused",
	POLY_MARKET_DATA_BOOK_LISTENER_ERROR: "poly.market_data.book.listener_error",
	POLY_MARKET_DATA_TOKEN_METADATA_UNAVAILABLE:
		"poly.market_data.token_metadata.unavailable",
	// Late-settle dry-run scan (task.1791071059): one `scan` tick line (evaluated, eligible,
	// would-allocate count, reasons histogram) and one `decision` line per moneyline market.
	POLY_LATE_SETTLE_SCAN: "poly.late_settle.scan",
	POLY_LATE_SETTLE_DECISION: "poly.late_settle.decision",
	// UMA wait (task.1791071067), info: one line per closed moneyline newer than the in-memory
	// closedTime high-water mark (finished_at, closed_at, wait_minutes, uma_end_date, series_slug).
	POLY_LATE_SETTLE_RESOLUTION: "poly.late_settle.resolution",
	// task.1791071063 — late-settle trading runtime (assignment-gated, live).
	POLY_LATE_SETTLE_PLACED: "poly.late_settle.placed",
	POLY_LATE_SETTLE_REFUSED: "poly.late_settle.refused",
	POLY_LATE_SETTLE_FILLED: "poly.late_settle.filled",
	POLY_LATE_SETTLE_CANCELLED: "poly.late_settle.cancelled",
	POLY_LATE_SETTLE_TICK: "poly.late_settle.tick",
	POLY_LATE_SETTLE_JOB: "poly.late_settle.job",
	// A venue order whose ledger write failed was cancelled (warn) or could not be (error).
	POLY_LATE_SETTLE_ORPHAN_CANCEL: "poly.late_settle.orphan_cancel",
	// A cancel the venue did not confirm as canceled (not_found or still open): the bid stays committed.
	POLY_LATE_SETTLE_CANCEL_UNCONFIRMED: "poly.late_settle.cancel_unconfirmed",
	// A placement whose venue outcome is unknown (timeout/unknown error): slot blocked, error level.
	POLY_LATE_SETTLE_PLACEMENT_UNKNOWN: "poly.late_settle.placement_unknown",
	// An ambiguous placement matched to a live venue order (attached) or not (unmatched, once).
	POLY_LATE_SETTLE_PLACEMENT_RECONCILED:
		"poly.late_settle.placement_reconciled",
	// One-shot boot repair of CLOB-written 50-50 'loser' rows (bug.5086): matched/updated counts are the prod repair count.
	POLY_MARKET_OUTCOME_CLOB_REPAIR: "poly.market-outcome.clob_repair",

	// Poly database storage telemetry (task.1791071027): the leader job's 10-minute catalog sample. sampled carries database_bytes, the top five relations and duration_ms; sample_failed carries an error code, never a message.
	POLY_DB_STORAGE_SAMPLED: "poly.db_storage.sampled",
	POLY_DB_STORAGE_SAMPLE_FAILED: "poly.db_storage.sample_failed",
	// bug.5326: the sample was taken but its row was not written (a new pod before its migration, a rolled-back database, a timeout). Error code only; gauges and the sampled log are unaffected.
	POLY_DB_STORAGE_SAMPLE_PERSIST_FAILED:
		"poly.db_storage.sample_persist_failed",

	// Process health (bug.5520). One info line per 60s window: the max event-loop
	// block is the direct signal for in-process sync work stalling every request.
	PROCESS_EVENT_LOOP_DELAY: "process.event_loop_delay",
	// bug.5283: one bounded sampled CPU capture per boot and one after a stalled minute, as one info line of the top self-time frames.
	PROCESS_CPU_PROFILE: "process.cpu_profile",
	// Cognition session snapshot (task.1791071097): a live strategy, goal-progress,
	// roadmap, or work-queue slice timed out, errored, or failed parsing.
	COGNITION_SNAPSHOT_DEGRADED: "cognition.snapshot_degraded",
	// Maximum Volatility Radar (story.5066, task.1791071329): one line per 30s scan and
	// one line per public snapshot request.
	POLY_VOLATILITY_SCAN: "poly.volatility.scan",
	POLY_VOLATILITY_SNAPSHOT_COMPLETE: "poly.volatility.snapshot.complete",
	// MM-A Liquidity Rewards Scanner (liquidity-rewards-roadmap R1a, task.1791071197).
	POLY_REWARDS_SCAN: "poly.rewards.scan",
	POLY_REWARDS_CANDIDATES_COMPLETE: "poly.rewards.candidates.complete",
	// MM-A Liquidity Rewards post-only maker runtime (task.1791071339).
	POLY_REWARDS_MAKER_CONTROL: "poly.rewards_maker.control",
	POLY_REWARDS_MAKER_SLATE: "poly.rewards_maker.slate",
	// METAR post-observation lock runtime (story.5073).
	POLY_METAR_LOCK_CONTROL: "poly.metar_lock.control",
	POLY_METAR_LOCK_SLATE: "poly.metar_lock.slate",
	// Exact-ICAO shifted-Kalshi weather parity runtime (story.5077).
	POLY_WEATHER_PARITY_CONTROL: "poly.weather_parity.control",
	POLY_WEATHER_PARITY_SLATE: "poly.weather_parity.slate",
	POLY_KALSHI_WEATHER_FEED: "poly.kalshi_weather.feed",
	// US macro Kalshi survival-curve parity runtime (story.5078).
	POLY_MACRO_PARITY_CONTROL: "poly.macro_parity.control",
	POLY_MACRO_PARITY_SLATE: "poly.macro_parity.slate",
	POLY_KALSHI_MACRO_FEED: "poly.kalshi_macro.feed",
	// Server-computed live-vs-backtest accuracy calibration (task.1791071375).
	POLY_BACKTEST_CALIBRATION_COMPUTED: "poly.backtest.calibration.computed",
	// P3a PR 2 (task.1791071372): confirmed poly_merge_jobs FIFO cap-release guard warnings.
	POLY_LEDGER_MERGE_ATTRIBUTION_AMBIGUOUS:
		"poly.ledger.merge_attribution_ambiguous",
	POLY_LEDGER_MERGE_EXCEEDS_OPEN_LOTS: "poly.ledger.merge_exceeds_open_lots",
	POLY_LEDGER_MERGE_PRE_WINDOW_AMBIGUOUS:
		"poly.ledger.merge_pre_window_ambiguous",
	POLY_LEDGER_MERGE_RETIRED_COST_ANOMALOUS:
		"poly.ledger.merge_retired_cost_anomalous",
	// Multi-venue Kalshi read-only stream and public SSE endpoint (task.1791071344): zero secrets/PEMs/raw IPs.
	POLY_KALSHI_STREAM_STATE: "poly.kalshi.stream.state",
	// Keyless Binance spot + Deribit options IV external-fair feed (story.5069): default-off opt-in, zero secrets.
	POLY_CRYPTO_FAIR_FEED_STATE: "poly.crypto_fair_feed.state",
	POLY_VOLATILITY_STREAM_CONNECT: "poly.volatility.stream.connect",
	// User-boundary IP/country-domain awareness (task.1791071341): zero raw visitor IPs.
	POLY_GEO_DOMAIN_ACCESS: "poly.geo.domain_access",
	POLY_GEO_SELF_TEST: "poly.geo.self_test",
} as const;

export type EventName = (typeof EVENT_NAMES)[keyof typeof EVENT_NAMES];
/** Safe terminal selector failures, independent of arbitrary driver messages. */
export const SELECTOR_TIMING_ERROR_CODES = {
	acquire: "selector_acquisition_failed",
	query: "selector_query_failed",
	validation: "selector_validation_failed",
	release: "selector_release_failed",
} as const;
export type { EventBase };
