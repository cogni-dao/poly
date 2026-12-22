// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { polyCopyTradeFills } from "@cogni/poly-db-schema";
import type { OrderIntent, OrderReceipt } from "@cogni/poly-market-provider";
import { MarketMakerControlPolicySchema } from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import { hashCanonical } from "@/features/algorithms";
import type { MakerRuntimeControl } from "@/features/algorithms/market-maker/runtime/maker-control-runtime";
import { MAKER_CONTROL_READ_TIMEOUT_MS } from "@/features/algorithms/market-maker/runtime/maker-control-store";
import { applySystemAlgorithmStop } from "@/features/capability-plane/algorithm-control-handler";
import {
	acceptedReservation,
	finalCancellationCost,
	finalCancellationProven,
	intendedReservation,
	nonExecutionProven,
} from "@/shared/db/order-ledger-predicates";
import { noteServiceReadTimeout } from "@/shared/db/service-read-stall";
import { enrolledPaperGrantMatches } from "./experiment-grant";

/** Rolling spend keeps executed cost after settlement and releases only proven nonexecution. */
export const paperExperimentCountedUsdc = sql<string>`case
  when ${nonExecutionProven} then 0
  when ${polyCopyTradeFills.status}='canceled' and ${finalCancellationProven} then greatest(${acceptedReservation},${finalCancellationCost})
  when ${polyCopyTradeFills.status}='filled' and ${acceptedReservation}>0 then ${acceptedReservation}
  else greatest(${intendedReservation},${acceptedReservation}) end`;

type Experiment = {
	billing_account_id: string;
	grant_valid: boolean;
	unsafe: boolean;
	first_order_completed: boolean;
	owner_user_id: string;
	connection_id: string;
	environment: string;
	stop_policy: "first_order" | "continuous";
	stop_at: string | Date;
	reserved_action_key: string | null;
	assignment_id: string | null;
	retired_at: string | Date | null;
	identity_valid: boolean;
};

export type PaperExperimentReservation = {
	deadlineAt: number;
	firstOrder: boolean;
	revision: number;
};

export type PreviewPaperExperimentPort = {
	assertVenue(account: string, venue: "paper" | "live"): Promise<void>;
	checkControls(
		controls: MakerRuntimeControl[],
	): Promise<MakerRuntimeControl[]>;
	resolveCleanupIdentity(account: string): Promise<{
		connectionId: string;
		funderAddress: `0x${string}`;
		seedUsdc: string;
	} | null>;
	authorizeDispatch(
		account: string,
		intent: OrderIntent,
		reservation: PaperExperimentReservation,
	): Promise<void>;
	reserve(
		account: string,
		intent: OrderIntent,
		authority: { makerOnly: boolean },
	): Promise<PaperExperimentReservation | null>;
	dispatch(
		account: string,
		intent: OrderIntent,
		reservation: PaperExperimentReservation,
		send: () => Promise<OrderReceipt>,
	): Promise<OrderReceipt>;
	stop(account: string, revision: number, reason: string): Promise<void>;
};

/** Dedicated experiment containment. Ordinary tenants retain their existing policy. */
export function createPreviewPaperExperimentExecution(deps: {
	db: Database;
	readDb?: Database;
	systemPrincipalId: string;
	environment: string | undefined;
}): PreviewPaperExperimentPort {
	const startedAt = Date.now();
	const allowedEnvironment = () =>
		deps.environment === "preview" || deps.environment === "local";
	// bug.5247: a de-enrolled account (retired, never assigned, no reservation)
	// is an ordinary account; only `includeDeenrolled` readers still see its row.
	const readMany = async (
		tx: Pick<Database, "execute">,
		accounts: string[],
		includeDeenrolled = false,
	) => {
		if (accounts.length === 0) return [];
		if (accounts.length > 100)
			throw new Error("experiment_control_batch_too_large");
		const deenrolledFilter = includeDeenrolled
			? sql``
			: sql`and not (e.retired_at is not null and e.assignment_id is null and e.reserved_action_key is null)`;
		const rows = await tx.execute(sql`select e.*,
      (b.owner_user_id=e.owner_user_id and w.created_by_user_id=e.owner_user_id
       and w.custodial_consent_actor_kind='agent' and w.custodial_consent_actor_id=e.owner_user_id
       and w.kind='paper' and w.revoked_at is null and w.paper_seed_usdc=10000
       and (select count(*) from poly_wallet_connections a where a.billing_account_id=e.billing_account_id and a.revoked_at is null)=1) as identity_valid,
       exists(select 1 from poly_wallet_grants g where g.billing_account_id=e.billing_account_id and g.wallet_connection_id=e.connection_id
         and ${enrolledPaperGrantMatches}
         and g.revoked_at is null and g.expires_at=e.stop_at and g.expires_at>now() and g.created_by_user_id=e.owner_user_id
         and g.per_order_usdc_cap>0 and g.per_order_usdc_cap<=8 and g.daily_usdc_cap>0 and g.daily_usdc_cap<=10000
         and g.scopes @> ARRAY['poly:trade:buy','poly:trade:sell']::text[]) as grant_valid,
       exists(select 1 from poly_copy_trade_fills f where f.billing_account_id=e.billing_account_id and f.mode='paper'
         and f.attributes->>'preview_dispatch_reserved'='true' and f.status='error'
         -- A light-leg take the venue killed (fill-or-kill, no fill) is a proven
         -- no-execution, not a safety event (task.1791071183).
         -- coalesce: a missing proof is NULL, and NOT NULL would hide the error.
         and not coalesce(f.attributes->>'placement'='market_fok' and f.order_id is null
           and coalesce(f.shares,0)<=0
           and f.attributes->'non_execution_proof'->>'source'='venue_explicit_rejection'
           and f.attributes->'non_execution_proof'->>'reason'='fok_no_match', false)) as unsafe,
       exists(select 1 from poly_copy_trade_fills f where f.billing_account_id=e.billing_account_id and f.mode='paper'
         and f.client_order_id=e.reserved_action_key and (f.order_id is not null or f.status<>'pending')) as first_order_completed
      from poly_paper_experiments e
      left join billing_accounts b on b.id=e.billing_account_id
      left join poly_wallet_connections w on w.id=e.connection_id and w.billing_account_id=e.billing_account_id
      where e.billing_account_id in (${sql.join(
				accounts.map((account) => sql`${account}`),
				sql`,`,
			)})
      ${deenrolledFilter} limit 100`);
		return rows as unknown as Experiment[];
	};
	const read = async (
		tx: Pick<Database, "execute">,
		account: string,
		includeDeenrolled = false,
	) => (await readMany(tx, [account], includeDeenrolled))[0] ?? null;
	let enrollmentRead: Promise<Experiment[]> | undefined;
	const readControls = async (accounts: string[]) => {
		if (accounts.length === 0) return [];
		const timeout = () =>
			Object.assign(new Error("preview_paper_enrollment_read_timeout"), {
				code: "57014",
			});
		// Keep at most one acquisition queued if the shared read pool is busy.
		if (enrollmentRead) throw timeout();
		const deadlineAt = Date.now() + MAKER_CONTROL_READ_TIMEOUT_MS;
		const remaining = () => {
			const ms = deadlineAt - Date.now();
			if (ms <= 0) throw timeout();
			return String(ms);
		};
		const pending = (deps.readDb ?? deps.db).transaction(async (tx) => {
			// BEGIN may wait for the pool. An expired acquisition must do no work.
			const budget = remaining();
			await tx.execute(sql`select
        set_config('statement_timeout', ${budget}, true),
        set_config('lock_timeout', ${budget}, true),
        set_config('idle_in_transaction_session_timeout', ${budget}, true)`);
			remaining();
			const rows = await readMany(tx, accounts);
			remaining();
			return rows;
		});
		enrollmentRead = pending;
		void pending.then(
			() => {
				enrollmentRead = undefined;
			},
			() => {
				enrollmentRead = undefined;
			},
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => {
							// bug.5200: feed the read-pool watchdog.
							noteServiceReadTimeout(deps.readDb ?? deps.db);
							reject(timeout());
						},
						Math.max(0, deadlineAt - Date.now()),
					);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};
	const valid = (row: Experiment) =>
		allowedEnvironment() &&
		row.environment === deps.environment &&
		row.identity_valid === true &&
		(row.stop_policy === "first_order" || row.stop_policy === "continuous") &&
		row.retired_at === null &&
		Number.isFinite(new Date(row.stop_at).getTime()) &&
		new Date(row.stop_at).getTime() > Date.now();

	const stop: PreviewPaperExperimentPort["stop"] = async (
		account,
		revision,
		reason,
	) => {
		if (!deps.systemPrincipalId)
			throw new Error("experiment_system_actor_missing");
		await deps.db.transaction(async (tx) => {
			const enrollment = await read(tx, account);
			if (!enrollment) return;
			const result = await applySystemAlgorithmStop(
				tx,
				{
					action: "disable",
					billing_account_id: account,
					algorithm_id: "poly.market-maker.two-sided",
					expected_revision: revision,
					idempotency_key: `experiment-stop:${revision}:${reason}`,
				},
				enrollment.environment,
				{ accountId: account, systemPrincipalId: deps.systemPrincipalId },
			);
			if (result.status !== "ok" && result.status !== "conflict")
				throw new Error("experiment_stop_failed");
		});
	};

	const authorizeDispatch: PreviewPaperExperimentPort["authorizeDispatch"] =
		async (account, intent, reservation) => {
			// Only database work is protected by this transaction. Its committed result
			// is consumed immediately before native HTTP dispatch, after preflight.
			await deps.db.transaction(async (tx) => {
				await tx.execute(
					sql`select pg_advisory_xact_lock(hashtext(${account}))`,
				);
				const row = await read(tx, account);
				if (
					!row ||
					!valid(row) ||
					!row.grant_valid ||
					(row.stop_policy === "first_order" &&
						row.reserved_action_key !== intent.client_order_id)
				)
					throw new Error("preview_paper_authority_changed");
				const controls = await tx.execute(
					sql`select 1 from poly_algorithm_controls where billing_account_id=${account} and environment=${row.environment} and algorithm_id='poly.market-maker.two-sided' and desired_enabled=1 and revision=${reservation.revision} for share`,
				);
				if (controls.length !== 1)
					throw new Error("preview_paper_authority_changed");
			});
		};
	return {
		stop,
		authorizeDispatch,
		async assertVenue(account, venue) {
			const row = await read(deps.db, account, true);
			if (
				row &&
				(venue !== "paper" ||
					!allowedEnvironment() ||
					row.environment !== deps.environment)
			)
				throw new Error("preview_paper_venue_required");
		},
		async resolveCleanupIdentity(account) {
			const rows =
				await deps.db.execute(sql`select w.id,w.funder_address,w.paper_seed_usdc from poly_paper_experiments e
				join poly_wallet_connections w on w.id=e.connection_id and w.billing_account_id=e.billing_account_id
				join billing_accounts b on b.id=e.billing_account_id and b.owner_user_id=e.owner_user_id
				where e.billing_account_id=${account} and e.environment=${deps.environment ?? ""} and w.kind='paper'
				and w.created_by_user_id=e.owner_user_id and w.custodial_consent_actor_kind='agent'
				and w.custodial_consent_actor_id=e.owner_user_id limit 1`);
			const row = (
				rows as unknown as Array<{
					id: string;
					funder_address: string | null;
					paper_seed_usdc: string | null;
				}>
			)[0];
			return allowedEnvironment() &&
				row?.funder_address &&
				row.paper_seed_usdc !== null
				? {
						connectionId: row.id,
						funderAddress: row.funder_address as `0x${string}`,
						seedUsdc: row.paper_seed_usdc,
					}
				: null;
		},
		async checkControls(controls) {
			if (!allowedEnvironment()) return controls;
			// bug.5180: a disabled control never consults enrollment, so only
			// enabled owners spend the single read connection.
			const rows = await readControls(
				controls
					.filter((control) => control.desiredEnabled)
					.map((control) => control.billingAccountId),
			);
			const enrolled = new Map(
				rows.map((row) => [row.billing_account_id, row]),
			);
			const refusals: Array<{ control: MakerRuntimeControl; reason: string }> =
				[];
			const eligible = controls.filter((control) => {
				const row = enrolled.get(control.billingAccountId);
				if (!row || !control.desiredEnabled) return true;
				const assignment = hashCanonical({
					algorithmId: control.algorithmId,
					config: control.config,
					riskStartMs: control.riskStart.getTime(),
				});
				const reason =
					!valid(row) ||
					!row.grant_valid ||
					row.unsafe ||
					row.assignment_id !== assignment
						? "authority"
						: control.updatedAt.getTime() < startedAt
							? "restart"
							: row.stop_policy === "first_order" &&
									row.reserved_action_key !== null &&
									row.first_order_completed
								? "first_order"
								: null;
				if (reason) refusals.push({ control, reason });
				return !reason;
			});
			await Promise.all(
				refusals.map(({ control, reason }) =>
					stop(control.billingAccountId, control.revision, reason),
				),
			);
			return eligible;
		},
		async dispatch(account, intent, reservation, send) {
			await authorizeDispatch(account, intent, reservation);
			return send();
		},
		async reserve(account, intent, authority) {
			return deps.db.transaction(async (tx) => {
				await tx.execute(
					sql`select pg_advisory_xact_lock(hashtext(${account}))`,
				);
				const row = await read(tx, account);
				if (!row) return null;
				const revision = intent.attributes?.preview_control_revision;
				// Light-leg take (task.1791071183, maker-light-leg-take): one exact
				// fill-or-kill shape, admitted only when the enrolled config sets
				// the band (checked below). Every other intent must be a level-0 quote.
				const attrs = intent.attributes;
				const take =
					authority.makerOnly === false &&
					attrs?.light_leg_take === true &&
					attrs.placement === "market_fok" &&
					attrs.orderType === "FOK" &&
					attrs.quote_level === undefined;
				const quote =
					authority.makerOnly === true &&
					attrs?.placement === "limit" &&
					attrs.quote_level === "0" &&
					attrs.orderType === "GTC";
				if (
					!valid(row) ||
					!row.grant_valid ||
					!Number.isInteger(revision) ||
					intent.side !== "BUY" ||
					intent.provider !== "polymarket" ||
					!(take || quote) ||
					typeof attrs?.token_id !== "string" ||
					attrs.token_id.trim().length === 0 ||
					(attrs.asset !== undefined && attrs.asset !== attrs.token_id) ||
					!Number.isFinite(intent.size_usdc) ||
					intent.size_usdc <= 0 ||
					intent.size_usdc > 8
				)
					throw new Error("preview_paper_intent_denied");
				const grants = await tx.execute(
					sql`select g.daily_usdc_cap, g.per_order_usdc_cap from poly_wallet_grants g join poly_paper_experiments e on e.billing_account_id=g.billing_account_id and e.connection_id=g.wallet_connection_id where e.billing_account_id=${account} and ${enrolledPaperGrantMatches} and g.revoked_at is null and g.expires_at > now() and g.expires_at=e.stop_at and g.created_by_user_id=e.owner_user_id and g.per_order_usdc_cap > 0 and g.per_order_usdc_cap<=8 and g.daily_usdc_cap > 0 and g.daily_usdc_cap<=10000 and g.scopes @> ARRAY['poly:trade:buy','poly:trade:sell']::text[] limit 1 for share of g`,
				);
				if (grants.length !== 1) throw new Error("preview_paper_grant_denied");
				const controls = await tx.execute(
					sql`select algorithm_id, config, risk_start from poly_algorithm_controls where billing_account_id=${account} and environment=${row.environment} and desired_enabled=1 and revision=${revision} and algorithm_id='poly.market-maker.two-sided' for update`,
				);
				const control = (
					controls as unknown as Array<{
						algorithm_id: string;
						config: unknown;
						risk_start: string | Date;
					}>
				)[0];
				if (
					!control ||
					row.assignment_id !==
						hashCanonical({
							algorithmId: control.algorithm_id,
							config: control.config,
							riskStartMs: new Date(control.risk_start).getTime(),
						})
				)
					throw new Error("preview_paper_assignment_denied");
				const policy = MarketMakerControlPolicySchema.safeParse(control.config);
				if (
					!policy.success ||
					policy.data.market.kind !== "condition" ||
					policy.data.maxMarkets !== 1 ||
					(take && policy.data.config.takerHedgeBandShares === undefined) ||
					policy.data.market.conditionId !== intent.attributes?.condition_id ||
					intent.size_usdc >
						Number(
							(grants as unknown as Array<{ per_order_usdc_cap: string }>)[0]
								?.per_order_usdc_cap,
						)
				)
					throw new Error("preview_paper_market_denied");
				const prior = await tx.execute(
					sql`select client_order_id from poly_copy_trade_fills where billing_account_id=${account} and created_by_user_id=${row.owner_user_id} and client_order_id=${intent.client_order_id} and mode='paper' and status='pending' and order_id is null and algorithm_id='poly.market-maker.two-sided' and ((${take}::boolean and attributes->'quote_level' is null and attributes->>'placement'='market_fok') or (not ${take}::boolean and attributes->'quote_level'='"0"'::jsonb and attributes->>'placement'='limit')) and attributes->>'token_id'=${String(intent.attributes?.token_id ?? "")} and attributes->>'market_id'=${intent.market_id} and (attributes->>'size_usdc')::numeric=${intent.size_usdc} and attributes->>'preview_dispatch_reserved' is null for update`,
				);
				if (
					prior.length !== 1 ||
					(row.stop_policy === "first_order" &&
						row.reserved_action_key !== null)
				)
					throw new Error("preview_paper_action_reserved");
				// Every pending leg is already in the ledger. Include this action once;
				// ambiguous dispatches stay reserved even if their caller records error.
				const totals =
					await tx.execute(sql`select coalesce(sum(${paperExperimentCountedUsdc}),0) as spent
          from poly_copy_trade_fills where billing_account_id=${account} and mode='paper' and created_at >= now()-interval '24 hours'
          and (status in ('pending','open','partial','filled') or attributes->>'preview_dispatch_reserved'='true')`);
				const spent = Number(
					(totals as unknown as Array<{ spent: string }>)[0]?.spent,
				);
				if (
					!Number.isFinite(spent) ||
					spent < 0 ||
					spent >
						Number(
							(grants as unknown as Array<{ daily_usdc_cap: string }>)[0]
								?.daily_usdc_cap,
						)
				)
					throw new Error("preview_paper_daily_cap");
				if (row.stop_policy === "first_order")
					await tx.execute(
						sql`update poly_paper_experiments set reserved_action_key=${intent.client_order_id} where billing_account_id=${account} and reserved_action_key is null`,
					);
				await tx.execute(
					sql`update poly_copy_trade_fills set attributes=attributes || '{"preview_dispatch_reserved":true}'::jsonb where billing_account_id=${account} and mode='paper' and client_order_id=${intent.client_order_id}`,
				);
				return {
					deadlineAt: new Date(row.stop_at).getTime(),
					firstOrder: row.stop_policy === "first_order",
					revision: Number(revision),
				};
			});
		},
	};
}
