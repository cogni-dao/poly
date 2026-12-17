// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Database } from "@cogni/db-client";
import { polyCopyTradeFills } from "@cogni/poly-db-schema";
import type { OrderIntent, OrderReceipt } from "@cogni/poly-market-provider";
import { MarketMakerControlPolicySchema } from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import { hashCanonical } from "@/features/algorithms";
import type { MakerRuntimeControl } from "@/features/algorithms/market-maker/runtime/maker-control-runtime";
import { createAlgorithmApplyHandler } from "@/features/capability-plane/algorithm-control-handler";

import {
	acceptedReservation,
	finalCancellationCost,
	finalCancellationProven,
	intendedReservation,
	nonExecutionProven,
} from "@/shared/db/order-ledger-predicates";

/** Rolling spend keeps executed cost after settlement and releases only proven nonexecution. */
export const paperExperimentCountedUsdc = sql<string>`case
  when ${nonExecutionProven} then 0
  when ${polyCopyTradeFills.status}='canceled' and ${finalCancellationProven} then greatest(${acceptedReservation},${finalCancellationCost})
  when ${polyCopyTradeFills.status}='filled' and ${acceptedReservation}>0 then ${acceptedReservation}
  else greatest(${intendedReservation},${acceptedReservation}) end`;

type Experiment = {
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
	checkControl(control: MakerRuntimeControl): Promise<boolean>;
	reserve(
		account: string,
		intent: OrderIntent,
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
	environment: string | undefined;
}): PreviewPaperExperimentPort {
	const startedAt = Date.now();
	const allowedEnvironment = () =>
		deps.environment === "preview" || deps.environment === "local";
	const read = async (tx: Pick<Database, "execute">, account: string) => {
		const rows = await tx.execute(sql`select e.*,
      (b.owner_user_id=e.owner_user_id and w.created_by_user_id=e.owner_user_id
       and w.custodial_consent_actor_kind='agent' and w.custodial_consent_actor_id=e.owner_user_id
       and w.kind='paper' and w.revoked_at is null and w.paper_seed_usdc=10000
       and (select count(*) from poly_wallet_connections a where a.billing_account_id=e.billing_account_id and a.revoked_at is null)=1) as identity_valid
      from poly_paper_experiments e
      left join billing_accounts b on b.id=e.billing_account_id
      left join poly_wallet_connections w on w.id=e.connection_id and w.billing_account_id=e.billing_account_id
      where e.billing_account_id=${account} limit 1`);
		return (rows as unknown as Experiment[])[0] ?? null;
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
		await deps.db.transaction(async (tx) => {
			const enrollment = await read(tx, account);
			if (!enrollment) return;
			const result = await createAlgorithmApplyHandler(enrollment.environment)(
				tx,
				{
					action: "disable",
					billing_account_id: account,
					algorithm_id: "poly.market-maker.two-sided",
					expected_revision: revision,
					idempotency_key: `experiment-stop:${revision}:${reason}`,
				},
				{
					accountId: account,
					principalId: enrollment.owner_user_id,
					access: { accessKind: "owner", grantId: null },
				},
			);
			if (result.status !== "ok" && result.status !== "conflict")
				throw new Error("experiment_stop_failed");
		});
	};

	return {
		stop,
		async assertVenue(account, venue) {
			const row = await read(deps.db, account);
			// Retired/expired experiments still need their paper cancellation reader.
			if (
				row &&
				(venue !== "paper" ||
					!allowedEnvironment() ||
					row.environment !== deps.environment)
			)
				throw new Error("preview_paper_venue_required");
		},
		async checkControl(control) {
			const row = await read(deps.db, control.billingAccountId);
			if (!row || !control.desiredEnabled) return true;
			const assignment = hashCanonical({
				algorithmId: control.algorithmId,
				config: control.config,
				riskStartMs: control.riskStart.getTime(),
			});
			const grant = await deps.db.execute(
				sql`select exists(select 1 from poly_copy_trade_fills f where f.billing_account_id=${control.billingAccountId} and f.mode='paper' and f.attributes->>'preview_dispatch_reserved'='true' and f.status='error') as unsafe from poly_wallet_grants where billing_account_id=${control.billingAccountId} and wallet_connection_id=${row.connection_id} and revoked_at is null and expires_at > now() and expires_at=${new Date(row.stop_at).toISOString()}::timestamptz and created_by_user_id=${row.owner_user_id} and per_order_usdc_cap > 0 and per_order_usdc_cap<=8 and daily_usdc_cap > 0 and daily_usdc_cap<=10000 and scopes @> ARRAY['poly:trade:buy','poly:trade:sell']::text[] limit 1`,
			);
			const reason =
				!valid(row) ||
				row.assignment_id !== assignment ||
				grant.length !== 1 ||
				(grant as unknown as Array<{ unsafe: boolean }>)[0]?.unsafe
					? "authority"
					: control.updatedAt.getTime() < startedAt
						? "restart"
						: row.stop_policy === "first_order" &&
								row.reserved_action_key !== null
							? "first_order"
							: null;
			if (reason) {
				await stop(control.billingAccountId, control.revision, reason);
				return false;
			}
			return true;
		},
		async dispatch(account, intent, reservation, send) {
			// The reservation committed before this transaction. Keep account changes,
			// disable and grant revocation behind the final native submission fence.
			return deps.db.transaction(async (tx) => {
				await tx.execute(
					sql`select pg_advisory_xact_lock(hashtext(${account}))`,
				);
				const row = await read(tx, account);
				if (
					!row ||
					!valid(row) ||
					(row.stop_policy === "first_order" &&
						row.reserved_action_key !== intent.client_order_id)
				)
					throw new Error("preview_paper_authority_changed");
				const controls = await tx.execute(
					sql`select 1 from poly_algorithm_controls where billing_account_id=${account} and environment=${row.environment} and algorithm_id='poly.market-maker.two-sided' and desired_enabled=1 and revision=${reservation.revision} for share`,
				);
				const grants = await tx.execute(
					sql`select daily_usdc_cap, per_order_usdc_cap from poly_wallet_grants where billing_account_id=${account} and wallet_connection_id=${row.connection_id} and revoked_at is null and expires_at > now() and expires_at=${new Date(row.stop_at).toISOString()}::timestamptz and created_by_user_id=${row.owner_user_id} and per_order_usdc_cap > 0 and per_order_usdc_cap<=8 and daily_usdc_cap > 0 and daily_usdc_cap<=10000 and scopes @> ARRAY['poly:trade:buy','poly:trade:sell']::text[] order by created_at desc limit 1 for share`,
				);
				if (controls.length !== 1 || grants.length !== 1)
					throw new Error("preview_paper_authority_changed");
				return send();
			});
		},
		async reserve(account, intent) {
			return deps.db.transaction(async (tx) => {
				await tx.execute(
					sql`select pg_advisory_xact_lock(hashtext(${account}))`,
				);
				const row = await read(tx, account);
				if (!row) return null;
				const revision = intent.attributes?.preview_control_revision;
				if (
					!valid(row) ||
					!Number.isInteger(revision) ||
					intent.side !== "BUY" ||
					intent.attributes?.placement !== "limit" ||
					intent.attributes?.allow_taker === true ||
					!Number.isFinite(intent.size_usdc) ||
					intent.size_usdc <= 0 ||
					intent.size_usdc > 8
				)
					throw new Error("preview_paper_intent_denied");
				const grants = await tx.execute(
					sql`select daily_usdc_cap, per_order_usdc_cap from poly_wallet_grants where billing_account_id=${account} and wallet_connection_id=${row.connection_id} and revoked_at is null and expires_at > now() and expires_at=${new Date(row.stop_at).toISOString()}::timestamptz and created_by_user_id=${row.owner_user_id} and per_order_usdc_cap > 0 and per_order_usdc_cap<=8 and daily_usdc_cap > 0 and daily_usdc_cap<=10000 and scopes @> ARRAY['poly:trade:buy','poly:trade:sell']::text[] order by created_at desc limit 1 for share`,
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
					policy.data.market.conditionId !== intent.attributes?.condition_id ||
					intent.size_usdc >
						Number(
							(grants as unknown as Array<{ per_order_usdc_cap: string }>)[0]
								?.per_order_usdc_cap,
						)
				)
					throw new Error("preview_paper_market_denied");
				const prior = await tx.execute(
					sql`select client_order_id from poly_copy_trade_fills where billing_account_id=${account} and created_by_user_id=${row.owner_user_id} and client_order_id=${intent.client_order_id} and mode='paper' and status='pending' and order_id is null and algorithm_id='poly.market-maker.two-sided' and attributes->>'token_id'=${String(intent.attributes?.token_id ?? "")} and attributes->>'market_id'=${intent.market_id} and (attributes->>'size_usdc')::numeric=${intent.size_usdc} and attributes->>'preview_dispatch_reserved' is null for update`,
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
